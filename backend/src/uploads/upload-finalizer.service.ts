import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { AuditService } from '../audit/audit.service';
import { newPublicId } from '../common/random';
import { AppConfig } from '../config/app-config';
import { KeyringService } from '../crypto/keyring.service';
import {
  buildHeader,
  HEADER_SIZE,
  IntegrityError,
  SegmentDecryptor,
  sealedSize,
  segmentCount,
} from '../crypto/stream-cipher';
import type { EncryptedBlob, UploadChunk, UploadSession } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ScannerService } from '../scanning/scanner.service';
import { BlobStorageService } from '../storage/blob-storage.service';
import { EffectiveLimits, QuotaService } from '../storage/quota.service';
import { UploadCleanupService } from './upload-cleanup.service';
import { computeExpiresAt } from './upload-policy';

/** An error that retrying cannot fix: the session is failed. */
export class FinalizeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FinalizeError';
  }
}

type SessionWithParts = UploadSession & { blob: EncryptedBlob | null; chunks: UploadChunk[] };

const HEARTBEAT_MS = 30_000;
export const FINALIZE_LEASE_MS = 2 * 60_000;
export const MAX_FINALIZE_ATTEMPTS = 5;

/**
 * Turns a fully received upload session into a stored file:
 *   1. assemble encrypted chunks into one blob, authenticating every segment
 *      and checking each chunk's plaintext SHA-256 on the way;
 *   2. fsync and atomically rename the blob into place;
 *   3. in one transaction: create/update the file record, convert the storage
 *      reservation, and complete the session.
 * The file only becomes visible after step 3 succeeds. Transient failures
 * (database down, I/O errors) leave the session FINALIZING; the maintenance
 * worker retries it after the lease expires. Integrity failures fail it.
 */
