import { Injectable, Logger } from '@nestjs/common';
import type { UploadStatus } from '../generated/prisma/enums';
import { PrismaService } from '../prisma/prisma.service';
import { BlobStorageService } from '../storage/blob-storage.service';
import { QuotaService } from '../storage/quota.service';

const ACTIVE_STATUSES: UploadStatus[] = ['UPLOADING', 'FINALIZING'];

/** Terminates unfinished upload sessions safely and idempotently. */
@Injectable()
export class UploadCleanupService {
  private readonly logger = new Logger(UploadCleanupService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: BlobStorageService,
    private readonly quota: QuotaService,
  ) {}

  /**
   * Marks a session terminal, releases its storage reservation, discards its
   * uncommitted blob and deletes temporary chunk data. Returns false when the
   * session was already terminal.
   */
  async abandon(
    sessionId: string,
    status: Extract<UploadStatus, 'CANCELLED' | 'EXPIRED' | 'FAILED' | 'REJECTED'>,
    reason: string,
  ): Promise<boolean> {
    const blobId = await this.prisma.$transaction(async (tx) => {
      const session = await tx.uploadSession.findUnique({ where: { id: sessionId }, select: { blobId: true } });
      const updated = await tx.uploadSession.updateMany({
        where: { id: sessionId, status: { in: ACTIVE_STATUSES } },
        data: { status, failureReason: reason.slice(0, 255), lastActivityAt: new Date() },
      });
      if (updated.count !== 1) return undefined;
      await this.quota.release(tx, sessionId);
      if (session?.blobId) {
        // Only uncommitted blobs are discarded; a committed blob belongs to a file.
        await tx.encryptedBlob.deleteMany({ where: { id: session.blobId, committedAt: null } });
      }
      return session?.blobId ?? null;
    });
    if (blobId === undefined) return false;

    await this.storage
      .removeSessionDir(sessionId)
      .catch((err: Error) => this.logger.warn(`Could not remove temp data for ${sessionId}: ${err.message}`));
    if (blobId) {
      const stillReferenced = await this.prisma.encryptedBlob.findUnique({ where: { id: blobId }, select: { id: true } });
      if (!stillReferenced) await this.storage.deleteBlob(blobId).catch(() => undefined);
    }
    this.logger.log(`Upload ${sessionId} -> ${status}: ${reason}`);
    return true;
  }
}
