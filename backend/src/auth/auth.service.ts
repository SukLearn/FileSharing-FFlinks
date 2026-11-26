import { Injectable } from '@nestjs/common';
import { ApiError, Errors } from '../common/api-error';
import type { AuthUser } from '../common/request';
import { AppConfig } from '../config/app-config';
import { PasswordHasher } from '../crypto/password-hasher.service';
import { isUniqueViolation, PrismaService } from '../prisma/prisma.service';
import { RateLimitService, RlKeys } from '../security/rate-limit.service';
import { SecurityEventsService } from '../security/security-events.service';
import { SettingsService } from '../settings/settings.service';
import { ChangePasswordInput, LoginInput, RegisterInput, RESERVED_USERNAMES } from './auth.schemas';
import { SessionService } from './session.service';

export interface AuthResult {
  user: AuthUser;
  token: string;
}

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly hasher: PasswordHasher,
    private readonly sessions: SessionService,
    private readonly rateLimit: RateLimitService,
    private readonly events: SecurityEventsService,
    private readonly settings: SettingsService,
    private readonly config: AppConfig,
  ) {}

  async register(input: RegisterInput, ip: string, userAgent?: string): Promise<AuthResult> {
    const settings = await this.settings.get();
    if (!settings.registrationEnabled) {
      throw new ApiError(403, 'REGISTRATION_DISABLED', 'Registration is currently disabled.');
    }

    const ipKey = RlKeys.registerIp(ip);
    await this.guardRate([ipKey], ip);
    // Every registration attempt counts, successful or not.
    await this.rateLimit.record([{ key: ipKey, rule: this.config.rateLimits.registerIp }]);

    if (RESERVED_USERNAMES.has(input.username)) {
      throw new ApiError(409, 'USERNAME_UNAVAILABLE', 'This username is not available.');
    }
    if (input.password.toLowerCase().includes(input.username)) {
      throw Errors.validation('Password must not contain the username.');
    }

    const existing = await this.prisma.user.findFirst({
      where: { OR: [{ username: input.username }, { email: input.email }] },
      select: { id: true },
    });
    if (existing) {
      throw new ApiError(409, 'ACCOUNT_EXISTS', 'That username or email address is already registered.');
    }

    const passwordHash = await this.hasher.hashPassword(input.password);
    let user;
    try {
      user = await this.prisma.user.create({
        data: { username: input.username, email: input.email, passwordHash, lastLoginAt: new Date() },
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ApiError(409, 'ACCOUNT_EXISTS', 'That username or email address is already registered.');
      }
      throw err;
    }

    this.events.record('REGISTERED', { ip, userId: user.id });
    const { token } = await this.sessions.create(user.id, ip, userAgent);
    return { user: { id: user.id, username: user.username, email: user.email, role: user.role }, token };
  }

  async login(input: LoginInput, ip: string, userAgent?: string): Promise<AuthResult> {
    const accountFp = this.events.fingerprint(`login:${input.identifier}`);
    const ipKey = RlKeys.loginIp(ip);
    const accountKey = RlKeys.loginAccount(accountFp);
    await this.guardRate([ipKey, accountKey], ip, accountFp);

    const user = await this.prisma.user.findFirst({
      where: { OR: [{ username: input.identifier }, { email: input.identifier }] },
    });
    const valid = user ? await this.hasher.verifyPassword(user.passwordHash, input.password) : await this.hasher.burnTime();

    if (!user || !valid) {
      await this.rateLimit.record([
        { key: ipKey, rule: this.config.rateLimits.loginIp },
        { key: accountKey, rule: this.config.rateLimits.loginAccount },
      ]);
      this.events.record('LOGIN_FAILED', { ip, userId: user?.id ?? null, subject: accountFp });
      throw new ApiError(401, 'INVALID_CREDENTIALS', 'Invalid username/email or password.');
    }

    if (user.status === 'BANNED') {
      this.events.record('LOGIN_BANNED_ACCOUNT', { ip, userId: user.id });
      throw new ApiError(403, 'ACCOUNT_BANNED', 'This account has been suspended.');
    }

    await this.rateLimit.reset([accountKey]);
    await this.prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
    const { token } = await this.sessions.create(user.id, ip, userAgent);
    this.events.record('LOGIN_SUCCEEDED', { ip, userId: user.id });
    return { user: { id: user.id, username: user.username, email: user.email, role: user.role }, token };
  }

  async changePassword(user: AuthUser, sessionId: string, input: ChangePasswordInput, ip: string): Promise<void> {
    const accountKey = RlKeys.loginAccount(this.events.fingerprint(`password:${user.id}`));
    await this.guardRate([accountKey], ip);

    const record = await this.prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    if (!(await this.hasher.verifyPassword(record.passwordHash, input.currentPassword))) {
      await this.rateLimit.record([{ key: accountKey, rule: this.config.rateLimits.loginAccount }]);
      this.events.record('LOGIN_FAILED', { ip, userId: user.id, detail: { context: 'password-change' } });
      throw new ApiError(401, 'INVALID_CREDENTIALS', 'Current password is incorrect.');
    }
    if (input.newPassword.toLowerCase().includes(user.username)) {
      throw Errors.validation('Password must not contain the username.');
    }

    await this.prisma.user.update({
      where: { id: user.id },
      data: { passwordHash: await this.hasher.hashPassword(input.newPassword), passwordChangedAt: new Date() },
    });
    await this.sessions.destroyAllForUser(user.id, sessionId);
    await this.rateLimit.reset([accountKey]);
    this.events.record('PASSWORD_CHANGED', { ip, userId: user.id });
  }

  private async guardRate(keys: string[], ip: string, subject?: string): Promise<void> {
    const retry = await this.rateLimit.blockedFor(keys);
    if (retry > 0) {
      this.events.record('RATE_LIMITED', { ip, subject: subject ?? null, detail: { scope: keys[0].split(':')[0] } });
      throw Errors.rateLimited(retry);
    }
  }
}
