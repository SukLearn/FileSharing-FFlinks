import { Injectable, Logger } from '@nestjs/common';
import type { AuthUser } from '../common/request';
import { jsonSafe } from '../common/request';
import { AuditResult, Prisma } from '../generated/prisma/client';
import { PrismaService, Tx } from '../prisma/prisma.service';

export type AuditAction =
  | 'USER_BANNED'
  | 'USER_UNBANNED'
  | 'USER_DELETED'
  | 'USER_LIMITS_CHANGED'
  | 'FILE_DELETED'
  | 'FILE_SETTINGS_CHANGED'
  | 'FILE_REPLACED'
  | 'FILE_REPLACEMENT_STARTED'
  | 'FILE_SHARING_REVOKED'
  | 'SHARE_REVOKED'
  | 'GRANT_REVOKED'
  | 'SHARE_CREATED'
  | 'SETTINGS_CHANGED'
  | 'STORAGE_RECONCILE_ACTION'
  | 'MAINTENANCE_RUN';

export interface AuditEntry {
  admin: Pick<AuthUser, 'id' | 'username'>;
  action: AuditAction;
  targetType: 'USER' | 'FILE' | 'SHARE' | 'GRANT' | 'SETTINGS' | 'STORAGE' | 'SYSTEM';
  targetId?: string | null;
  before?: unknown;
  after?: unknown;
  result?: AuditResult;
  detail?: string;
}

/**
 * Append-only administrative audit log. The table itself rejects UPDATE,
 * DELETE and TRUNCATE through a database trigger.
 */
@Injectable()
export class AuditService {
  private readonly logger = new Logger('Audit');

  constructor(private readonly prisma: PrismaService) {}

  async log(entry: AuditEntry, tx?: Tx): Promise<void> {
    const db = tx ?? this.prisma;
    const result = entry.result ?? AuditResult.SUCCESS;
    this.logger.log(
      `${entry.action} by ${entry.admin.username} on ${entry.targetType}:${entry.targetId ?? '-'} -> ${result}`,
    );
    await db.adminAuditLog.create({
      data: {
        adminId: entry.admin.id,
        adminUsername: entry.admin.username,
        action: entry.action,
        targetType: entry.targetType,
        targetId: entry.targetId ?? null,
        before: entry.before === undefined ? undefined : (jsonSafe(entry.before) as Prisma.InputJsonValue),
        after: entry.after === undefined ? undefined : (jsonSafe(entry.after) as Prisma.InputJsonValue),
        result,
        detail: entry.detail?.slice(0, 500),
      },
    });
  }
}
