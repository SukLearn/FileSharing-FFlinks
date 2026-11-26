import { Injectable, Logger } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { SessionService } from '../auth/session.service';
import { ApiError, Errors } from '../common/api-error';
import { UUID_PATTERN } from '../common/random';
import type { AuthUser } from '../common/request';
import { num } from '../common/request';
import { AppConfig } from '../config/app-config';
import { FileLifecycleService } from '../files/file-lifecycle.service';
import { presentFile } from '../files/file.presenter';
import { orderByFor } from '../files/files.service';
import type { Prisma } from '../generated/prisma/client';
import type { RetentionPolicy } from '../generated/prisma/enums';
import { PrismaService } from '../prisma/prisma.service';
import { QuotaService } from '../storage/quota.service';
import { UploadCleanupService } from '../uploads/upload-cleanup.service';

export interface LimitsInput {
  maxFileSizeBytes: number | null;
  maxStorageBytes: number | null;
  maxFileCount: number | null;
  uploadsAllowed: boolean;
  allowedRetentions: RetentionPolicy[];
}

const PAGE_SIZE = 25;

@Injectable()
export class AdminUsersService {
  private readonly logger = new Logger(AdminUsersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    private readonly quota: QuotaService,
    private readonly sessions: SessionService,
    private readonly cleanup: UploadCleanupService,
    private readonly lifecycle: FileLifecycleService,
    private readonly audit: AuditService,
  ) {}

  async list(status: 'all' | 'active' | 'banned', role: 'all' | 'user' | 'admin', sort: string, page: number) {
    const where: Prisma.UserWhereInput = {
      ...(status === 'active' ? { status: 'ACTIVE' } : status === 'banned' ? { status: 'BANNED' } : {}),
      ...(role === 'user' ? { role: 'USER' } : role === 'admin' ? { role: 'ADMIN' } : {}),
    };
    const orderBy: Prisma.UserOrderByWithRelationInput =
      sort === 'oldest' ? { createdAt: 'asc' } : sort === 'name' ? { username: 'asc' } : { createdAt: 'desc' };

    const usageSort = sort === 'usage';
    const paging: { skip?: number; take: number } = usageSort
      ? { take: 1000 }
      : { skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE };
    const total = await this.prisma.user.count({ where });
    const users = await this.prisma.user.findMany({
      where,
      orderBy,
      ...paging,
      select: {
        id: true,
        username: true,
        email: true,
        role: true,
        status: true,
        createdAt: true,
        lastLoginAt: true,
        bannedAt: true,
      },
    });
    const usage = await this.prisma.file.groupBy({
      by: ['uploaderId'],
      where: { uploaderId: { in: users.map((u) => u.id) }, ownership: 'USER', purgedAt: null },
      _sum: { sizeBytes: true },
      _count: { _all: true },
    });
    const byUser = new Map(usage.map((u) => [u.uploaderId, u]));
    let items = users.map((u) => ({
      ...u,
      createdAt: u.createdAt.toISOString(),
      lastLoginAt: u.lastLoginAt?.toISOString() ?? null,
      bannedAt: u.bannedAt?.toISOString() ?? null,
      usedBytes: Number(byUser.get(u.id)?._sum.sizeBytes ?? 0n),
      fileCount: byUser.get(u.id)?._count._all ?? 0,
    }));
    if (usageSort) {
      items = items.sort((a, b) => b.usedBytes - a.usedBytes).slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
    }
    return { items, page, pageSize: PAGE_SIZE, total };
  }

