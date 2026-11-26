import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { Pool } from 'pg';
import { SessionService } from '../auth/session.service';
import { UUID_PATTERN } from '../common/random';
import { AppConfig } from '../config/app-config';
import { FileLifecycleService } from '../files/file-lifecycle.service';
import { PrismaService } from '../prisma/prisma.service';
import { ScannerService } from '../scanning/scanner.service';
import { RateLimitService } from '../security/rate-limit.service';
import { BlobStorageService } from '../storage/blob-storage.service';
import { UploadCleanupService } from '../uploads/upload-cleanup.service';
import { FINALIZE_LEASE_MS, MAX_FINALIZE_ATTEMPTS, UploadFinalizerService } from '../uploads/upload-finalizer.service';

/** Session-level advisory lock: only one instance runs maintenance at a time. */
const WORKER_LOCK_KEY = '4604244316';
const TEMP_GRACE_MS = 60 * 60 * 1000;
const EVENT_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;

export type MaintenanceReport = Record<string, number | string>;

/**
 * Background maintenance loop (expiration, purging, upload recovery and
 * cleanup). Each step is isolated: a failing step is logged and the rest
 * still run. Because every step derives its work from the database, the loop
 * is restart-safe: anything missed while the process was down is picked up on
 * the next run.
 */
@Injectable()
export class MaintenanceService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('Maintenance');
  private timer: NodeJS.Timeout | null = null;
  private pool: Pool | null = null;
  private running: Promise<MaintenanceReport | null> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    private readonly lifecycle: FileLifecycleService,
    private readonly cleanup: UploadCleanupService,
    private readonly finalizer: UploadFinalizerService,
    private readonly storage: BlobStorageService,
    private readonly sessions: SessionService,
    private readonly rateLimit: RateLimitService,
    private readonly scanner: ScannerService,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.config.workerEnabled) {
      this.logger.log('Background worker disabled (WORKER_ENABLED=false)');
      return;
    }
    const first = setTimeout(() => void this.runLocked(), 5000);
    first.unref();
    this.timer = setInterval(() => void this.runLocked(), this.config.workerIntervalMs);
    this.timer.unref();
    this.logger.log(`Background worker every ${this.config.workerIntervalMs / 1000}s`);
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.running?.catch(() => undefined);
    await this.pool?.end().catch(() => undefined);
  }

  /** Runs one pass if no other instance currently holds the worker lock. */
  runLocked(): Promise<MaintenanceReport | null> {
    if (this.running) return this.running;
    this.running = this.withLock(() => this.runOnce())
      .catch((err: Error) => {
        this.logger.error(`Maintenance pass failed: ${err.message}`);
        return null;
      })
      .finally(() => (this.running = null));
    return this.running;
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T | null> {
    this.pool ??= new Pool({ connectionString: this.config.databaseUrl, max: 1 });
    const client = await this.pool.connect();
    try {
      const { rows } = await client.query<{ locked: boolean }>(
        `SELECT pg_try_advisory_lock(${WORKER_LOCK_KEY}) AS locked`,
      );
      if (!rows[0]?.locked) return null;
      try {
        return await fn();
      } finally {
        await client.query(`SELECT pg_advisory_unlock(${WORKER_LOCK_KEY})`);
      }
    } finally {
      client.release();
    }
  }

  async runOnce(): Promise<MaintenanceReport> {
    const report: MaintenanceReport = {};
    const step = async (name: string, fn: () => Promise<number>) => {
      try {
        report[name] = await fn();
      } catch (err) {
        report[name] = `error: ${(err as Error).message}`;
        this.logger.warn(`Step ${name} failed: ${(err as Error).message}`);
      }
    };

    await step('expiredFiles', () => this.lifecycle.expireDue());
    await step('purgedFiles', async () => (await this.lifecycle.purgeDue()).purged);
    await step('purgedRetiredBlobs', () => this.lifecycle.purgeRetiredBlobs());
    await step('expiredUploads', () => this.expireStaleUploads());
    await step('recoveredFinalizations', () => this.recoverFinalizations());
    await step('removedTempDirs', () => this.cleanupTemp());
    await step('removedSessions', () => this.sessions.cleanupExpired());
    await step('removedRateLimitBuckets', () => this.rateLimit.cleanup());
    await step('scannedFiles', () => this.scanner.processPending());
    await step('prunedEvents', () => this.pruneEvents());

    const interesting = Object.entries(report).filter(([, v]) => v !== 0);
    if (interesting.length) this.logger.log(`Pass: ${interesting.map(([k, v]) => `${k}=${v}`).join(' ')}`);
    return report;
  }

  /** Abandons uploads without activity for UPLOAD_SESSION_TTL_MINUTES. */
  private async expireStaleUploads(): Promise<number> {
    const stale = await this.prisma.uploadSession.findMany({
      where: { status: 'UPLOADING', expiresAt: { lt: new Date() } },
      select: { id: true },
      take: 200,
    });
    let count = 0;
    for (const s of stale) {
      if (await this.cleanup.abandon(s.id, 'EXPIRED', 'Upload session expired due to inactivity')) count++;
    }
    return count;
  }

  /** Restarts finalizations whose lease expired (crash/restart mid-finalize). */
  private async recoverFinalizations(): Promise<number> {
    const cutoff = new Date(Date.now() - FINALIZE_LEASE_MS);
    const stuck = await this.prisma.uploadSession.findMany({
      where: { status: 'FINALIZING', OR: [{ finalizeStartedAt: null }, { finalizeStartedAt: { lt: cutoff } }] },
      select: { id: true, finalizeStartedAt: true, finalizeAttempts: true },
      take: 20,
    });
    let count = 0;
    for (const s of stuck) {
      if (this.finalizer.isRunning(s.id)) continue;
      if (s.finalizeAttempts >= MAX_FINALIZE_ATTEMPTS) {
        await this.cleanup.abandon(s.id, 'FAILED', 'Finalisation failed repeatedly');
        continue;
      }
      const claimed = await this.prisma.uploadSession.updateMany({
        where: { id: s.id, status: 'FINALIZING', finalizeStartedAt: s.finalizeStartedAt },
        data: { finalizeStartedAt: new Date(), finalizeAttempts: { increment: 1 } },
      });
      if (claimed.count === 1) {
        this.finalizer.start(s.id);
        count++;
      }
    }
    return count;
  }

  /** Removes temp directories that no active upload owns (temp data only). */
  private async cleanupTemp(): Promise<number> {
    const active = new Set(
      (
        await this.prisma.uploadSession.findMany({
          where: { status: { in: ['UPLOADING', 'FINALIZING'] } },
          select: { id: true },
        })
      ).map((s) => s.id),
    );
    let removed = 0;
    for (const dir of await this.storage.listSessionDirs()) {
      if (!UUID_PATTERN.test(dir.name) || active.has(dir.name)) continue;
      if (Date.now() - dir.mtimeMs < TEMP_GRACE_MS) continue;
      await this.storage.removeSessionDir(dir.name);
      removed++;
    }
    return removed;
  }

  private async pruneEvents(): Promise<number> {
    const cutoff = new Date(Date.now() - EVENT_RETENTION_MS);
    const a = await this.prisma.securityEvent.deleteMany({ where: { createdAt: { lt: cutoff } } });
    const b = await this.prisma.downloadEvent.deleteMany({ where: { createdAt: { lt: cutoff } } });
    return a.count + b.count;
  }
}
