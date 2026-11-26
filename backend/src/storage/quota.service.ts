import { Injectable } from '@nestjs/common';
import { ApiError } from '../common/api-error';
import type { AuthUser } from '../common/request';
import { AppConfig } from '../config/app-config';
import { RetentionPolicy } from '../generated/prisma/enums';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import { ALL_RETENTIONS, ANONYMOUS_RETENTIONS } from '../uploads/upload-policy';

/** Constant advisory-lock key serialising every quota-changing operation. */
const QUOTA_LOCK_SQL = 'SELECT 1 AS locked FROM pg_advisory_xact_lock(4604244315)';

type Db = Tx | PrismaService;

export interface EffectiveLimits {
  isAnonymous: boolean;
  uploadsAllowed: boolean;
  /** Policy per-file limit (global limit combined with user/anonymous limit). */
  maxFileSizeBytes: number;
  /** User storage cap, or the anonymous pool size; null = only the global quota applies. */
  maxStorageBytes: number | null;
  maxFileCount: number | null;
  allowedRetentions: RetentionPolicy[];
}

export interface UsageSnapshot {
  quotaBytes: number;
  usedBytes: number;
  reservedBytes: number;
  availableBytes: number;
}

export interface ReservationRequest {
  sessionId: string;
  bytes: number;
  /** Account whose quota is charged (owner). Null for anonymous uploads. */
  userId: string | null;
  isAnonymous: boolean;
  limits: EffectiveLimits;
  /** True when the operation adds a new file (file-count limit applies). */
  addsFile: boolean;
}

/**
 * Storage accounting.
 *
 * Usage is always computed from the source of truth (file rows whose binary
 * still exists + ACTIVE reservations) instead of a mutable counter, so it
 * cannot drift. Every check-then-reserve runs inside a transaction holding a
 * global advisory lock, which makes concurrent reservations linearizable:
 * the global quota can never be oversubscribed.
 */
