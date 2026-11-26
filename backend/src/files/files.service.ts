import { Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { ApiError, Errors } from '../common/api-error';
import { PUBLIC_ID_PATTERN } from '../common/random';
import type { AuthUser } from '../common/request';
import { AppConfig } from '../config/app-config';
import { Prisma, type File } from '../generated/prisma/client';
import type { RetentionPolicy, Visibility } from '../generated/prisma/enums';
import { PrismaService } from '../prisma/prisma.service';
import { RateLimitService, RlKeys } from '../security/rate-limit.service';
import { SecurityEventsService, SecurityEventType } from '../security/security-events.service';
import { SettingsService } from '../settings/settings.service';
import { QuotaService } from '../storage/quota.service';
import { ARCHIVE_MIMES, DOCUMENT_MIMES } from '../uploads/signature-detector';
import { computeExpiresAt, sanitizeDescription } from '../uploads/upload-policy';
import { AccessDecision, FileAccessService } from './file-access.service';
import { FileLifecycleService } from './file-lifecycle.service';
import { presentFile } from './file.presenter';
import type { GuestEntry } from '../shares/guest-access.service';

export const PAGE_SIZE = 25;
export type FileSort = 'newest' | 'oldest' | 'largest' | 'smallest' | 'name' | 'expiring';
export type FileTypeFilter = 'all' | 'image' | 'video' | 'audio' | 'document' | 'archive' | 'other';

export interface UpdateFileInput {
  description?: string | null;
  visibility?: Visibility;
  retention?: RetentionPolicy;
  sharingEnabled?: boolean;
}

export function orderByFor(sort: FileSort): Prisma.FileOrderByWithRelationInput[] {
  switch (sort) {
    case 'oldest':
      return [{ uploadedAt: 'asc' }];
    case 'largest':
      return [{ sizeBytes: 'desc' }, { uploadedAt: 'desc' }];
    case 'smallest':
      return [{ sizeBytes: 'asc' }, { uploadedAt: 'desc' }];
    case 'name':
      return [{ originalFilename: 'asc' }];
    case 'expiring':
      return [{ expiresAt: { sort: 'asc', nulls: 'last' } }, { uploadedAt: 'desc' }];
    default:
      return [{ uploadedAt: 'desc' }];
  }
}

export function typeFilter(type: FileTypeFilter): Prisma.FileWhereInput {
  switch (type) {
    case 'image':
      return { mimeType: { startsWith: 'image/' } };
    case 'video':
      return { mimeType: { startsWith: 'video/' } };
    case 'audio':
      return { mimeType: { startsWith: 'audio/' } };
    case 'archive':
      return { mimeType: { in: ARCHIVE_MIMES } };
    case 'document':
      return { OR: [{ mimeType: { in: DOCUMENT_MIMES } }, { mimeType: { startsWith: 'text/' } }] };
    case 'other':
      return {
        AND: [
          { NOT: { mimeType: { startsWith: 'image/' } } },
          { NOT: { mimeType: { startsWith: 'video/' } } },
          { NOT: { mimeType: { startsWith: 'audio/' } } },
          { NOT: { mimeType: { startsWith: 'text/' } } },
          { mimeType: { notIn: [...ARCHIVE_MIMES, ...DOCUMENT_MIMES] } },
        ],
      };
    default:
      return {};
  }
}

@Injectable()
export class FilesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    private readonly access: FileAccessService,
    private readonly lifecycle: FileLifecycleService,
    private readonly rateLimit: RateLimitService,
    private readonly events: SecurityEventsService,
    private readonly settings: SettingsService,
    private readonly quota: QuotaService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Resolves a file for a viewer. Unknown ids, malformed ids and files the
   * viewer may not see all produce the same 404 and count as probing.
   */
  async lookup(
    publicId: string,
    viewer: AuthUser | null,
    ip: string,
    guest: GuestEntry[] = [],
  ): Promise<{ file: File; access: AccessDecision }> {
    await this.rateLimit.assertNotBlocked(this.probeKeys(ip, viewer));
    if (!PUBLIC_ID_PATTERN.test(publicId)) return this.probeFailure(ip, viewer, 'RESOURCE_PROBE', publicId);
    const file = await this.prisma.file.findUnique({ where: { publicId } });
    if (!file) return this.probeFailure(ip, viewer, 'RESOURCE_PROBE', publicId);
    const access = await this.access.evaluate(file, viewer, guest);
    if (!access.canView) {
      return this.probeFailure(
        ip,
        viewer,
        file.visibility === 'PRIVATE' ? 'PRIVATE_ACCESS_DENIED' : 'RESOURCE_PROBE',
        publicId,
      );
    }
    return { file, access };
  }

  /** Same as lookup but additionally requires management rights. */
  async lookupManaged(publicId: string, viewer: AuthUser, ip: string): Promise<File> {
    const { file, access } = await this.lookup(publicId, viewer, ip);
    if (!access.canManage) return this.probeFailure(ip, viewer, 'PRIVATE_ACCESS_DENIED', publicId);
    return file;
  }

  probeKeys(ip: string, viewer: AuthUser | null): string[] {
    return viewer ? [RlKeys.probeIp(ip), RlKeys.probeAccount(viewer.id)] : [RlKeys.probeIp(ip)];
  }

  async probeFailure(ip: string, viewer: AuthUser | null, type: SecurityEventType, subject: string): Promise<never> {
    const rl = this.config.rateLimits;
    await this.rateLimit.record(
      viewer
        ? [
            { key: RlKeys.probeIp(ip), rule: rl.probeIp },
            { key: RlKeys.probeAccount(viewer.id), rule: rl.probeAccount },
          ]
        : [{ key: RlKeys.probeIp(ip), rule: rl.probeIp }],
    );
    this.events.record(type, { ip, userId: viewer?.id, subject: this.events.fingerprint(`id:${subject}`) });
    throw Errors.notFound();
  }

  async publicListing(sort: FileSort, type: FileTypeFilter, page: number) {
    const settings = await this.settings.get();
    if (!settings.publicListingEnabled) {
      return { enabled: false, items: [], page: 1, pageSize: PAGE_SIZE, total: 0 };
    }
    const now = new Date();
    const where: Prisma.FileWhereInput = {
      visibility: 'PUBLIC',
      status: 'AVAILABLE',
      purgedAt: null,
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      ...typeFilter(type),
    };
    const [total, files] = await Promise.all([
      this.prisma.file.count({ where }),
      this.prisma.file.findMany({
        where,
        orderBy: orderByFor(sort),
        skip: (page - 1) * PAGE_SIZE,
        take: PAGE_SIZE,
      }),
    ]);
    return {
      enabled: true,
      items: files.map((f) => presentFile(f, { canView: true, canDownload: true, canManage: false })),
      page,
      pageSize: PAGE_SIZE,
      total,
    };
  }

  async myFiles(
    user: AuthUser,
    scope: 'active' | 'history',
    sort: FileSort,
    visibility: 'all' | 'public' | 'private',
    page: number,
  ) {
    const where: Prisma.FileWhereInput = {
      ownership: 'USER',
      uploaderId: user.id,
      ...(scope === 'active' ? { status: { notIn: ['EXPIRED', 'DELETED'] }, purgedAt: null } : {}),
      ...(visibility === 'public' ? { visibility: 'PUBLIC' } : visibility === 'private' ? { visibility: 'PRIVATE' } : {}),
    };
    const [total, files] = await Promise.all([
      this.prisma.file.count({ where }),
      this.prisma.file.findMany({
        where,
        orderBy: orderByFor(sort),
        skip: (page - 1) * PAGE_SIZE,
        take: PAGE_SIZE,
        include: {
          _count: {
            select: {
              shares: { where: { revokedAt: null } },
              grants: { where: { revokedAt: null } },
            },
          },
        },
      }),
    ]);
    return {
      items: files.map((f) => ({
        ...presentFile(f, {
          canView: true,
          canDownload: this.access.isLive(f),
          canManage: true,
        }),
        activeShares: f._count.shares,
        activeGrants: f._count.grants,
      })),
      page,
      pageSize: PAGE_SIZE,
      total,
    };
  }

  async sharedWithMe(user: AuthUser) {
    const now = new Date();
    const grants = await this.prisma.shareGrant.findMany({
      where: {
        userId: user.id,
        revokedAt: null,
        share: { revokedAt: null },
        file: {
          sharingEnabled: true,
          visibility: 'PRIVATE',
          status: 'AVAILABLE',
          purgedAt: null,
          OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
        },
      },
      include: { file: true },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    const seen = new Set<string>();
    const items = [];
    for (const g of grants) {
      if (seen.has(g.fileId)) continue;
      seen.add(g.fileId);
      items.push({
        ...presentFile(g.file, { canView: true, canDownload: true, canManage: false }),
        grantedAt: g.createdAt.toISOString(),
      });
    }
    return { items };
  }

  async updateSettings(publicId: string, viewer: AuthUser, ip: string, input: UpdateFileInput) {
    const file = await this.lookupManaged(publicId, viewer, ip);
    if (file.status === 'DELETED' || file.status === 'EXPIRED' || file.purgedAt) {
      throw Errors.conflict('FILE_NOT_LIVE', 'Expired or deleted files cannot be changed.');
    }
    const data: Prisma.FileUpdateInput = {};
    if (input.description !== undefined) data.description = sanitizeDescription(input.description);
    if (input.visibility !== undefined) data.visibility = input.visibility;
    if (input.sharingEnabled !== undefined) data.sharingEnabled = input.sharingEnabled;
    if (input.retention !== undefined && input.retention !== file.retention) {
      if (file.ownership !== 'USER' || !file.uploaderId) {
        throw new ApiError(422, 'RETENTION_NOT_ALLOWED', 'Retention of anonymous or retained files cannot be changed.');
      }
      const ownerLimits = await this.quota.limitsForUserId(file.uploaderId);
      if (!ownerLimits.allowedRetentions.includes(input.retention)) {
        throw new ApiError(422, 'RETENTION_NOT_ALLOWED', 'This retention option is not available for this account.');
      }
      // A changed retention restarts the countdown from now.
      data.retention = input.retention;
      data.expiresAt = computeExpiresAt(input.retention, new Date());
    }

    const updated = await this.prisma.file.update({ where: { id: file.id }, data });
    if (viewer.role === 'ADMIN' && !this.access.isOwner(file, viewer)) {
      await this.audit.log({
        admin: viewer,
        action: 'FILE_SETTINGS_CHANGED',
        targetType: 'FILE',
        targetId: file.publicId,
        before: pick(file, ['description', 'visibility', 'retention', 'sharingEnabled', 'expiresAt']),
        after: pick(updated, ['description', 'visibility', 'retention', 'sharingEnabled', 'expiresAt']),
        detail: 'File settings changed by administrator',
      });
    }
    return presentFile(updated, await this.access.evaluate(updated, viewer));
  }

  async delete(publicId: string, viewer: AuthUser, ip: string): Promise<void> {
    const file = await this.lookupManaged(publicId, viewer, ip);
    if (file.status === 'DELETED' || file.purgedAt) return;
    await this.lifecycle.deleteNow(file.id);
    if (viewer.role === 'ADMIN' && !this.access.isOwner(file, viewer)) {
      await this.audit.log({
        admin: viewer,
        action: 'FILE_DELETED',
        targetType: 'FILE',
        targetId: file.publicId,
        before: { filename: file.originalFilename, sizeBytes: file.sizeBytes, uploader: file.uploaderDisplay },
      });
    }
  }

  async recordDownload(fileId: string, viewer: AuthUser | null, ip: string, bytes: number, ranged: boolean, completed: boolean) {
    await this.prisma.downloadEvent.create({
      data: { fileId, userId: viewer?.id ?? null, ip: ip.slice(0, 64), bytesSent: BigInt(bytes), ranged, completed },
    });
    if (completed) {
      await this.prisma.file.update({ where: { id: fileId }, data: { downloadCount: { increment: 1 } } });
    }
  }
}

function pick<T extends object, K extends keyof T>(obj: T, keys: K[]): Pick<T, K> {
  const out = {} as Pick<T, K>;
  for (const k of keys) out[k] = obj[k];
  return out;
}
