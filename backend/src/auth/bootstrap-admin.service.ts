import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { AppConfig } from '../config/app-config';
import { PasswordHasher } from '../crypto/password-hasher.service';
import { PrismaService } from '../prisma/prisma.service';
import { emailSchema, passwordSchema } from './auth.schemas';

/**
 * Creates the first administrator from BOOTSTRAP_ADMIN_* variables, but only
 * when no administrator exists yet. Existing accounts are never modified.
 */
@Injectable()
export class BootstrapAdminService implements OnApplicationBootstrap {
  private readonly logger = new Logger(BootstrapAdminService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly hasher: PasswordHasher,
    private readonly config: AppConfig,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const admins = await this.prisma.user.count({ where: { role: 'ADMIN' } });
    if (admins > 0) return;

    const boot = this.config.bootstrapAdmin;
    if (!boot) {
      this.logger.warn('No administrator exists. Set BOOTSTRAP_ADMIN_* or run "npm run admin:create".');
      return;
    }
    const username = boot.username.trim().toLowerCase();
    const email = emailSchema.safeParse(boot.email);
    const password = passwordSchema.safeParse(boot.password);
    if (!/^[a-z0-9][a-z0-9_.-]{2,31}$/.test(username) || !email.success || !password.success || boot.password.length < 12) {
      this.logger.error('BOOTSTRAP_ADMIN_* values are invalid (password needs 12+ characters); admin not created.');
      return;
    }
    const clash = await this.prisma.user.findFirst({
      where: { OR: [{ username }, { email: email.data }] },
      select: { id: true },
    });
    if (clash) {
      this.logger.error(`Bootstrap admin "${username}" collides with an existing account; not created.`);
      return;
    }
    await this.prisma.user.create({
      data: {
        username,
        email: email.data,
        passwordHash: await this.hasher.hashPassword(boot.password),
        role: 'ADMIN',
      },
    });
    this.logger.log(`Created bootstrap administrator "${username}". Change its password after first login.`);
  }
}