@Injectable()
export class QuotaService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    private readonly settings: SettingsService,
  ) {}

  async lock(tx: Tx): Promise<void> {
    await tx.$queryRawUnsafe(QUOTA_LOCK_SQL);
  }

  async globalUsage(db: Db = this.prisma): Promise<{ usedBytes: number; reservedBytes: number }> {
    const files = await db.file.aggregate({ where: { purgedAt: null }, _sum: { sizeBytes: true } });
    const reservations = await db.storageReservation.aggregate({
      where: { status: 'ACTIVE' },
      _sum: { bytes: true },
    });
    return {
      usedBytes: Number(files._sum.sizeBytes ?? 0n),
      reservedBytes: Number(reservations._sum.bytes ?? 0n),
    };
  }

  async userUsage(
    userId: string,
    db: Db = this.prisma,
  ): Promise<{ usedBytes: number; reservedBytes: number; fileCount: number; pendingUploads: number }> {
    const files = await db.file.aggregate({
      where: { purgedAt: null, ownership: 'USER', uploaderId: userId },
      _sum: { sizeBytes: true },
    });
    const fileCount = await db.file.count({
      where: {
        purgedAt: null,
        ownership: 'USER',
        uploaderId: userId,
        status: { notIn: ['EXPIRED', 'DELETED'] },
      },
    });
    const reservations = await db.storageReservation.aggregate({
      where: { status: 'ACTIVE', userId },
      _sum: { bytes: true },
    });
    const pendingUploads = await db.uploadSession.count({
      where: { userId, kind: 'NEW_FILE', status: { in: ['UPLOADING', 'FINALIZING'] } },
    });
    return {
      usedBytes: Number(files._sum.sizeBytes ?? 0n),
      reservedBytes: Number(reservations._sum.bytes ?? 0n),
      fileCount,
      pendingUploads,
    };
  }

  async anonymousUsage(db: Db = this.prisma): Promise<{ usedBytes: number; reservedBytes: number }> {
    const files = await db.file.aggregate({
      where: { purgedAt: null, ownership: 'ANONYMOUS' },
      _sum: { sizeBytes: true },
    });
    const reservations = await db.storageReservation.aggregate({
      where: { status: 'ACTIVE', isAnonymous: true },
      _sum: { bytes: true },
    });
    return {
      usedBytes: Number(files._sum.sizeBytes ?? 0n),
      reservedBytes: Number(reservations._sum.bytes ?? 0n),
    };
  }

  async snapshot(db: Db = this.prisma): Promise<UsageSnapshot> {
    const { usedBytes, reservedBytes } = await this.globalUsage(db);
    const quotaBytes = this.config.globalQuotaBytes;
    return {
      quotaBytes,
      usedBytes,
      reservedBytes,
      availableBytes: Math.max(0, quotaBytes - usedBytes - reservedBytes),
    };
  }

  async limitsFor(user: AuthUser | null): Promise<EffectiveLimits> {
    return user ? this.limitsForUserId(user.id) : this.anonymousLimits();
  }

  async anonymousLimits(): Promise<EffectiveLimits> {
    const settings = await this.settings.get();
    return {
      isAnonymous: true,
      uploadsAllowed: settings.anonymousUploadsEnabled,
      maxFileSizeBytes: Math.min(this.config.maxFileSizeBytes, Number(settings.anonymousMaxFileSizeBytes)),
      maxStorageBytes: Math.min(this.config.globalQuotaBytes, Number(settings.anonymousTotalStorageBytes)),
      maxFileCount: null,
      allowedRetentions: [...ANONYMOUS_RETENTIONS],
    };
  }

  async limitsForUserId(userId: string, db: Db = this.prisma): Promise<EffectiveLimits> {
    const settings = await this.settings.get();
    const limits = await db.userLimit.findUnique({ where: { userId } });
    const perFile = limits?.maxFileSizeBytes ?? settings.defaultUserMaxFileSizeBytes;
    const storage = limits?.maxStorageBytes ?? settings.defaultUserMaxStorageBytes;
    return {
      isAnonymous: false,
      uploadsAllowed: limits?.uploadsAllowed ?? true,
      maxFileSizeBytes: Math.min(this.config.maxFileSizeBytes, perFile === null ? Infinity : Number(perFile)),
      maxStorageBytes: storage === null ? null : Math.min(this.config.globalQuotaBytes, Number(storage)),
      maxFileCount: limits?.maxFileCount ?? settings.defaultUserMaxFileCount ?? null,
      allowedRetentions: limits?.allowedRetentions?.length ? limits.allowedRetentions : [...ALL_RETENTIONS],
    };
  }

  /**
   * Largest upload this principal could start right now: the lowest of the
   * global per-file limit, remaining global capacity, the per-user (or
   * anonymous) per-file limit and remaining per-user (or pool) storage.
   */
  async effectiveMaxUpload(user: AuthUser | null): Promise<{ limits: EffectiveLimits; maxBytes: number }> {
    const limits = await this.limitsFor(user);
    const global = await this.snapshot();
    let max = Math.min(limits.maxFileSizeBytes, global.availableBytes);
    if (limits.maxStorageBytes !== null) {
      const own = user ? await this.userUsage(user.id) : await this.anonymousUsage();
      max = Math.min(max, Math.max(0, limits.maxStorageBytes - own.usedBytes - own.reservedBytes));
    }
    return { limits, maxBytes: limits.uploadsAllowed ? Math.max(0, max) : 0 };
  }

  /**
   * Takes the quota lock and checks every applicable limit. Must run inside
   * the caller's transaction, BEFORE the upload session row is inserted, and
   * be followed by createReservation() in the same transaction.
   */
  async checkAndLock(tx: Tx, req: Omit<ReservationRequest, 'sessionId'>): Promise<void> {
    await this.lock(tx);
    await this.assertCapacity(tx, req.bytes, req.userId, req.isAnonymous, req.limits, req.addsFile);
  }

  /** Creates the ACTIVE reservation (lock must already be held). */
  async createReservation(tx: Tx, req: ReservationRequest): Promise<void> {
    await tx.storageReservation.create({
      data: {
        sessionId: req.sessionId,
        userId: req.userId,
        isAnonymous: req.isAnonymous,
        bytes: BigInt(req.bytes),
        status: 'ACTIVE',
      },
    });
  }

  /**
   * Checks limits for `additionalBytes` on top of current usage. Callers must
   * already hold the quota lock. `excludeSessionId` removes a reservation that
   * is about to be converted (replacement commit).
   */
  async assertCapacity(
    tx: Tx,
    additionalBytes: number,
    userId: string | null,
    isAnonymous: boolean,
    limits: EffectiveLimits,
    addsFile: boolean,
    excludeReservationBytes = 0,
  ): Promise<void> {
    const global = await this.globalUsage(tx);
    const globalAfter = global.usedBytes + global.reservedBytes - excludeReservationBytes + additionalBytes;
    if (globalAfter > this.config.globalQuotaBytes) {
      throw new ApiError(507, 'QUOTA_GLOBAL_EXCEEDED', 'Not enough free space in the global storage quota.', {
        availableBytes: Math.max(0, this.config.globalQuotaBytes - global.usedBytes - global.reservedBytes),
      });
    }

    if (userId && !isAnonymous) {
      const usage = await this.userUsage(userId, tx);
      if (limits.maxStorageBytes !== null) {
        const after = usage.usedBytes + usage.reservedBytes - excludeReservationBytes + additionalBytes;
        if (after > limits.maxStorageBytes) {
          throw new ApiError(507, 'QUOTA_USER_EXCEEDED', 'This upload exceeds your storage allowance.', {
            availableBytes: Math.max(0, limits.maxStorageBytes - usage.usedBytes - usage.reservedBytes),
          });
        }
      }
      if (addsFile && limits.maxFileCount !== null && usage.fileCount + usage.pendingUploads >= limits.maxFileCount) {
        throw new ApiError(409, 'FILE_COUNT_EXCEEDED', 'You have reached your maximum number of files.');
      }
    }

    if (isAnonymous && limits.maxStorageBytes !== null) {
      const anon = await this.anonymousUsage(tx);
      const after = anon.usedBytes + anon.reservedBytes - excludeReservationBytes + additionalBytes;
      if (after > limits.maxStorageBytes) {
        throw new ApiError(507, 'QUOTA_ANONYMOUS_EXCEEDED', 'The anonymous upload pool is full. Sign in to upload.', {
          availableBytes: Math.max(0, limits.maxStorageBytes - anon.usedBytes - anon.reservedBytes),
        });
      }
    }
  }

  /** Converts the session's reservation into occupied storage. */
  async commit(tx: Tx, sessionId: string): Promise<void> {
    const { count } = await tx.storageReservation.updateMany({
      where: { sessionId, status: 'ACTIVE' },
      data: { status: 'COMMITTED' },
    });
    if (count !== 1) throw new Error(`No active reservation for upload session ${sessionId}`);
  }

  /** Releases the session's reservation (cancel, failure, expiry). Idempotent. */
  async release(tx: Tx | PrismaService, sessionId: string): Promise<void> {
    await tx.storageReservation.updateMany({
      where: { sessionId, status: 'ACTIVE' },
      data: { status: 'RELEASED', releasedAt: new Date() },
    });
  }
}
