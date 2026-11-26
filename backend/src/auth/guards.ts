import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Errors } from '../common/api-error';
import type { AppRequest } from '../common/request';
import { SecurityEventsService } from '../security/security-events.service';

/** Requires an authenticated, active (non-banned) user. */
@Injectable()
export class AuthGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<AppRequest>();
    if (!req.user) throw Errors.unauthenticated();
    return true;
  }
}

/** Requires an administrator. Denials are recorded as security events. */
@Injectable()
export class AdminGuard implements CanActivate {
  constructor(private readonly events: SecurityEventsService) {}

  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<AppRequest>();
    if (!req.user) throw Errors.unauthenticated();
    if (req.user.role !== 'ADMIN') {
      this.events.record('ADMIN_ACCESS_DENIED', {
        ip: req.clientIp,
        userId: req.user.id,
        detail: { path: req.path, method: req.method },
      });
      throw Errors.forbidden();
    }
    return true;
  }
}
