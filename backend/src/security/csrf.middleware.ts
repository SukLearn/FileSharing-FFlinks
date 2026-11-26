import { Injectable, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Response } from 'express';
import { ApiError } from '../common/api-error';
import { newOpaqueToken, safeEqual } from '../common/random';
import type { AppRequest } from '../common/request';
import { AppConfig } from '../config/app-config';
import { SecurityEventsService } from './security-events.service';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
export const CSRF_HEADER = 'x-csrf-token';

export function csrfCookieName(config: AppConfig): string {
  return config.cookieSecure ? '__Host-fflinks_csrf' : 'fflinks_csrf';
}

/** Ensures the browser holds a CSRF cookie and returns its value. */
export function ensureCsrfCookie(req: AppRequest, res: Response, config: AppConfig): string {
  const name = csrfCookieName(config);
  const existing = req.cookies?.[name];
  if (typeof existing === 'string' && /^[A-Za-z0-9_-]{43}$/.test(existing)) return existing;
  const token = newOpaqueToken();
  res.cookie(name, token, {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: 'strict',
    path: '/',
    maxAge: config.sessionTtlMs,
  });
  return token;
}

/**
 * CSRF defence for every state-changing request:
 *  1. Origin/Referer, when present, must be one of APP_ORIGIN.
 *  2. Double-submit token: the X-CSRF-Token header must equal the
 *     HttpOnly SameSite=Strict CSRF cookie. The SPA obtains the value from
 *     GET /api/auth/csrf (same-origin only, so other sites cannot read it).
 */
@Injectable()
export class CsrfMiddleware implements NestMiddleware {
  constructor(
    private readonly config: AppConfig,
    private readonly events: SecurityEventsService,
  ) {}

  use(req: AppRequest, _res: Response, next: NextFunction): void {
    if (SAFE_METHODS.has(req.method)) return next();

    const origin = req.headers.origin ?? originOf(req.headers.referer);
    if (origin && !this.config.appOrigins.includes(origin.replace(/\/+$/, ''))) {
      this.events.record('ORIGIN_REJECTED', { ip: req.clientIp, detail: { origin, path: req.path } });
      return next(new ApiError(403, 'ORIGIN_REJECTED', 'Request origin is not allowed.'));
    }

    const cookie = req.cookies?.[csrfCookieName(this.config)];
    const header = req.headers[CSRF_HEADER];
    if (
      typeof cookie !== 'string' ||
      typeof header !== 'string' ||
      cookie.length === 0 ||
      !safeEqual(cookie, header)
    ) {
      this.events.record('CSRF_REJECTED', { ip: req.clientIp, userId: req.user?.id, detail: { path: req.path } });
      return next(new ApiError(403, 'CSRF_FAILED', 'Missing or invalid CSRF token. Reload the page and retry.'));
    }
    next();
  }
}

function originOf(referer: string | undefined): string | undefined {
  if (!referer) return undefined;
  try {
    return new URL(referer).origin;
  } catch {
    return 'invalid';
  }
}
