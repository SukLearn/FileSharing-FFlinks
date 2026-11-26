import { Injectable } from '@nestjs/common';
import type { Response } from 'express';
import { newOpaqueToken, sha256Hex } from '../common/random';
import type { AuthUser } from '../common/request';
import { AppConfig } from '../config/app-config';
import { PrismaService } from '../prisma/prisma.service';

const TOUCH_INTERVAL_MS = 5 * 60 * 1000;

export function sessionCookieName(config: AppConfig): string {
  return config.cookieSecure ? '__Host-fflinks_session' : 'fflinks_session';
}

/**
 * Server-managed sessions. The browser holds a random 256-bit token in an
 * HttpOnly, SameSite=Strict cookie; the database stores only its SHA-256.
 * Sessions expire absolutely (SESSION_TTL_HOURS) and after inactivity
 * (SESSION_IDLE_HOURS), and are deleted on logout, password change and ban.
 */
@Injectable()
export class SessionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
  ) {}

  async create(userId: string, ip: string, userAgent: string | undefined): Promise<{ token: string; id: string }> {
    const token = newOpaqueToken();
    const session = await this.prisma.session.create({
      data: {
        tokenHash: sha256Hex(token),
        userId,
        expiresAt: new Date(Date.now() + this.config.sessionTtlMs),
        ip: ip.slice(0, 64),
        userAgent: userAgent?.slice(0, 256),
      },
    });
    return { token, id: session.id };
  }

  /** Resolves a cookie token to an active, non-banned user. */
  async resolve(token: string): Promise<{ user: AuthUser; sessionId: string } | null> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const session = await this.prisma.session.findUnique({
      where: { tokenHash: sha256Hex(token) },
      include: { user: { select: { id: true, username: true, email: true, role: true, status: true } } },
    });
    if (!session) return null;

    const now = Date.now();
    const expired =
      session.expiresAt.getTime() <= now || now - session.lastSeenAt.getTime() > this.config.sessionIdleMs;
    if (expired || session.user.status !== 'ACTIVE') {
      await this.prisma.session.delete({ where: { id: session.id } }).catch(() => undefined);
      return null;
    }
    if (now - session.lastSeenAt.getTime() > TOUCH_INTERVAL_MS) {
      await this.prisma.session
        .update({ where: { id: session.id }, data: { lastSeenAt: new Date(now) } })
        .catch(() => undefined);
    }
    const { id, username, email, role } = session.user;
    return { user: { id, username, email, role }, sessionId: session.id };
  }

  async destroy(sessionId: string): Promise<void> {
    await this.prisma.session.deleteMany({ where: { id: sessionId } });
  }

  async destroyAllForUser(userId: string, exceptSessionId?: string): Promise<number> {
    const { count } = await this.prisma.session.deleteMany({
      where: { userId, ...(exceptSessionId ? { id: { not: exceptSessionId } } : {}) },
    });
    return count;
  }

  async cleanupExpired(): Promise<number> {
    const now = Date.now();
    const { count } = await this.prisma.session.deleteMany({
      where: {
        OR: [{ expiresAt: { lt: new Date(now) } }, { lastSeenAt: { lt: new Date(now - this.config.sessionIdleMs) } }],
      },
    });
    return count;
  }

  setCookie(res: Response, token: string): void {
    res.cookie(sessionCookieName(this.config), token, {
      httpOnly: true,
      secure: this.config.cookieSecure,
      sameSite: 'strict',
      path: '/',
      maxAge: this.config.sessionTtlMs,
    });
  }

  clearCookie(res: Response): void {
    res.clearCookie(sessionCookieName(this.config), {
      httpOnly: true,
      secure: this.config.cookieSecure,
      sameSite: 'strict',
      path: '/',
    });
  }
}
