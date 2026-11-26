import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ApiError, Errors } from '../common/api-error';
import {
  newAccessCode,
  newBlobId,
  newOpaqueToken,
  newUuid,
  safeEqual,
  sha256Hex,
  UUID_PATTERN,
} from '../common/random';
import type { AppRequest, AuthUser } from '../common/request';
import { num } from '../common/request';
import { AppConfig } from '../config/app-config';
import { KeyringService } from '../crypto/keyring.service';
import { PasswordHasher } from '../crypto/password-hasher.service';
import { BLOB_ALGORITHM, buildHeader, encryptedBlobSize, EncryptTransform, segmentCount } from '../crypto/stream-cipher';
import type { File, UploadSession } from '../generated/prisma/client';
import { RetentionPolicy, UploadKind, UploadStatus, Visibility } from '../generated/prisma/enums';
import { isUniqueViolation, PrismaService } from '../prisma/prisma.service';
import { RateLimitService, RlKeys } from '../security/rate-limit.service';
import { SecurityEventsService } from '../security/security-events.service';
import { BlobStorageService } from '../storage/blob-storage.service';
import { EffectiveLimits, QuotaService } from '../storage/quota.service';
import { detectFileType, SNIFF_BYTES } from './signature-detector';
import { UploadCleanupService } from './upload-cleanup.service';
import { UploadFinalizerService } from './upload-finalizer.service';
import {
  checkExtensionPolicy,
  PolicyViolation,
  resolveRetention,
  SanitizedFilename,
  sanitizeDescription,
  sanitizeFilename,
} from './upload-policy';
import type { InitUploadInput, ReplacementInitInput } from './upload.schemas';

const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const ACTIVE_STATUSES: UploadStatus[] = ['UPLOADING', 'FINALIZING'];

export interface InitResult {
  uploadId: string;
  uploadSecret: string;
  chunkSize: number;
  totalChunks: number;
  expiresAt: string;
  visibility: Visibility | null;
  retention: RetentionPolicy | null;
  /** Only for anonymous private uploads: shown once, never retrievable again. */
  anonymousShare: { linkToken: string; accessCode: string } | null;
}

interface CreateSessionParams {
  kind: UploadKind;
  initiator: AuthUser | null;
  ip: string;
  filename: SanitizedFilename;
  size: number;
  visibility: Visibility | null;
  retention: RetentionPolicy | null;
  description: string | null;
  targetFile: File | null;
  reservation: { bytes: number; userId: string | null; isAnonymous: boolean; limits: EffectiveLimits; addsFile: boolean };
  anonCredentials: { linkTokenHash: string; accessCodeHash: string; accessCodeLookup: string } | null;
}

