import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { AdminGuard } from '../auth/guards';
import type { AuthUser } from '../common/request';
import { ClientIp, CurrentUser, num } from '../common/request';
import { ZodPipe } from '../common/zod.pipe';
import { AppConfig } from '../config/app-config';
import type { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import { BlobStorageService } from '../storage/blob-storage.service';
import { QuotaService } from '../storage/quota.service';
import { ReconciliationService } from '../storage/reconciliation.service';
import { replacementInitSchema, retentionSchema } from '../uploads/upload.schemas';
import { MaintenanceService } from '../worker/maintenance.service';
import { AdminFilesService } from './admin-files.service';
import { AdminUsersService } from './admin-users.service';

const page = z.coerce.number().int().min(1).max(10_000).default(1);
const bytes = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

const usersQuery = z.object({
  status: z.enum(['all', 'active', 'banned']).default('all'),
  role: z.enum(['all', 'user', 'admin']).default('all'),
  sort: z.enum(['newest', 'oldest', 'name', 'usage']).default('newest'),
  page,
});

const filesQuery = z.object({
  visibility: z.enum(['all', 'public', 'private']).default('all'),
  ownership: z.enum(['all', 'user', 'anonymous', 'admin']).default('all'),
  status: z.enum(['live', 'all', 'expired', 'deleted', 'quarantined', 'pending']).default('live'),
  expiration: z.enum(['all', 'permanent', 'expiring', 'expired']).default('all'),
  uploaderId: z.string().max(64).optional(),
  sort: z.enum(['newest', 'oldest', 'largest', 'smallest', 'name', 'expiring']).default('newest'),
  page,
});

const limitsSchema = z.object({
  maxFileSizeBytes: bytes.nullable(),
  maxStorageBytes: bytes.nullable(),
  maxFileCount: z.number().int().min(0).max(1_000_000).nullable(),
  uploadsAllowed: z.boolean(),
  allowedRetentions: z.array(retentionSchema).max(4),
});

const deleteUserQuery = z.object({ files: z.enum(['retain', 'delete']) });

const settingsSchema = z
  .object({
    registrationEnabled: z.boolean(),
    anonymousUploadsEnabled: z.boolean(),
    publicListingEnabled: z.boolean(),
    anonymousMaxFileSizeBytes: bytes,
    anonymousTotalStorageBytes: bytes,
    defaultUserMaxFileSizeBytes: bytes.nullable(),
    defaultUserMaxStorageBytes: bytes.nullable(),
    defaultUserMaxFileCount: z.number().int().min(0).max(1_000_000).nullable(),
  })
  .partial();

const auditQuery = z.object({ action: z.string().max(64).optional(), page });
const eventsQuery = z.object({
  type: z.string().max(64).optional(),
  severity: z.enum(['all', 'INFO', 'WARN', 'HIGH']).default('all'),
  page,
});
const reconcileActionSchema = z.object({
  action: z.enum([
    'QUARANTINE_ORPHAN_BINARIES',
    'MARK_MISSING_UNAVAILABLE',
    'RELEASE_STALE_RESERVATIONS',
    'REMOVE_ORPHAN_TEMP',
    'DELETE_DANGLING_KEYS',
    'PURGE_ORPHANED_DIRECTORY',
  ]),
});

@Controller('admin')
@UseGuards(AdminGuard)
export class AdminController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    private readonly users: AdminUsersService,
    private readonly files: AdminFilesService,
    private readonly quota: QuotaService,
    private readonly storage: BlobStorageService,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    private readonly reconciliation: ReconciliationService,
    private readonly maintenance: MaintenanceService,
  ) {}

  @Get('overview')
  async overview() {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const [snapshot, anon, free, total, byStatus, byVisibility, users, banned, admins, activeUploads, events] =
      await Promise.all([
        this.quota.snapshot(),
        this.quota.anonymousUsage(),
        this.storage.freeBytes(),
        this.storage.totalBytes(),
        this.prisma.file.groupBy({ by: ['status'], where: { purgedAt: null }, _count: { _all: true } }),
        this.prisma.file.groupBy({
          by: ['visibility'],
          where: { purgedAt: null, status: { in: ['AVAILABLE', 'PENDING_SCAN', 'QUARANTINED'] } },
          _count: { _all: true },
        }),
        this.prisma.user.count(),
        this.prisma.user.count({ where: { status: 'BANNED' } }),
        this.prisma.user.count({ where: { role: 'ADMIN' } }),
        this.prisma.uploadSession.count({ where: { status: { in: ['UPLOADING', 'FINALIZING'] } } }),
        this.prisma.securityEvent.groupBy({
          by: ['type', 'severity'],
          where: { createdAt: { gte: since } },
          _count: { _all: true },
        }),
      ]);
    const statusCounts = Object.fromEntries(byStatus.map((s) => [s.status, s._count._all]));
    const visibilityCounts = Object.fromEntries(byVisibility.map((v) => [v.visibility, v._count._all]));
    return {
      storage: {
        ...snapshot,
        maxFileSizeBytes: this.config.maxFileSizeBytes,
        anonymousUsedBytes: anon.usedBytes,
        anonymousReservedBytes: anon.reservedBytes,
        disk: { freeBytes: free, totalBytes: total },
      },
      files: {
        total: (statusCounts.AVAILABLE ?? 0) + (statusCounts.PENDING_SCAN ?? 0) + (statusCounts.QUARANTINED ?? 0),
        public: visibilityCounts.PUBLIC ?? 0,
        private: visibilityCounts.PRIVATE ?? 0,
        byStatus: statusCounts,
      },
      users: { total: users, banned, admins },
      uploads: { active: activeUploads },
      security: {
        last24h: events
          .map((e) => ({ type: e.type, severity: e.severity, count: e._count._all }))
          .sort((a, b) => b.count - a.count),
      },
    };
  }

  // --- Users -------------------------------------------------------------------

  @Get('users')
  listUsers(@Query(new ZodPipe(usersQuery)) q: z.infer<typeof usersQuery>) {
    return this.users.list(q.status, q.role, q.sort, q.page);
  }

  @Get('users/:id')
  userDetail(@Param('id') id: string) {
    return this.users.detail(id);
  }

  @Post('users/:id/ban')
  @HttpCode(200)
  ban(@Param('id') id: string, @CurrentUser() admin: AuthUser) {
    return this.users.ban(admin, id);
  }

  @Post('users/:id/unban')
  @HttpCode(200)
  unban(@Param('id') id: string, @CurrentUser() admin: AuthUser) {
    return this.users.unban(admin, id);
  }

  @Delete('users/:id')
  @HttpCode(200)
  deleteUser(
    @Param('id') id: string,
    @Query(new ZodPipe(deleteUserQuery)) q: z.infer<typeof deleteUserQuery>,
    @CurrentUser() admin: AuthUser,
  ) {
    return this.users.delete(admin, id, q.files);
  }

  @Put('users/:id/limits')
  setLimits(
    @Param('id') id: string,
    @Body(new ZodPipe(limitsSchema)) body: z.infer<typeof limitsSchema>,
    @CurrentUser() admin: AuthUser,
  ) {
    return this.users.setLimits(admin, id, body);
  }

  // --- Files -------------------------------------------------------------------

  @Get('files')
  listFiles(@Query(new ZodPipe(filesQuery)) q: z.infer<typeof filesQuery>) {
    return this.files.list(q);
  }

  @Get('files/:publicId')
  fileDetail(@Param('publicId') publicId: string) {
    return this.files.detail(publicId);
  }

  @Delete('files/:publicId')
  @HttpCode(204)
  async deleteFile(@Param('publicId') publicId: string, @CurrentUser() admin: AuthUser) {
    await this.files.delete(admin, publicId);
  }

  @Post('files/:publicId/revoke-sharing')
  @HttpCode(200)
  revokeSharing(@Param('publicId') publicId: string, @CurrentUser() admin: AuthUser) {
    return this.files.revokeSharing(admin, publicId);
  }

  /** Starts a chunked upload that replaces the file's binary content. */
  @Post('files/:publicId/replacement')
  @HttpCode(201)
  startReplacement(
    @Param('publicId') publicId: string,
    @Body(new ZodPipe(replacementInitSchema)) body: z.infer<typeof replacementInitSchema>,
    @CurrentUser() admin: AuthUser,
    @ClientIp() ip: string,
  ) {
    return this.files.startReplacement(admin, ip, publicId, body);
  }

  // --- Logs --------------------------------------------------------------------

  @Get('audit')
  async auditLog(@Query(new ZodPipe(auditQuery)) q: z.infer<typeof auditQuery>) {
    const where: Prisma.AdminAuditLogWhereInput = q.action ? { action: q.action } : {};
    const [total, items] = await Promise.all([
      this.prisma.adminAuditLog.count({ where }),
      this.prisma.adminAuditLog.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (q.page - 1) * 50, take: 50 }),
    ]);
    return {
      items: items.map((i) => ({ ...i, createdAt: i.createdAt.toISOString() })),
      page: q.page,
      pageSize: 50,
      total,
    };
  }

  @Get('security-events')
  async securityEvents(@Query(new ZodPipe(eventsQuery)) q: z.infer<typeof eventsQuery>) {
    const where: Prisma.SecurityEventWhereInput = {
      ...(q.type ? { type: q.type } : {}),
      ...(q.severity !== 'all' ? { severity: q.severity } : {}),
    };
    const [total, items, types] = await Promise.all([
      this.prisma.securityEvent.count({ where }),
      this.prisma.securityEvent.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (q.page - 1) * 50, take: 50 }),
      this.prisma.securityEvent.groupBy({ by: ['type'], _count: { _all: true } }),
    ]);
    return {
      items: items.map((i) => ({ ...i, createdAt: i.createdAt.toISOString() })),
      types: types.map((t) => ({ type: t.type, count: t._count._all })).sort((a, b) => b.count - a.count),
      page: q.page,
      pageSize: 50,
      total,
    };
  }

  // --- Settings ----------------------------------------------------------------

  @Get('settings')
  async getSettings() {
    return this.presentSettings(await this.settings.get());
  }

  @Put('settings')
  async putSettings(@Body(new ZodPipe(settingsSchema)) body: z.infer<typeof settingsSchema>, @CurrentUser() admin: AuthUser) {
    const before = await this.settings.get();
    const after = await this.settings.update(body, admin.id);
    await this.audit.log({
      admin,
      action: 'SETTINGS_CHANGED',
      targetType: 'SETTINGS',
      before: this.presentSettings(before),
      after: this.presentSettings(after),
    });
    return this.presentSettings(after);
  }

  // --- Storage -----------------------------------------------------------------

  @Post('storage/reconcile')
  @HttpCode(200)
  reconcile() {
    return this.reconciliation.scan();
  }

  @Post('storage/reconcile/actions')
  @HttpCode(200)
  reconcileAction(
    @Body(new ZodPipe(reconcileActionSchema)) body: z.infer<typeof reconcileActionSchema>,
    @CurrentUser() admin: AuthUser,
  ) {
    return this.reconciliation.apply(admin, body.action);
  }

  @Post('maintenance/run')
  @HttpCode(200)
  async runMaintenance(@CurrentUser() admin: AuthUser) {
    const report = await this.maintenance.runLocked();
    await this.audit.log({ admin, action: 'MAINTENANCE_RUN', targetType: 'SYSTEM', after: report ?? { skipped: true } });
    return { report, skipped: report === null };
  }

  private presentSettings(s: Awaited<ReturnType<SettingsService['get']>>) {
    return {
      registrationEnabled: s.registrationEnabled,
      anonymousUploadsEnabled: s.anonymousUploadsEnabled,
      publicListingEnabled: s.publicListingEnabled,
      anonymousMaxFileSizeBytes: num(s.anonymousMaxFileSizeBytes),
      anonymousTotalStorageBytes: num(s.anonymousTotalStorageBytes),
      defaultUserMaxFileSizeBytes: num(s.defaultUserMaxFileSizeBytes),
      defaultUserMaxStorageBytes: num(s.defaultUserMaxStorageBytes),
      defaultUserMaxFileCount: s.defaultUserMaxFileCount,
      limits: { maxFileSizeBytes: this.config.maxFileSizeBytes, globalQuotaBytes: this.config.globalQuotaBytes },
      updatedAt: s.updatedAt.toISOString(),
    };
  }
}
