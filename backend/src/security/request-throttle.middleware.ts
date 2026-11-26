import { Injectable, NestMiddleware, OnModuleDestroy } from '@nestjs/common';
import type { NextFunction, Response } from 'express';
import { Errors } from '../common/api-error';
import { AppRequest, resolveClientIp } from '../common/request';
import { AppConfig } from '../config/app-config';

/**
 * Coarse per-IP request limiter (fixed one-minute window, in memory).
 *
 * This is only a first line of defence against request floods on a single
 * instance. Security-critical limits (logins, codes, tokens, probing) use the
 * persistent RateLimitService, which is shared across instances.
 * Also resolves the client IP once for the rest of the pipeline.
 */
@Injectable()
export class RequestThrottleMiddleware implements NestMiddleware, OnModuleDestroy {
  private readonly windows = new Map<string, { start: number; count: number }>();
  private readonly sweeper: NodeJS.Timeout;

  constructor(private readonly config: AppConfig) {
    this.sweeper = setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.sweeper);
  }

  use(req: AppRequest, _res: Response, next: NextFunction): void {
    req.clientIp = resolveClientIp(req);
    const now = Date.now();
    const entry = this.windows.get(req.clientIp);
    if (!entry || now - entry.start >= 60_000) {
      this.windows.set(req.clientIp, { start: now, count: 1 });
      return next();
    }
    entry.count += 1;
    if (entry.count > this.config.rateLimits.globalRequestsPerMinute) {
      return next(Errors.rateLimited(Math.ceil((entry.start + 60_000 - now) / 1000)));
    }
    next();
  }

  private sweep(): void {
    const now = Date.now();
    for (const [ip, entry] of this.windows) {
      if (now - entry.start >= 60_000) this.windows.delete(ip);
    }
  }
}