@Injectable()
export class UploadsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    private readonly keyring: KeyringService,
    private readonly hasher: PasswordHasher,
    private readonly storage: BlobStorageService,
    private readonly quota: QuotaService,
    private readonly rateLimit: RateLimitService,
    private readonly events: SecurityEventsService,
    private readonly finalizer: UploadFinalizerService,
    private readonly cleanup: UploadCleanupService,
  ) {}

  // -------------------------------------------------------------------------
  // Init
  // -------------------------------------------------------------------------

  async init(viewer: AuthUser | null, ip: string, input: InitUploadInput): Promise<InitResult> {
    const isAnonymous = viewer === null;
    const limits = await this.quota.limitsFor(viewer);
    if (!limits.uploadsAllowed) {
      throw isAnonymous
        ? new ApiError(403, 'ANONYMOUS_UPLOADS_DISABLED', 'Anonymous uploads are disabled. Please sign in.')
        : new ApiError(403, 'UPLOADS_DISABLED', 'Uploading has been disabled for your account.');
    }

    await this.consumeInitBudget(ip);
    const filename = this.checkFilename(input.filename, ip, viewer);
    this.checkSize(input.size, limits);

    let retention: RetentionPolicy;
    try {
      retention = resolveRetention(input.retention, isAnonymous, limits.allowedRetentions);
    } catch (err) {
      throw policyError(err);
    }

    const anonCredentials =
      isAnonymous && input.visibility === 'PRIVATE'
        ? { linkToken: newOpaqueToken(), accessCode: await this.uniqueGuestCode() }
        : null;

    const result = await this.createSession({
      kind: 'NEW_FILE',
      initiator: viewer,
      ip,
      filename,
      size: input.size,
      visibility: input.visibility,
      retention,
      description: sanitizeDescription(input.description),
      targetFile: null,
      reservation: {
        bytes: input.size,
        userId: viewer?.id ?? null,
        isAnonymous,
        limits,
        addsFile: true,
      },
      anonCredentials: anonCredentials
        ? {
            linkTokenHash: sha256Hex(anonCredentials.linkToken),
            accessCodeHash: await this.hasher.hashAccessCode(anonCredentials.accessCode),
            accessCodeLookup: this.hasher.codeLookup(anonCredentials.accessCode),
          }
        : null,
    });
    return { ...result, anonymousShare: anonCredentials };
  }

  /** Starts an administrative binary replacement of an existing file. */
  async initReplacement(admin: AuthUser, ip: string, file: File, input: ReplacementInitInput): Promise<InitResult> {
    if (file.purgedAt || !file.blobId || file.status === 'DELETED' || file.status === 'EXPIRED') {
      throw Errors.conflict('FILE_NOT_REPLACEABLE', 'Only live files can be replaced.');
    }
    const filename = this.checkFilename(input.filename, ip, admin);

    // The owner's limits apply to the replacement content.
    let limits: EffectiveLimits;
    let ownerId: string | null = null;
    if (file.ownership === 'USER' && file.uploaderId) {
      ownerId = file.uploaderId;
      limits = await this.quota.limitsForUserId(file.uploaderId);
    } else if (file.ownership === 'ANONYMOUS') {
      limits = await this.quota.anonymousLimits();
    } else {
      limits = {
        isAnonymous: false,
        uploadsAllowed: true,
        maxFileSizeBytes: this.config.maxFileSizeBytes,
        maxStorageBytes: null,
        maxFileCount: null,
        allowedRetentions: [],
      };
    }
    this.checkSize(input.size, { ...limits, uploadsAllowed: true });

    const delta = Math.max(0, input.size - Number(file.sizeBytes));
    const result = await this.createSession({
      kind: 'REPLACEMENT',
      initiator: admin,
      ip,
      filename,
      size: input.size,
      visibility: null,
      retention: null,
      description: null,
      targetFile: file,
      reservation: {
        bytes: delta,
        userId: ownerId,
        isAnonymous: file.ownership === 'ANONYMOUS',
        limits,
        addsFile: false,
      },
      anonCredentials: null,
    });
    return { ...result, anonymousShare: null };
  }

  private async createSession(p: CreateSessionParams): Promise<Omit<InitResult, 'anonymousShare'>> {
    await this.assertSessionBudget(p.initiator, p.ip);
    await this.assertDiskSpace(p.size);

    const sessionId = newUuid();
    const uploadSecret = newOpaqueToken();
    const blobId = newBlobId();
    const dek = this.keyring.generateDek();
    const { kekVersion, wrapped } = this.keyring.wrapDek(dek, blobId);
    dek.fill(0);

    const segmentSize = this.config.segmentSize;
    const chunkSize = this.config.chunkSize;
    const totalChunks = Math.max(1, Math.ceil(p.size / chunkSize));
    const expiresAt = new Date(Date.now() + this.config.uploadSessionTtlMs);

    await this.prisma.$transaction(async (tx) => {
      // Lock + capacity check first, so this session is not counted against itself.
      await this.quota.checkAndLock(tx, p.reservation);
      await tx.encryptedBlob.create({
        data: {
          id: blobId,
          algorithm: BLOB_ALGORITHM,
          kekVersion,
          wrappedDek: new Uint8Array(wrapped),
          segmentSize,
          plaintextSize: BigInt(p.size),
          encryptedSize: BigInt(encryptedBlobSize(p.size, segmentSize)),
        },
      });
      await tx.uploadSession.create({
        data: {
          id: sessionId,
          secretHash: sha256Hex(uploadSecret),
          kind: p.kind,
          status: 'UPLOADING',
          userId: p.initiator?.id ?? null,
          isAnonymous: p.initiator === null,
          targetFileId: p.targetFile?.id ?? null,
          blobId,
          originalFilename: p.filename.name,
          extension: p.filename.extension,
          declaredSize: BigInt(p.size),
          chunkSize,
          totalChunks,
          visibility: p.visibility,
          retention: p.retention,
          description: p.description,
          anonLinkTokenHash: p.anonCredentials?.linkTokenHash ?? null,
          anonAccessCodeHash: p.anonCredentials?.accessCodeHash ?? null,
          anonAccessCodeLookup: p.anonCredentials?.accessCodeLookup ?? null,
          clientIp: p.ip.slice(0, 64),
          expiresAt,
        },
      });
      await this.quota.createReservation(tx, { sessionId, ...p.reservation });
    });

    try {
      await this.storage.ensureSessionDir(sessionId);
    } catch (err) {
      await this.cleanup.abandon(sessionId, 'FAILED', 'Temporary storage unavailable');
      throw err;
    }

    return {
      uploadId: sessionId,
      uploadSecret,
      chunkSize,
      totalChunks,
      expiresAt: expiresAt.toISOString(),
      visibility: p.visibility,
      retention: p.retention,
    };
  }

  // -------------------------------------------------------------------------
  // Chunks
  // -------------------------------------------------------------------------

  async receiveChunk(
    sessionId: string,
    index: number,
    req: AppRequest,
    viewer: AuthUser | null,
    secret: string | undefined,
    checksum: string | undefined,
  ): Promise<{ index: number; duplicate: boolean; receivedBytes: number; receivedChunks: number }> {
    const ip = req.clientIp;
    const session = await this.loadAuthorized(sessionId, secret, viewer, ip);
    if (session.status !== 'UPLOADING') {
      throw new ApiError(409, 'UPLOAD_NOT_ACTIVE', 'This upload is no longer accepting data.', { status: session.status });
    }
    if (!Number.isInteger(index) || index < 0 || index >= session.totalChunks) {
      throw Errors.validation('Chunk index out of range.');
    }
    const contentType = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/octet-stream') {
      throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Chunks must be sent as application/octet-stream.');
    }
    if (checksum !== undefined && !/^[a-f0-9]{64}$/.test(checksum)) {
      throw Errors.validation('X-Chunk-Sha256 must be a lowercase hex SHA-256 digest.');
    }

    const declaredSize = Number(session.declaredSize);
    const expected = index < session.totalChunks - 1 ? session.chunkSize : declaredSize - session.chunkSize * index;
    const lengthHeader = req.headers['content-length'];
    if (lengthHeader !== undefined && Number(lengthHeader) !== expected) {
      throw new ApiError(400, 'CHUNK_SIZE_MISMATCH', `Chunk ${index} must be exactly ${expected} bytes.`);
    }

    const existing = await this.prisma.uploadChunk.findUnique({
      where: { sessionId_index: { sessionId, index } },
      select: { index: true },
    });
    if (existing) return this.chunkAck(sessionId, index, true);

    const blob = session.blob;
    if (!blob) throw new Error(`Upload session ${sessionId} has no blob`);
    const segmentSize = blob.segmentSize;
    const segmentsPerChunk = session.chunkSize / segmentSize;
    const firstIndex = index * segmentsPerChunk;
    const range = {
      firstIndex,
      endIndex: firstIndex + segmentCount(expected, segmentSize),
      finalIndex: segmentCount(declaredSize, segmentSize) - 1,
    };

    const partPath = this.storage.partPath(sessionId, index);
    const hasher = createHash('sha256');
    const sniffParts: Buffer[] = [];
    let sniffed = 0;
    let received = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        received += chunk.length;
        if (received > expected) {
          cb(new ApiError(413, 'CHUNK_TOO_LARGE', `Chunk ${index} exceeds its expected size.`));
          return;
        }
        hasher.update(chunk);
        if (index === 0 && sniffed < SNIFF_BYTES) {
          const piece = chunk.subarray(0, SNIFF_BYTES - sniffed);
          sniffParts.push(Buffer.from(piece));
          sniffed += piece.length;
        }
        cb(null, chunk);
      },
    });

    const dek = this.keyring.unwrapDek(blob.wrappedDek, blob.id, blob.kekVersion);
    try {
      await pipeline(
        req,
        meter,
        new EncryptTransform(dek, buildHeader(segmentSize), segmentSize, range),
        createWriteStream(partPath, { flags: 'wx', mode: 0o600 }),
      );
      const handle = await open(partPath, 'r+');
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (err) {
      await unlink(partPath).catch(() => undefined);
      if (err instanceof ApiError) throw err;
      if ((err as NodeJS.ErrnoException).code === 'ENOSPC') {
        throw new ApiError(507, 'STORAGE_FULL', 'The server ran out of disk space. Try again later.');
      }
      if (received !== expected) {
        throw new ApiError(400, 'CHUNK_INCOMPLETE', `Chunk ${index} was interrupted or incomplete.`);
      }
      throw err;
    } finally {
      dek.fill(0);
    }

    if (received !== expected) {
      await unlink(partPath).catch(() => undefined);
      throw new ApiError(400, 'CHUNK_SIZE_MISMATCH', `Chunk ${index} must be exactly ${expected} bytes.`);
    }
    const digest = hasher.digest('hex');
    if (checksum && checksum !== digest) {
      await unlink(partPath).catch(() => undefined);
      throw new ApiError(400, 'CHUNK_CHECKSUM_MISMATCH', `Chunk ${index} was corrupted in transit.`);
    }

    let detectedMime: string | undefined;
    if (index === 0) {
      const detected = detectFileType(Buffer.concat(sniffParts));
      if (this.config.blockExecutables && detected.executable) {
        await unlink(partPath).catch(() => undefined);
        await this.cleanup.abandon(sessionId, 'REJECTED', `Executable content rejected (${detected.description})`);
        this.events.record('UPLOAD_REJECTED', {
          ip,
          userId: viewer?.id,
          detail: { reason: 'executable-content', type: detected.mime, filename: session.originalFilename },
        });
        throw new ApiError(422, 'EXECUTABLE_REJECTED', `Executable files are not accepted (${detected.description}).`);
      }
      detectedMime = detected.mime;
    }

    await rename(partPath, this.storage.chunkPath(sessionId, index));
    const now = new Date();
    try {
      await this.prisma.$transaction(async (tx) => {
        const updated = await tx.uploadSession.updateMany({
          where: { id: sessionId, status: 'UPLOADING' },
          data: {
            receivedBytes: { increment: BigInt(expected) },
            lastActivityAt: now,
            expiresAt: new Date(now.getTime() + this.config.uploadSessionTtlMs),
            ...(detectedMime ? { detectedMime } : {}),
          },
        });
        if (updated.count !== 1) {
          throw new ApiError(409, 'UPLOAD_NOT_ACTIVE', 'This upload is no longer accepting data.');
        }
        await tx.uploadChunk.create({ data: { sessionId, index, plainSize: expected, sha256: digest } });
      });
    } catch (err) {
      if (isUniqueViolation(err)) return this.chunkAck(sessionId, index, true);
      throw err;
    }
    return this.chunkAck(sessionId, index, false);
  }

  private async chunkAck(sessionId: string, index: number, duplicate: boolean) {
    const [session, receivedChunks] = await Promise.all([
      this.prisma.uploadSession.findUniqueOrThrow({ where: { id: sessionId }, select: { receivedBytes: true } }),
      this.prisma.uploadChunk.count({ where: { sessionId } }),
    ]);
    return { index, duplicate, receivedBytes: Number(session.receivedBytes), receivedChunks };
  }

  // -------------------------------------------------------------------------
  // Status / complete / cancel
  // -------------------------------------------------------------------------

  async status(sessionId: string, secret: string | undefined, viewer: AuthUser | null, ip: string) {
    const session = await this.loadAuthorized(sessionId, secret, viewer, ip);
    return this.presentStatus(session);
  }

  async complete(sessionId: string, secret: string | undefined, viewer: AuthUser | null, ip: string) {
    const session = await this.loadAuthorized(sessionId, secret, viewer, ip);
    if (session.status === 'FINALIZING' || session.status === 'COMPLETED') return this.presentStatus(session);
    if (session.status !== 'UPLOADING') {
      throw new ApiError(409, 'UPLOAD_NOT_ACTIVE', 'This upload can no longer be completed.', { status: session.status });
    }

    const chunks = await this.prisma.uploadChunk.findMany({
      where: { sessionId },
      select: { index: true, plainSize: true },
    });
    const have = new Set(chunks.map((c) => c.index));
    const missing: number[] = [];
    for (let i = 0; i < session.totalChunks && missing.length < 50; i++) if (!have.has(i)) missing.push(i);
    if (missing.length > 0) {
      throw new ApiError(409, 'UPLOAD_INCOMPLETE', 'Some chunks have not been received yet.', { missingChunks: missing });
    }
    const total = chunks.reduce((sum, c) => sum + c.plainSize, 0);
    if (total !== Number(session.declaredSize) || !session.detectedMime) {
      throw new ApiError(409, 'UPLOAD_SIZE_MISMATCH', 'Received data does not match the declared file size.');
    }

    const claimed = await this.prisma.uploadSession.updateMany({
      where: { id: sessionId, status: 'UPLOADING' },
      data: {
        status: 'FINALIZING',
        finalizeStartedAt: new Date(),
        finalizeAttempts: { increment: 1 },
        lastActivityAt: new Date(),
      },
    });
    if (claimed.count === 1) this.finalizer.start(sessionId);
    return this.presentStatus(await this.reload(sessionId));
  }

  async cancel(sessionId: string, secret: string | undefined, viewer: AuthUser | null, ip: string): Promise<void> {
    const session = await this.loadAuthorized(sessionId, secret, viewer, ip);
    if (session.status === 'FINALIZING') {
      throw new ApiError(409, 'UPLOAD_FINALIZING', 'The upload is already being finalised.');
    }
    if (session.status !== 'UPLOADING') return;
    await this.cleanup.abandon(sessionId, 'CANCELLED', 'Cancelled by uploader');
  }

  // -------------------------------------------------------------------------
  // Helpers

  /**
   * Guest codes must identify their file on their own, so a new code may not
   * collide with any code that still resolves (or a pending upload's code).
   */
  private async uniqueGuestCode(): Promise<string> {
    for (let attempt = 0; attempt < 20; attempt++) {
      const code = newAccessCode();
      const lookup = this.hasher.codeLookup(code);
      const [shares, sessions] = await Promise.all([
        this.prisma.fileShare.count({ where: { codeLookup: lookup } }),
        this.prisma.uploadSession.count({ where: { anonAccessCodeLookup: lookup, status: { in: ACTIVE_STATUSES } } }),
      ]);
      if (shares === 0 && sessions === 0) return code;
    }
    throw new ApiError(503, 'CODE_SPACE_EXHAUSTED', 'Could not allocate an access code. Please retry.');
  }
  // -------------------------------------------------------------------------

  private async loadAuthorized(sessionId: string, secret: string | undefined, viewer: AuthUser | null, ip: string) {
    await this.rateLimit.assertNotBlocked([RlKeys.probeIp(ip)]);
    const deny = async (): Promise<never> => {
      await this.rateLimit.record([{ key: RlKeys.probeIp(ip), rule: this.config.rateLimits.probeIp }]);
      this.events.record('UPLOAD_SECRET_INVALID', { ip, userId: viewer?.id });
      throw Errors.notFound();
    };
    if (!UUID_PATTERN.test(sessionId) || typeof secret !== 'string' || !SECRET_PATTERN.test(secret)) return deny();

    const session = await this.prisma.uploadSession.findUnique({ where: { id: sessionId }, include: { blob: true } });
    if (!session || !safeEqual(session.secretHash, sha256Hex(secret))) return deny();
    // Sessions started by an account stay bound to that account.
    if (session.userId && session.userId !== viewer?.id) return deny();
    return session;
  }

  private async reload(sessionId: string) {
    return this.prisma.uploadSession.findUniqueOrThrow({ where: { id: sessionId }, include: { blob: true } });
  }

  private async presentStatus(session: UploadSession) {
    const chunks = await this.prisma.uploadChunk.findMany({
      where: { sessionId: session.id },
      select: { index: true },
      orderBy: { index: 'asc' },
    });
    let file = null;
    if (session.status === 'COMPLETED' && session.resultFileId) {
      const f = await this.prisma.file.findUnique({ where: { id: session.resultFileId } });
      if (f) {
        file = {
          publicId: f.publicId,
          filename: f.originalFilename,
          sizeBytes: num(f.sizeBytes),
          mimeType: f.mimeType,
          visibility: f.visibility,
          retention: f.retention,
          expiresAt: f.expiresAt?.toISOString() ?? null,
          status: f.status,
        };
      }
    }
    return {
      uploadId: session.id,
      kind: session.kind,
      status: session.status,
      declaredSize: num(session.declaredSize),
      chunkSize: session.chunkSize,
      totalChunks: session.totalChunks,
      receivedBytes: num(session.receivedBytes),
      receivedChunks: chunks.map((c) => c.index),
      failureReason: session.failureReason,
      expiresAt: session.expiresAt.toISOString(),
      file,
    };
  }

  private checkFilename(raw: string, ip: string, viewer: AuthUser | null): SanitizedFilename {
    try {
      const filename = sanitizeFilename(raw);
      checkExtensionPolicy(filename, this.config.blockedExtensions);
      return filename;
    } catch (err) {
      if (err instanceof PolicyViolation) {
        this.events.record('UPLOAD_REJECTED', {
          ip,
          userId: viewer?.id,
          detail: { reason: err.code, filename: raw.replace(/\0/g, '\\0').slice(0, 200) },
        });
      }
      throw policyError(err);
    }
  }

  private checkSize(size: number, limits: EffectiveLimits): void {
    if (size > this.config.maxFileSizeBytes) {
      throw new ApiError(413, 'FILE_TOO_LARGE', 'The file exceeds the maximum upload size.', {
        maxBytes: this.config.maxFileSizeBytes,
      });
    }
    if (size > limits.maxFileSizeBytes) {
      throw new ApiError(413, 'FILE_TOO_LARGE', 'The file exceeds your maximum upload size.', {
        maxBytes: limits.maxFileSizeBytes,
      });
    }
  }

  private async consumeInitBudget(ip: string): Promise<void> {
    const key = RlKeys.uploadInitIp(ip);
    await this.rateLimit.assertNotBlocked([key]);
    await this.rateLimit.record([{ key, rule: this.config.rateLimits.uploadInitIp }]);
  }

  private async assertSessionBudget(initiator: AuthUser | null, ip: string): Promise<void> {
    const active = await this.prisma.uploadSession.count({
      where: initiator
        ? { userId: initiator.id, status: { in: ACTIVE_STATUSES } }
        : { isAnonymous: true, clientIp: ip.slice(0, 64), status: { in: ACTIVE_STATUSES } },
    });
    const max = initiator ? this.config.maxActiveSessionsPerUser : this.config.maxActiveSessionsPerIp;
    if (active >= max) {
      throw new ApiError(429, 'TOO_MANY_ACTIVE_UPLOADS', 'Too many uploads in progress. Finish or cancel one first.', {
        retryAfterSeconds: 30,
      });
    }
  }

  private async assertDiskSpace(size: number): Promise<void> {
    // Chunks and the assembled blob coexist briefly: require ~2x plus margin.
    const needed = encryptedBlobSize(size, this.config.segmentSize) * 2 + this.config.minFreeDiskBytes;
    const free = await this.storage.freeBytes();
    if (free < needed) {
      throw new ApiError(507, 'STORAGE_FULL', 'The server does not have enough free disk space for this upload.');
    }
  }
}

function policyError(err: unknown): unknown {
  if (err instanceof PolicyViolation) return new ApiError(422, err.code, err.message);
  return err;
}
