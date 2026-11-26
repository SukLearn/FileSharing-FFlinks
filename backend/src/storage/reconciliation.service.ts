import { Injectable } from '@nestjs/common';
import { relative } from 'node:path';
import { AuditService } from '../audit/audit.service';
import { Errors } from '../common/api-error';
import { UUID_PATTERN } from '../common/random';
import type { AuthUser } from '../common/request';
import { PrismaService } from '../prisma/prisma.service';
import { BlobStorageService } from './blob-storage.service';
import { QuotaService } from './quota.service';

export type ReconcileAction =
  | 'QUARANTINE_ORPHAN_BINARIES'
  | 'MARK_MISSING_UNAVAILABLE'
  | 'RELEASE_STALE_RESERVATIONS'
  | 'REMOVE_ORPHAN_TEMP'
  | 'DELETE_DANGLING_KEYS'
  | 'PURGE_ORPHANED_DIRECTORY';

const LIMIT = 200;

/**
 * Compares database records with the files on disk.
 *
 * `scan()` is read-only and returns a report. Each corrective action is a
 * separate, explicit administrator request that re-scans first and is
 * audited. Orphan binaries are moved to `orphaned/`, never deleted directly;
 * files whose binary is missing are only marked unavailable.
 */
@Injectable()
export class ReconciliationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: BlobStorageService,
    private readonly quota: QuotaService,
    private readonly audit: AuditService,
  ) {}

  async scan() {
    const [files, blobs, disk, tempDirs, activeSessions, staleReservations, orphaned, usage] = await Promise.all([
      this.prisma.file.findMany({
        where: { purgedAt: null },
        select: { id: true, publicId: true, originalFilename: true, status: true, blobId: true, sizeBytes: true },
      }),
      this.prisma.encryptedBlob.findMany({
        select: {
          id: true,
          encryptedSize: true,
          committedAt: true,
          retiredAt: true,
          file: { select: { id: true } },
          uploadSession: { select: { id: true, status: true } },
        },
      }),
      this.storage.listBlobFiles(),
      this.storage.listSessionDirs(),
      this.prisma.uploadSession.findMany({
        where: { status: { in: ['UPLOADING', 'FINALIZING'] } },
        select: { id: true },
      }),
      this.prisma.storageReservation.findMany({
        where: { status: 'ACTIVE', OR: [{ sessionId: null }, { session: { status: { notIn: ['UPLOADING', 'FINALIZING'] } } }] },
        select: { id: true, bytes: true, sessionId: true },
      }),
      this.storage.listOrphaned(),
      this.quota.snapshot(),
    ]);

    const diskById = new Map(disk.filter((d) => d.blobId).map((d) => [d.blobId as string, d]));
    const blobById = new Map(blobs.map((b) => [b.id, b]));
    const activeIds = new Set(activeSessions.map((s) => s.id));

    const missingBinaries = files
      .filter((f) => f.blobId && !diskById.has(f.blobId) && f.status !== 'DELETED' && f.status !== 'EXPIRED')
      .map((f) => ({ publicId: f.publicId, filename: f.originalFilename, status: f.status }));

    const sizeMismatches = blobs
      .filter((b) => b.committedAt && diskById.has(b.id) && diskById.get(b.id)!.size !== Number(b.encryptedSize))
      .map((b) => ({ blob: b.id.slice(0, 8), expected: Number(b.encryptedSize), actual: diskById.get(b.id)!.size }));

    const filesWithoutBlob = files
      .filter((f) => !f.blobId && f.status !== 'DELETED' && f.status !== 'EXPIRED')
      .map((f) => ({ publicId: f.publicId, filename: f.originalFilename, status: f.status }));

    const orphanBinaries = disk
      .filter((d) => !d.blobId || !blobById.has(d.blobId))
      .map((d) => ({ path: relative(this.storage.filesDir, d.path), size: d.size }));

    const danglingKeys = blobs
      .filter(
        (b) =>
          !b.file &&
          !b.retiredAt &&
          (!b.uploadSession || !['UPLOADING', 'FINALIZING'].includes(b.uploadSession.status)) &&
          !diskById.has(b.id),
      )
      .map((b) => ({ blob: b.id.slice(0, 8) }));

    const orphanTemp = tempDirs
      .filter((d) => !UUID_PATTERN.test(d.name) || !activeIds.has(d.name))
      .map((d) => ({ name: d.name, modifiedAt: new Date(d.mtimeMs).toISOString() }));

    const diskBytes = disk.reduce((s, d) => s + d.size, 0);

    return {
      generatedAt: new Date().toISOString(),
      summary: {
        databaseFiles: files.length,
        diskBlobs: disk.length,
        diskBytes,
        logicalUsedBytes: usage.usedBytes,
        reservedBytes: usage.reservedBytes,
        missingBinaries: missingBinaries.length,
        sizeMismatches: sizeMismatches.length,
        filesWithoutBlob: filesWithoutBlob.length,
        orphanBinaries: orphanBinaries.length,
        danglingKeys: danglingKeys.length,
        orphanTempDirs: orphanTemp.length,
        staleReservations: staleReservations.length,
        quarantinedOrphans: orphaned.length,
      },
      issues: {
        missingBinaries: missingBinaries.slice(0, LIMIT),
        sizeMismatches: sizeMismatches.slice(0, LIMIT),
        filesWithoutBlob: filesWithoutBlob.slice(0, LIMIT),
        orphanBinaries: orphanBinaries.slice(0, LIMIT),
        danglingKeys: danglingKeys.slice(0, LIMIT),
        orphanTempDirs: orphanTemp.slice(0, LIMIT),
        staleReservations: staleReservations
          .slice(0, LIMIT)
          .map((r) => ({ id: r.id, bytes: Number(r.bytes), sessionId: r.sessionId })),
        quarantinedOrphans: orphaned.slice(0, LIMIT),
      },
    };
  }

  async apply(admin: AuthUser, action: ReconcileAction) {
    let affected = 0;
    switch (action) {
      case 'QUARANTINE_ORPHAN_BINARIES': {
        const disk = await this.storage.listBlobFiles();
        const known = new Set((await this.prisma.encryptedBlob.findMany({ select: { id: true } })).map((b) => b.id));
        for (const d of disk) {
          if (!d.blobId || !known.has(d.blobId)) {
            await this.storage.moveToOrphaned(d.path);
            affected++;
          }
        }
        break;
      }
      case 'MARK_MISSING_UNAVAILABLE': {
        const disk = new Set((await this.storage.listBlobFiles()).map((d) => d.blobId));
        const files = await this.prisma.file.findMany({
          where: { purgedAt: null, blobId: { not: null }, status: { in: ['AVAILABLE', 'PENDING_SCAN'] } },
          select: { id: true, blobId: true },
        });
        for (const f of files) {
          if (!disk.has(f.blobId)) {
            await this.prisma.file.update({
              where: { id: f.id },
              data: { status: 'QUARANTINED', scanResult: 'MISSING_BINARY' },
            });
            affected++;
          }
        }
        break;
      }
      case 'RELEASE_STALE_RESERVATIONS': {
        const { count } = await this.prisma.storageReservation.updateMany({
          where: {
            status: 'ACTIVE',
            OR: [{ sessionId: null }, { session: { status: { notIn: ['UPLOADING', 'FINALIZING'] } } }],
          },
          data: { status: 'RELEASED', releasedAt: new Date() },
        });
        affected = count;
        break;
      }
      case 'REMOVE_ORPHAN_TEMP': {
        const active = new Set(
          (
            await this.prisma.uploadSession.findMany({
              where: { status: { in: ['UPLOADING', 'FINALIZING'] } },
              select: { id: true },
            })
          ).map((s) => s.id),
        );
        for (const d of await this.storage.listSessionDirs()) {
          if (UUID_PATTERN.test(d.name) && !active.has(d.name)) {
            await this.storage.removeSessionDir(d.name);
            affected++;
          }
        }
        break;
      }
      case 'DELETE_DANGLING_KEYS': {
        const disk = new Set((await this.storage.listBlobFiles()).map((d) => d.blobId));
        const blobs = await this.prisma.encryptedBlob.findMany({
          where: {
            file: null,
            retiredAt: null,
            OR: [{ uploadSession: null }, { uploadSession: { status: { notIn: ['UPLOADING', 'FINALIZING'] } } }],
          },
          select: { id: true },
        });
        for (const b of blobs) {
          if (!disk.has(b.id)) {
            await this.prisma.encryptedBlob.delete({ where: { id: b.id } });
            affected++;
          }
        }
        break;
      }
      case 'PURGE_ORPHANED_DIRECTORY':
        affected = await this.storage.purgeOrphaned();
        break;
      default:
        throw Errors.validation('Unknown reconciliation action.');
    }
    await this.audit.log({ admin, action: 'STORAGE_RECONCILE_ACTION', targetType: 'STORAGE', after: { action, affected } });
    return { action, affected, report: await this.scan() };
  }
}
