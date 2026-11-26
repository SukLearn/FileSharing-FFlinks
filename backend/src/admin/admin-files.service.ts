import { Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { Errors } from '../common/api-error';
import { PUBLIC_ID_PATTERN, UUID_PATTERN } from '../common/random';
import type { AuthUser } from '../common/request';
import { num } from '../common/request';
import { FileAccessService } from '../files/file-access.service';
import { FileLifecycleService } from '../files/file-lifecycle.service';
import { presentFile } from '../files/file.presenter';
import { FileSort, orderByFor } from '../files/files.service';
import type { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import type { ReplacementInitInput } from '../uploads/upload.schemas';
import { UploadsService } from '../uploads/uploads.service';

const PAGE_SIZE = 25;

export interface AdminFileFilter {
  visibility: 'all' | 'public' | 'private';
  ownership: 'all' | 'user' | 'anonymous' | 'admin';
  status: 'live' | 'all' | 'expired' | 'deleted' | 'quarantined' | 'pending';
  expiration: 'all' | 'permanent' | 'expiring' | 'expired';
  uploaderId?: string;
  sort: FileSort;
  page: number;
}

@Injectable()
export class AdminFilesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: FileAccessService,
    private readonly lifecycle: FileLifecycleService,
    private readonly uploads: UploadsService,
    private readonly audit: AuditService,
  ) {}

  async list(f: AdminFileFilter) {
    const now = new Date();
    const where: Prisma.FileWhereInput = {};
    if (f.visibility !== 'all') where.visibility = f.visibility === 'public' ? 'PUBLIC' : 'PRIVATE';
    if (f.ownership !== 'all') where.ownership = f.ownership === 'user' ? 'USER' : f.ownership === 'anonymous' ? 'ANONYMOUS' : 'ADMIN';
    switch (f.status) {
      case 'live':
        where.status = { in: ['AVAILABLE', 'PENDING_SCAN', 'QUARANTINED'] };
        where.purgedAt = null;
        break;
      case 'expired':
        where.status = 'EXPIRED';
        break;
      case 'deleted':
        where.status = 'DELETED';
        break;
      case 'quarantined':
        where.status = 'QUARANTINED';
        break;
      case 'pending':
        where.status = 'PENDING_SCAN';
        break;
    }
    if (f.expiration === 'permanent') where.expiresAt = null;
    if (f.expiration === 'expiring') where.expiresAt = { gt: now };
    if (f.expiration === 'expired') where.expiresAt = { lte: now };
    if (f.uploaderId) {
      if (!UUID_PATTERN.test(f.uploaderId)) throw Errors.validation('Invalid uploader id.');
      where.uploaderId = f.uploaderId;
    }

    const [total, files] = await Promise.all([
      this.prisma.file.count({ where }),
      this.prisma.file.findMany({ where, orderBy: orderByFor(f.sort), skip: (f.page - 1) * PAGE_SIZE, take: PAGE_SIZE }),
    ]);
    return {
      items: files.map((file) => ({
        ...presentFile(file, { canView: true, canDownload: this.access.isLive(file), canManage: true }),
        uploaderId: file.uploaderId,
        purgedAt: file.purgedAt?.toISOString() ?? null,
      })),
      page: f.page,
      pageSize: PAGE_SIZE,
      total,
    };
  }

  async detail(publicId: string) {
    const file = await this.load(publicId);
    const [blob, replacements, shares, downloads, recentDownloads] = await Promise.all([
      file.blobId ? this.prisma.encryptedBlob.findUnique({ where: { id: file.blobId } }) : null,
      this.prisma.fileReplacement.findMany({ where: { fileId: file.id }, orderBy: { createdAt: 'desc' } }),
      this.prisma.fileShare.findMany({
        where: { fileId: file.id },
        include: { _count: { select: { grants: { where: { revokedAt: null } } } } },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.downloadEvent.count({ where: { fileId: file.id } }),
      this.prisma.downloadEvent.findMany({ where: { fileId: file.id }, orderBy: { createdAt: 'desc' }, take: 10 }),
    ]);
    return {
      file: {
        ...presentFile(file, { canView: true, canDownload: this.access.isLive(file), canManage: true }),
        uploaderId: file.uploaderId,
        sha256: file.sha256,
        purgedAt: file.purgedAt?.toISOString() ?? null,
        scannedAt: file.scannedAt?.toISOString() ?? null,
      },
      storage: blob
        ? {
            algorithm: blob.algorithm,
            keyVersion: blob.kekVersion,
            segmentSize: blob.segmentSize,
            currentBinarySizeBytes: num(blob.plaintextSize),
            encryptedSizeBytes: num(blob.encryptedSize),
            storedAt: blob.committedAt?.toISOString() ?? null,
          }
        : null,
      replacements: replacements.map((r) => ({
        id: r.id,
        admin: r.adminUsername,
        previousSizeBytes: num(r.previousSizeBytes),
        newSizeBytes: num(r.newSizeBytes),
        previousSha256: r.previousSha256,
        newSha256: r.newSha256,
        newDetectedMime: r.newDetectedMime,
        createdAt: r.createdAt.toISOString(),
      })),
      shares: shares.map((s) => ({
        id: s.id,
        type: s.type,
        tokenHint: s.tokenHint,
        createdAt: s.createdAt.toISOString(),
        revokedAt: s.revokedAt?.toISOString() ?? null,
        useCount: s.useCount,
        activeGrants: s._count.grants,
      })),
      downloads: {
        total: downloads,
        recent: recentDownloads.map((d) => ({
          at: d.createdAt.toISOString(),
          bytes: num(d.bytesSent),
          completed: d.completed,
          ranged: d.ranged,
          ip: d.ip,
        })),
      },
    };
  }

  async delete(admin: AuthUser, publicId: string) {
    const file = await this.load(publicId);
    if (file.status !== 'DELETED') await this.lifecycle.deleteNow(file.id);
    await this.audit.log({
      admin,
      action: 'FILE_DELETED',
      targetType: 'FILE',
      targetId: file.publicId,
      before: { filename: file.originalFilename, sizeBytes: file.sizeBytes, status: file.status, uploader: file.uploaderDisplay },
    });
  }

  async revokeSharing(admin: AuthUser, publicId: string) {
    const file = await this.load(publicId);
    const now = new Date();
    const result = await this.prisma.$transaction(async (tx) => {
      const shares = await tx.fileShare.updateMany({ where: { fileId: file.id, revokedAt: null }, data: { revokedAt: now, revokedById: admin.id } });
      const grants = await tx.shareGrant.updateMany({ where: { fileId: file.id, revokedAt: null }, data: { revokedAt: now } });
      await tx.file.update({ where: { id: file.id }, data: { sharingEnabled: false } });
      await this.audit.log(
        {
          admin,
          action: 'FILE_SHARING_REVOKED',
          targetType: 'FILE',
          targetId: file.publicId,
          before: { sharingEnabled: file.sharingEnabled },
          after: { sharingEnabled: false, revokedShares: shares.count, revokedGrants: grants.count },
        },
        tx,
      );
      return { revokedShares: shares.count, revokedGrants: grants.count };
    });
    return result;
  }

  async startReplacement(admin: AuthUser, ip: string, publicId: string, input: ReplacementInitInput) {
    const file = await this.load(publicId);
    const result = await this.uploads.initReplacement(admin, ip, file, input);
    await this.audit.log({
      admin,
      action: 'FILE_REPLACEMENT_STARTED',
      targetType: 'FILE',
      targetId: file.publicId,
      before: { sizeBytes: file.sizeBytes },
      after: { declaredSizeBytes: input.size, uploadId: result.uploadId },
    });
    return result;
  }

  private async load(publicId: string) {
    if (!PUBLIC_ID_PATTERN.test(publicId)) throw Errors.notFound();
    const file = await this.prisma.file.findUnique({ where: { publicId } });
    if (!file) throw Errors.notFound();
    return file;
  }
}