  async detail(userId: string) {
    const user = await this.load(userId);
    const [limitsRow, effective, usage, sessions, recentFiles] = await Promise.all([
      this.prisma.userLimit.findUnique({ where: { userId } }),
      this.quota.limitsForUserId(userId),
      this.quota.userUsage(userId),
      this.prisma.session.count({ where: { userId } }),
      this.prisma.file.findMany({
        where: { ownership: 'USER', uploaderId: userId },
        orderBy: orderByFor('newest'),
        take: 50,
      }),
    ]);
    return {
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
        role: user.role,
        status: user.status,
        createdAt: user.createdAt.toISOString(),
        lastLoginAt: user.lastLoginAt?.toISOString() ?? null,
        bannedAt: user.bannedAt?.toISOString() ?? null,
        activeSessions: sessions,
      },
      limits: {
        override: limitsRow
          ? {
              maxFileSizeBytes: num(limitsRow.maxFileSizeBytes),
              maxStorageBytes: num(limitsRow.maxStorageBytes),
              maxFileCount: limitsRow.maxFileCount,
              uploadsAllowed: limitsRow.uploadsAllowed,
              allowedRetentions: limitsRow.allowedRetentions,
            }
          : null,
        effective,
      },
      usage,
      uploadHistory: recentFiles.map((f) => presentFile(f, { canView: true, canDownload: false, canManage: true })),
    };
  }

  async ban(admin: AuthUser, userId: string) {
    const user = await this.load(userId);
    this.assertMutable(admin, user, 'ban');
    if (user.status === 'BANNED') return { status: user.status };
    await this.prisma.user.update({ where: { id: userId }, data: { status: 'BANNED', bannedAt: new Date() } });
    // Immediate effect: sessions are gone and uploads in progress stop.
    await this.sessions.destroyAllForUser(userId);
    await this.abandonUploads(userId, 'Account banned');
    await this.audit.log({
      admin,
      action: 'USER_BANNED',
      targetType: 'USER',
      targetId: userId,
      before: { status: user.status },
      after: { status: 'BANNED' },
      detail: user.username,
    });
    return { status: 'BANNED' };
  }

  async unban(admin: AuthUser, userId: string) {
    const user = await this.load(userId);
    if (user.status !== 'BANNED') return { status: user.status };
    await this.prisma.user.update({ where: { id: userId }, data: { status: 'ACTIVE', bannedAt: null } });
    await this.audit.log({
      admin,
      action: 'USER_UNBANNED',
      targetType: 'USER',
      targetId: userId,
      before: { status: 'BANNED' },
      after: { status: 'ACTIVE' },
      detail: user.username,
    });
    return { status: 'ACTIVE' };
  }

  /**
   * Deletes an account. Its files are either kept under administrative
   * ownership (metadata incl. the original uploader display name preserved)
   * or deleted and purged.
   */
  async delete(admin: AuthUser, userId: string, fileAction: 'retain' | 'delete') {
    const user = await this.load(userId);
    this.assertMutable(admin, user, 'delete');
    await this.abandonUploads(userId, 'Account deleted');

    const fileIds = await this.prisma.$transaction(async (tx) => {
      const files = await tx.file.findMany({
        where: { ownership: 'USER', uploaderId: userId },
        select: { id: true },
      });
      if (fileAction === 'retain') {
        await tx.file.updateMany({
          where: { ownership: 'USER', uploaderId: userId },
          data: { ownership: 'ADMIN', uploaderId: null },
        });
      } else {
        await tx.file.updateMany({
          where: { ownership: 'USER', uploaderId: userId, status: { not: 'DELETED' } },
          data: { status: 'DELETED', deletedAt: new Date() },
        });
        await tx.file.updateMany({
          where: { ownership: 'USER', uploaderId: userId },
          data: { ownership: 'ADMIN', uploaderId: null },
        });
      }
      await tx.user.delete({ where: { id: userId } });
      await this.audit.log(
        {
          admin,
          action: 'USER_DELETED',
          targetType: 'USER',
          targetId: userId,
          before: { username: user.username, role: user.role, status: user.status, files: files.length },
          after: { fileAction },
        },
        tx,
      );
      return files.map((f) => f.id);
    });

    if (fileAction === 'delete') {
      for (const id of fileIds) {
        await this.lifecycle.purge(id).catch((err: Error) =>
          this.logger.warn(`Purge of ${id} deferred to the worker: ${err.message}`),
        );
      }
    }
    return { deleted: true, files: fileIds.length, fileAction };
  }

  /** Per-user limits. Values above global hard limits are rejected. */
  async setLimits(admin: AuthUser, userId: string, input: LimitsInput) {
    await this.load(userId);
    const { maxFileSizeBytes, globalQuotaBytes } = this.config;
    if (input.maxFileSizeBytes !== null && input.maxFileSizeBytes > maxFileSizeBytes) {
      throw new ApiError(422, 'LIMIT_ABOVE_GLOBAL', `Per-file limit cannot exceed the global ${maxFileSizeBytes} bytes.`);
    }
    if (input.maxStorageBytes !== null && input.maxStorageBytes > globalQuotaBytes) {
      throw new ApiError(422, 'LIMIT_ABOVE_GLOBAL', `Storage limit cannot exceed the global quota of ${globalQuotaBytes} bytes.`);
    }
    const before = await this.prisma.userLimit.findUnique({ where: { userId } });
    const data = {
      maxFileSizeBytes: input.maxFileSizeBytes === null ? null : BigInt(input.maxFileSizeBytes),
      maxStorageBytes: input.maxStorageBytes === null ? null : BigInt(input.maxStorageBytes),
      maxFileCount: input.maxFileCount,
      uploadsAllowed: input.uploadsAllowed,
      allowedRetentions: [...new Set(input.allowedRetentions)],
    };
    await this.prisma.userLimit.upsert({ where: { userId }, create: { userId, ...data }, update: data });
    await this.audit.log({ admin, action: 'USER_LIMITS_CHANGED', targetType: 'USER', targetId: userId, before, after: data });
    return this.detail(userId);
  }

  private async abandonUploads(userId: string, reason: string): Promise<void> {
    const active = await this.prisma.uploadSession.findMany({
      where: { userId, status: 'UPLOADING' },
      select: { id: true },
    });
    for (const s of active) await this.cleanup.abandon(s.id, 'CANCELLED', reason);
  }

  private async load(userId: string) {
    if (!UUID_PATTERN.test(userId)) throw Errors.notFound();
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw Errors.notFound();
    return user;
  }

  private assertMutable(admin: AuthUser, user: { id: string; role: string }, verb: string): void {
    if (user.id === admin.id) throw new ApiError(409, 'CANNOT_MODIFY_SELF', `You cannot ${verb} your own account.`);
    if (user.role === 'ADMIN') {
      throw new ApiError(409, 'CANNOT_MODIFY_ADMIN', `Administrators cannot ${verb} other administrators.`);
    }
  }
}
