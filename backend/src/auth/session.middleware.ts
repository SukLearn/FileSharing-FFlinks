import { Injectable, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Response } from 'express';
import type { AppRequest } from '../common/request';
import { AppConfig } from '../config/app-config';
import { SessionService, sessionCookieName } from './session.service';

/**
 * Attaches the authenticated user (if any) to the request. Authentication is
 * optional at this stage; guards enforce it per route.
 */
@Injectable()
export class SessionMiddleware implements NestMiddleware {
  constructor(
    private readonly sessions: SessionService,
    private readonly config: AppConfig,
  ) {}

  async use(req: AppRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const token = req.cookies?.[sessionCookieName(this.config)];
      if (typeof token === 'string' && token) {
        const resolved = await this.sessions.resolve(token);
        if (resolved) {
          req.user = resolved.user;
          req.sessionId = resolved.sessionId;
        } else {
          this.sessions.clearCookie(res);
        }
      }
      next();
    } catch (err) {
      next(err);
    }
  }
}