@Injectable()
export class UploadFinalizerService {
  private readonly logger = new Logger(UploadFinalizerService.name);
  private readonly inFlight = new Map<string, Promise<void>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    private readonly keyring: KeyringService,
    private readonly storage: BlobStorageService,
    private readonly quota: QuotaService,
    private readonly cleanup: UploadCleanupService,
    private readonly audit: AuditService,
    private readonly scanner: ScannerService,
  ) {}

  start(sessionId: string): void {
    if (this.inFlight.has(sessionId)) return;
    const run = this.run(sessionId)
      .catch((err: Error) => this.logger.error(`Finalizer crashed for ${sessionId}: ${err.message}`, err.stack))
      .finally(() => this.inFlight.delete(sessionId));
    this.inFlight.set(sessionId, run);
  }

  isRunning(sessionId: string): boolean {
    return this.inFlight.has(sessionId);
  }

  /** Resolves when all in-flight finalizations have settled. */
  async idle(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight.values()]);
    }
  }

  private async run(sessionId: string): Promise<void> {
    const session = await this.prisma.uploadSession.findUnique({
      where: { id: sessionId },
      include: { blob: true, chunks: { orderBy: { index: 'asc' } } },
    });
    if (!session || session.status !== 'FINALIZING') return;

    const heartbeat = setInterval(() => {
      this.prisma.uploadSession
        .updateMany({ where: { id: sessionId, status: 'FINALIZING' }, data: { finalizeStartedAt: new Date() } })
        .catch(() => undefined);
    }, HEARTBEAT_MS);
    heartbeat.unref();

    try {
      if (!session.blob) throw new FinalizeError('Upload has no encryption key material');
      const sha256 = await this.materialize(session);
      if (session.kind === 'NEW_FILE') await this.commitNewFile(session, sha256);
      else await this.commitReplacement(session, sha256);
      await this.storage.removeSessionDir(sessionId).catch((err: Error) =>
        this.logger.warn(`Temp cleanup failed for ${sessionId}: ${err.message}`),
      );
      this.logger.log(`Upload ${sessionId} finalised (${session.kind})`);
    } catch (err) {
      const permanent = err instanceof FinalizeError || err instanceof IntegrityError;
      if (permanent || session.finalizeAttempts >= MAX_FINALIZE_ATTEMPTS) {
        const reason = permanent ? (err as Error).message : 'Finalisation failed repeatedly';
        this.logger.error(`Upload ${sessionId} failed permanently: ${reason}`);
        await this.cleanup.abandon(sessionId, 'FAILED', reason).catch(() => undefined);
        if (session.kind === 'REPLACEMENT') await this.auditReplacementFailure(session, reason);
      } else {
        this.logger.warn(`Upload ${sessionId} finalisation will be retried: ${(err as Error).message}`);
      }
    } finally {
      clearInterval(heartbeat);
    }
  }

  /** Writes the final blob (or verifies one left by a previous attempt). */
  private async materialize(session: SessionWithParts): Promise<string> {
    const blob = session.blob!;
    const segmentSize = blob.segmentSize;
    const expectedSize = Number(blob.encryptedSize);
    const declaredSize = Number(session.declaredSize);
    const finalIndex = segmentCount(declaredSize, segmentSize) - 1;
    const segmentsPerChunk = session.chunkSize / segmentSize;
    const header = buildHeader(segmentSize);

    if (session.chunks.length !== session.totalChunks || session.chunks.some((c, i) => c.index !== i)) {
      throw new FinalizeError('Chunk set is incomplete');
    }

    const dek = this.keyring.unwrapDek(blob.wrappedDek, blob.id, blob.kekVersion);
    try {
      const existing = await this.storage.blobSize(blob.id);
      if (existing !== null) {
        // A previous attempt already moved the blob into place: verify it fully.
        if (existing !== expectedSize) throw new FinalizeError('Stored blob has an unexpected size');
        return await this.verifyBlob(this.storage.blobPath(blob.id), dek, segmentSize, declaredSize);
      }

      const assembled = this.storage.assembledPath(session.id);
      const out = await open(assembled, 'w', 0o600);
      const whole = createHash('sha256');
      let position = 0;
      try {
        await out.write(header, 0, HEADER_SIZE, 0);
        position = HEADER_SIZE;
        for (const chunk of session.chunks) {
          const path = this.storage.chunkPath(session.id, chunk.index);
          let size: number;
          try {
            size = (await stat(path)).size;
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
              throw new FinalizeError(`Chunk ${chunk.index} data is missing`);
            }
            throw err;
          }
          if (size !== sealedSize(chunk.plainSize, segmentSize)) {
            throw new FinalizeError(`Chunk ${chunk.index} has an unexpected encrypted size`);
          }
          const first = chunk.index * segmentsPerChunk;
          const decryptor = new SegmentDecryptor(dek, header, segmentSize, {
            firstIndex: first,
            endIndex: first + segmentCount(chunk.plainSize, segmentSize),
            finalIndex,
          });
          const chunkHash = createHash('sha256');
          for await (const buf of createReadStream(path, { highWaterMark: 1024 * 1024 })) {
            for (const plain of decryptor.push(buf as Buffer)) {
              whole.update(plain);
              chunkHash.update(plain);
            }
            await out.write(buf as Buffer, 0, (buf as Buffer).length, position);
            position += (buf as Buffer).length;
          }
          for (const plain of decryptor.end()) {
            whole.update(plain);
            chunkHash.update(plain);
          }
          if (chunkHash.digest('hex') !== chunk.sha256) {
            throw new FinalizeError(`Chunk ${chunk.index} failed its checksum`);
          }
        }
        await out.sync();
      } finally {
        await out.close();
      }
      if (position !== expectedSize) throw new FinalizeError('Assembled blob has an unexpected size');
      await this.storage.moveIntoPlace(assembled, blob.id);
      return whole.digest('hex');
    } finally {
      dek.fill(0);
    }
  }

  /** Decrypts a complete blob, returning the plaintext SHA-256. */
  async verifyBlob(path: string, dek: Buffer, segmentSize: number, plaintextSize: number): Promise<string> {
    const header = await this.storage.readHeader(path);
    const decryptor = new SegmentDecryptor(dek, header, segmentSize, {
      firstIndex: 0,
      endIndex: segmentCount(plaintextSize, segmentSize),
      finalIndex: segmentCount(plaintextSize, segmentSize) - 1,
    });
    const hash = createHash('sha256');
    let total = 0;
    for await (const buf of createReadStream(path, { start: HEADER_SIZE, highWaterMark: 1024 * 1024 })) {
      for (const plain of decryptor.push(buf as Buffer)) {
        hash.update(plain);
        total += plain.length;
      }
    }
    for (const plain of decryptor.end()) {
      hash.update(plain);
      total += plain.length;
    }
    if (total !== plaintextSize) throw new IntegrityError('Blob plaintext size mismatch');
    return hash.digest('hex');
  }

  private async commitNewFile(session: SessionWithParts, sha256: string): Promise<void> {
    const blob = session.blob!;
    const now = new Date();
    const isAnonymous = session.isAnonymous;
    const visibility = session.visibility;
    const retention = session.retention;
    if (!visibility || !retention) throw new FinalizeError('Upload is missing visibility or retention');
    if (isAnonymous && retention !== 'HOUR_1' && retention !== 'DAY_1') {
      throw new FinalizeError('Anonymous uploads cannot exceed 24 hours');
    }
    const status = this.config.clamav.enabled ? 'PENDING_SCAN' : 'AVAILABLE';
    const autoShare = isAnonymous && visibility === 'PRIVATE' && !!session.anonLinkTokenHash;

    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.uploadSession.updateMany({
        where: { id: session.id, status: 'FINALIZING' },
        data: { status: 'COMPLETED', completedAt: now },
      });
      if (claimed.count !== 1) throw new FinalizeError('Upload is no longer finalising');

      const uploader = session.userId
        ? await tx.user.findUnique({ where: { id: session.userId }, select: { id: true, username: true } })
        : null;
      if (!isAnonymous && !uploader) throw new FinalizeError('Uploader account no longer exists');

      const file = await tx.file.create({
        data: {
          publicId: newPublicId(),
          blobId: blob.id,
          originalFilename: session.originalFilename,
          mimeType: session.detectedMime ?? 'application/octet-stream',
          extension: session.extension,
          sizeBytes: session.declaredSize,
          sha256,
          description: session.description,
          visibility,
          ownership: isAnonymous ? 'ANONYMOUS' : 'USER',
          uploaderId: isAnonymous ? null : uploader!.id,
          uploaderDisplay: isAnonymous ? 'Anonymous' : uploader!.username,
          retention,
          expiresAt: computeExpiresAt(retention, now),
          status,
          uploadedAt: now,
          sharingEnabled: autoShare,
        },
      });
      await tx.encryptedBlob.update({ where: { id: blob.id }, data: { committedAt: now, sha256 } });
      await this.quota.commit(tx, session.id);
      await tx.uploadSession.update({
        where: { id: session.id },
        data: { resultFileId: file.id, anonLinkTokenHash: null, anonAccessCodeHash: null, anonAccessCodeLookup: null },
      });
      if (autoShare) {
        // Credentials generated by an anonymous upload are guest shares:
        // anyone holding the link or the code may download, no account needed.
        await tx.fileShare.create({
          data: { fileId: file.id, type: 'LINK', tokenHash: session.anonLinkTokenHash, guestAccess: true },
        });
        if (session.anonAccessCodeHash) {
          // Extremely unlikely race: another upload took the same code meanwhile.
          // The code then still works on the file page, just not code-only.
          const lookup = session.anonAccessCodeLookup;
          const taken = lookup ? await tx.fileShare.count({ where: { codeLookup: lookup } }) : 1;
          await tx.fileShare.create({
            data: {
              fileId: file.id,
              type: 'PASSWORD',
              passwordHash: session.anonAccessCodeHash,
              guestAccess: true,
              codeLookup: taken ? null : lookup,
            },
          });
        }
      }
    });
    if (status === 'PENDING_SCAN') this.scanner.kick();
  }

  private async commitReplacement(session: SessionWithParts, sha256: string): Promise<void> {
    const blob = session.blob!;
    const now = new Date();
    const newSize = Number(session.declaredSize);
    let oldBlobId: string | null = null;

    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.uploadSession.updateMany({
        where: { id: session.id, status: 'FINALIZING' },
        data: { status: 'COMPLETED', completedAt: now },
      });
      if (claimed.count !== 1) throw new FinalizeError('Upload is no longer finalising');
      if (!session.targetFileId) throw new FinalizeError('Replacement has no target file');

      await this.quota.lock(tx);
      await tx.$queryRaw`SELECT "id" FROM "File" WHERE "id" = ${session.targetFileId}::uuid FOR UPDATE`;
      const file = await tx.file.findUnique({ where: { id: session.targetFileId } });
      if (!file || file.purgedAt || !file.blobId || file.status === 'DELETED' || file.status === 'EXPIRED') {
        throw new FinalizeError('The file to replace no longer exists');
      }

      const oldSize = Number(file.sizeBytes);
      const delta = newSize - oldSize;
      const reservation = await tx.storageReservation.findUnique({ where: { sessionId: session.id } });
      const limits = await this.ownerLimits(file.ownership, file.uploaderId);
      if (newSize > limits.maxFileSizeBytes) throw new FinalizeError('Replacement exceeds the owner file size limit');
      if (delta > 0) {
        try {
          await this.quota.assertCapacity(
            tx,
            delta,
            file.ownership === 'USER' ? file.uploaderId : null,
            file.ownership === 'ANONYMOUS',
            limits,
            false,
            Number(reservation?.status === 'ACTIVE' ? reservation.bytes : 0n),
          );
        } catch (err) {
          throw new FinalizeError(`Replacement no longer fits the storage quota: ${(err as Error).message}`);
        }
      }

      oldBlobId = file.blobId;
      const admin = session.userId
        ? await tx.user.findUnique({ where: { id: session.userId }, select: { id: true, username: true } })
        : null;
      const nextStatus = this.config.clamav.enabled
        ? 'PENDING_SCAN'
        : file.status === 'PENDING_SCAN' || file.status === 'QUARANTINED'
          ? 'AVAILABLE'
          : file.status;

      // Metadata (name, displayed MIME, uploader, timestamps, visibility,
      // retention, sharing) is deliberately preserved; only binary facts change.
      await tx.file.update({
        where: { id: file.id },
        data: {
          blobId: blob.id,
          sizeBytes: BigInt(newSize),
          sha256,
          replacementCount: { increment: 1 },
          lastReplacedAt: now,
          status: nextStatus,
          scanResult: null,
          scannedAt: null,
        },
      });
      await tx.encryptedBlob.update({ where: { id: blob.id }, data: { committedAt: now, sha256 } });
      await tx.encryptedBlob.update({ where: { id: file.blobId }, data: { retiredAt: now } });
      await tx.fileReplacement.create({
        data: {
          fileId: file.id,
          adminId: admin?.id ?? null,
          adminUsername: admin?.username ?? 'unknown',
          previousBlobId: file.blobId,
          newBlobId: blob.id,
          previousSizeBytes: file.sizeBytes,
          newSizeBytes: BigInt(newSize),
          previousSha256: file.sha256,
          newSha256: sha256,
          newDetectedMime: session.detectedMime ?? 'application/octet-stream',
        },
      });
      await this.quota.commit(tx, session.id);
      await tx.uploadSession.update({ where: { id: session.id }, data: { resultFileId: file.id } });
      await this.audit.log(
        {
          admin: { id: admin?.id ?? '00000000-0000-0000-0000-000000000000', username: admin?.username ?? 'unknown' },
          action: 'FILE_REPLACED',
          targetType: 'FILE',
          targetId: file.publicId,
          before: { sizeBytes: oldSize, sha256: file.sha256 },
          after: { sizeBytes: newSize, sha256, detectedMime: session.detectedMime, storageDeltaBytes: delta },
        },
        tx,
      );
    });

    if (this.config.clamav.enabled) this.scanner.kick();
    // The superseded blob is no longer referenced; delete it now or let the
    // maintenance worker retry later.
    if (oldBlobId) {
      try {
        await this.storage.deleteBlob(oldBlobId);
        await this.prisma.encryptedBlob.delete({ where: { id: oldBlobId } });
      } catch (err) {
        this.logger.warn(`Retired blob ${oldBlobId} will be purged later: ${(err as Error).message}`);
      }
    }
  }

  private async ownerLimits(ownership: string, uploaderId: string | null): Promise<EffectiveLimits> {
    if (ownership === 'USER' && uploaderId) return this.quota.limitsForUserId(uploaderId);
    if (ownership === 'ANONYMOUS') return this.quota.anonymousLimits();
    return {
      isAnonymous: false,
      uploadsAllowed: true,
      maxFileSizeBytes: this.config.maxFileSizeBytes,
      maxStorageBytes: null,
      maxFileCount: null,
      allowedRetentions: [],
    };
  }

  private async auditReplacementFailure(session: UploadSession, reason: string): Promise<void> {
    const admin = session.userId
      ? await this.prisma.user.findUnique({ where: { id: session.userId }, select: { id: true, username: true } })
      : null;
    const file = session.targetFileId
      ? await this.prisma.file.findUnique({ where: { id: session.targetFileId }, select: { publicId: true } })
      : null;
    await this.audit
      .log({
        admin: { id: admin?.id ?? '00000000-0000-0000-0000-000000000000', username: admin?.username ?? 'unknown' },
        action: 'FILE_REPLACED',
        targetType: 'FILE',
        targetId: file?.publicId ?? null,
        result: 'FAILURE',
        detail: reason,
      })
      .catch(() => undefined);
  }
}
