import { Injectable, Logger } from '@nestjs/common';
import { createHmac } from 'node:crypto';
import { AppConfig } from '../config/app-config';
import { jsonSafe } from '../common/request';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';

export type SecurityEventType =
  | 'LOGIN_FAILED'
  | 'LOGIN_SUCCEEDED'
  | 'LOGIN_BANNED_ACCOUNT'
  | 'REGISTERED'
  | 'PASSWORD_CHANGED'
  | 'RATE_LIMITED'
  | 'RESOURCE_PROBE'
  | 'PRIVATE_ACCESS_DENIED'
  | 'SHARE_LINK_INVALID'
  | 'ACCESS_CODE_FAILED'
  | 'ACCESS_CODE_SUCCEEDED'
  | 'SHARE_LINK_REDEEMED'
  | 'CSRF_REJECTED'
  | 'ORIGIN_REJECTED'
  | 'UPLOAD_REJECTED'
  | 'UPLOAD_SECRET_INVALID'
  | 'INTEGRITY_FAILURE'
  | 'MALWARE_DETECTED'
  | 'ADMIN_ACCESS_DENIED';

export type Severity = 'INFO' | 'WARN' | 'HIGH';

export interface SecurityEventInput {
  severity?: Severity;
  ip?: string | null;
  userId?: string | null;
  /** Already-redacted subject: use fingerprint(), never raw credentials. */
  subject?: string | null;
  detail?: Record<string, unknown>;
}

/**
 * Security event log. Never receives plaintext passwords, cookies or full
 * sharing tokens; callers pass HMAC fingerprints instead.
 */
@Injectable()
export class SecurityEventsService {
  private readonly logger = new Logger('Security');
  private readonly pending = new Set<Promise<unknown>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
  ) {}

  /** Keyed, truncated fingerprint suitable for logs and rate-limit keys. */
  fingerprint(value: string): string {
    return createHmac('sha256', this.config.appSecret).update(value).digest('hex').slice(0, 24);
  }

  /** Fire-and-forget: logging failures never break the request. */
  record(type: SecurityEventType, input: SecurityEventInput = {}): void {
    const severity = input.severity ?? defaultSeverity(type);
    const line = `${type} ip=${input.ip ?? '-'} user=${input.userId ?? '-'} subject=${input.subject ?? '-'}`;
    if (severity === 'INFO') this.logger.log(line);
    else this.logger.warn(line);

    const write = this.prisma.securityEvent
      .create({
        data: {
          type,
          severity,
          ip: input.ip ?? null,
          userId: input.userId ?? null,
          subject: input.subject ?? null,
          detail: input.detail ? (jsonSafe(input.detail) as Prisma.InputJsonValue) : undefined,
        },
      })
      .catch((err: Error) => this.logger.error(`Failed to persist security event: ${err.message}`))
      .finally(() => this.pending.delete(write));
    this.pending.add(write);
  }

  /** Waits for in-flight event writes (graceful shutdown and tests). */
  async flush(): Promise<void> {
    await Promise.allSettled([...this.pending]);
  }
}

function defaultSeverity(type: SecurityEventType): Severity {
  switch (type) {
    case 'LOGIN_SUCCEEDED':
    case 'REGISTERED':
    case 'PASSWORD_CHANGED':
    case 'ACCESS_CODE_SUCCEEDED':
    case 'SHARE_LINK_REDEEMED':
      return 'INFO';
    case 'INTEGRITY_FAILURE':
    case 'MALWARE_DETECTED':
    case 'CSRF_REJECTED':
    case 'ORIGIN_REJECTED':
      return 'HIGH';
    default:
      return 'WARN';
  }
}
