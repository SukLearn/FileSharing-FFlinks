import { Injectable } from '@nestjs/common';
import { Errors } from '../common/api-error';
import { AppConfig, RateLimitRule } from '../config/app-config';
import { PrismaService } from '../prisma/prisma.service';

export interface LimitKey {
  key: string;
  rule: RateLimitRule;
}

export interface RecordResult {
  blocked: boolean;
  retryAfterSeconds: number;
}

/**
 * Persistent, multi-dimensional rate limiter stored in PostgreSQL.
 *
 * - State lives in the shared database, so limits hold across restarts and
 *   across several backend instances.
 * - Each failure increments a counter per dimension (IP, account, target
 *   resource ...). Exceeding `max` within `windowSeconds` triggers a temporary
 *   block whose duration doubles with every repeated block ("strike"):
 *   base * 2^strikes, capped at RL_BLOCK_MAX_SECONDS. Strikes decay after
 *   RL_STRIKE_DECAY_SECONDS without activity.
 * - Blocks are always temporary; nothing is ever locked permanently.
 */
@Injectable()
export class RateLimitService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
  ) {}

  /** Throws 429 if any of the keys is currently blocked. */
  async assertNotBlocked(keys: string[]): Promise<void> {
    const retry = await this.blockedFor(keys);
    if (retry > 0) throw Errors.rateLimited(retry);
  }

  /** Seconds until all given keys are unblocked (0 = not blocked). */
  async blockedFor(keys: string[]): Promise<number> {
    if (keys.length === 0) return 0;
    const now = new Date();
    const rows = await this.prisma.rateLimitBucket.findMany({
      where: { key: { in: keys }, blockedUntil: { gt: now } },
      select: { blockedUntil: true },
    });
    let max = 0;
    for (const row of rows) {
      const remaining = Math.ceil((row.blockedUntil!.getTime() - now.getTime()) / 1000);
      max = Math.max(max, remaining);
    }
    return max;
  }

  /**
   * Records one attempt/failure against every key atomically.
   * Returns whether this call caused (or hit) a block.
   */
  async record(keys: LimitKey[]): Promise<RecordResult> {
    if (keys.length === 0) return { blocked: false, retryAfterSeconds: 0 };
    const { blockBaseSeconds, blockMaxSeconds, strikeDecaySeconds } = this.config.rateLimits;
    // Sorted, de-duplicated keys keep lock ordering consistent (no deadlocks).
    const unique = [...new Map(keys.map((k) => [k.key, k])).values()].sort((a, b) =>
      a.key.localeCompare(b.key),
    );

    return this.prisma.$transaction(async (tx) => {
      const now = new Date();
      let retryAfterSeconds = 0;
      for (const { key, rule } of unique) {
        await tx.$executeRaw`
          INSERT INTO "RateLimitBucket" ("key", "hits", "windowStart", "strikes", "updatedAt")
          VALUES (${key}, 0, ${now}, 0, ${now})
          ON CONFLICT ("key") DO NOTHING`;
        const [row] = await tx.$queryRaw<
          { hits: number; windowStart: Date; blockedUntil: Date | null; strikes: number; updatedAt: Date }[]
        >`SELECT "hits", "windowStart", "blockedUntil", "strikes", "updatedAt"
          FROM "RateLimitBucket" WHERE "key" = ${key} FOR UPDATE`;

        let { hits, windowStart, strikes } = row;
        let blockedUntil = row.blockedUntil;

        if (now.getTime() - row.updatedAt.getTime() > strikeDecaySeconds * 1000) strikes = 0;
        if (now.getTime() - windowStart.getTime() >= rule.windowSeconds * 1000) {
          hits = 0;
          windowStart = now;
        }
        hits += 1;

        if (blockedUntil && blockedUntil > now) {
          retryAfterSeconds = Math.max(retryAfterSeconds, secondsUntil(blockedUntil, now));
        } else if (hits >= rule.max) {
          const duration = Math.min(blockBaseSeconds * 2 ** strikes, blockMaxSeconds);
          blockedUntil = new Date(now.getTime() + duration * 1000);
          strikes += 1;
          hits = 0;
          windowStart = now;
          retryAfterSeconds = Math.max(retryAfterSeconds, duration);
        }

        await tx.rateLimitBucket.update({
          where: { key },
          data: { hits, windowStart, strikes, blockedUntil, updatedAt: now },
        });
      }
      return { blocked: retryAfterSeconds > 0, retryAfterSeconds };
    });
  }

  /** Clears counters (e.g. after a successful login for that account). */
  async reset(keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    await this.prisma.rateLimitBucket.deleteMany({ where: { key: { in: keys } } });
  }

  /** Removes idle, unblocked buckets. */
  async cleanup(): Promise<number> {
    const now = new Date();
    const cutoff = new Date(now.getTime() - this.config.rateLimits.strikeDecaySeconds * 1000);
    const { count } = await this.prisma.rateLimitBucket.deleteMany({
      where: {
        updatedAt: { lt: cutoff },
        OR: [{ blockedUntil: null }, { blockedUntil: { lt: now } }],
      },
    });
    return count;
  }
}

function secondsUntil(date: Date, now: Date): number {
  return Math.max(1, Math.ceil((date.getTime() - now.getTime()) / 1000));
}

/** Rate-limit key builders. Values are IPs, ids or HMAC fingerprints only. */
export const RlKeys = {
  probeIp: (ip: string) => `probe:ip:${ip}`,
  probeAccount: (userId: string) => `probe:acct:${userId}`,
  loginIp: (ip: string) => `login:ip:${ip}`,
  loginAccount: (fingerprint: string) => `login:acct:${fingerprint}`,
  registerIp: (ip: string) => `register:ip:${ip}`,
  codeIp: (ip: string) => `code:ip:${ip}`,
  codeAccount: (userId: string) => `code:acct:${userId}`,
  codeResource: (fingerprint: string) => `code:res:${fingerprint}`,
  guestCodeGlobal: () => 'code:global',
  uploadInitIp: (ip: string) => `upload:ip:${ip}`,
};
