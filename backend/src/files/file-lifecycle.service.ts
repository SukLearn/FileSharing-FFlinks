import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { BlobStorageService } from '../storage/blob-storage.service';
import { UploadCleanupService } from '../uploads/upload-cleanup.service';

/**
 * Expiration, deletion and purging of stored files.
 *
 * Safety rules:
 *  - A binary is deleted only for a file the database has already marked
 *    EXPIRED or DELETED. Database or filesystem errors abort the purge of
 *    that file; it is retried on the next run. Nothing is deleted on guesses.
 *  - Storage is released (purgedAt set) only after the binary is gone.
 */
@Injectable()
export class FileLifecycleService {
  private readonly logger = new Logger(FileLifecycleService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: BlobStorageService,
    private readonly cleanup: UploadCleanupService,
  ) {}

  /** Marks files whose expiration time has passed as EXPIRED. */
  async expireDue(now = new Date()): Promise<number> {
    const { count } = await this.prisma.file.updateMany({
      where: {
        status: { in: ['AVAILABLE', 'PENDING_SCAN', 'QUARANTINED'] },
        expiresAt: { not: null, lte: now },
      },
      data: { status: 'EXPIRED' },
    });
    if (count > 0) this.logger.log(`Marked ${count} file(s) as expired`);
    return count;
  }

  /** Marks a live file as deleted (idempotent). */
  async markDeleted(fileId: string): Promise<boolean> {
    const { count } = await this.prisma.file.updateMany({
      where: { id: fileId, status: { notIn: ['DELETED'] }, purgedAt: null },
      data: { status: 'DELETED', deletedAt: new Date() },
    });
    return count === 1;
  }

  /** Deletes a file now: marks it deleted, then removes the binary. */
  async deleteNow(fileId: string): Promise<void> {
    await this.markDeleted(fileId);
    try {
      await this.purge(fileId);
    } catch (err) {
      this.logger.warn(`Purge of ${fileId} deferred to the worker: ${(err as Error).message}`);
    }
  }

  /** Removes binary + key material of an expired/deleted file. */
  async purge(fileId: string): Promise<boolean> {
    const file = await this.prisma.file.findUnique({ where: { id: fileId } });
    if (!file || file.purgedAt) return false;
    if (file.status !== 'EXPIRED' && file.status !== 'DELETED') {
      throw new Error(`Refusing to purge file ${fileId} in status ${file.status}`);
    }

    // Stop any replacement upload targeting this file.
    const replacements = await this.prisma.uploadSession.findMany({
      where: { targetFileId: fileId, status: 'UPLOADING' },
      select: { id: true },
    });
    for (const r of replacements) await this.cleanup.abandon(r.id, 'CANCELLED', 'Target file was removed');

    if (file.blobId) await this.storage.deleteBlob(file.blobId);

    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.file.updateMany({
        where: { id: fileId, purgedAt: null, status: { in: ['EXPIRED', 'DELETED'] } },
        data: { purgedAt: new Date(), blobId: null },
      });
      if (updated.count === 1 && file.blobId) {
        await tx.encryptedBlob.deleteMany({ where: { id: file.blobId } });
      }
      // Guest access codes of a removed file must never resolve again.
      await tx.fileShare.updateMany({ where: { fileId, codeLookup: { not: null } }, data: { codeLookup: null } });
    });
    return true;
  }

  /** Purges every expired/deleted file that still has a binary. */
  async purgeDue(limit = 200): Promise<{ purged: number; failed: number }> {
    const files = await this.prisma.file.findMany({
      where: { status: { in: ['EXPIRED', 'DELETED'] }, purgedAt: null },
      select: { id: true },
      take: limit,
    });
    let purged = 0;
    let failed = 0;
    for (const f of files) {
      try {
        if (await this.purge(f.id)) purged++;
      } catch (err) {
        failed++;
        this.logger.warn(`Could not purge file ${f.id}: ${(err as Error).message}`);
      }
    }
    return { purged, failed };
  }

  /** Deletes blobs superseded by administrative replacements. */
  async purgeRetiredBlobs(limit = 100): Promise<number> {
    const blobs = await this.prisma.encryptedBlob.findMany({
      where: { retiredAt: { not: null }, file: null },
      select: { id: true },
      take: limit,
    });
    let count = 0;
    for (const b of blobs) {
      try {
        await this.storage.deleteBlob(b.id);
        await this.prisma.encryptedBlob.delete({ where: { id: b.id } });
        count++;
      } catch (err) {
        this.logger.warn(`Could not purge retired blob ${b.id}: ${(err as Error).message}`);
      }
    }
    return count;
  }
}
