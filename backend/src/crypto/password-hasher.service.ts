import { Injectable, OnModuleInit } from '@nestjs/common';
import * as argon2 from 'argon2';
import { createHmac } from 'node:crypto';
import { AppConfig } from '../config/app-config';

/** OWASP-recommended Argon2id baseline (19 MiB, 2 iterations, 1 lane). */
const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const;

/**
 * Argon2id hashing for account passwords and six-character access codes.
 *
 * Access codes have only ~29 bits of entropy, so they are additionally
 * peppered with APP_SECRET: a leaked database alone is not enough to brute
 * force them offline. Online guessing is handled by rate limiting.
 */
@Injectable()
export class PasswordHasher implements OnModuleInit {
  private dummyHash = '';

  constructor(private readonly config: AppConfig) {}

  async onModuleInit(): Promise<void> {
    // Used to equalise timing when an account or share does not exist.
    this.dummyHash = await argon2.hash('fflinks-timing-equaliser', ARGON2_OPTIONS);
  }

  hashPassword(password: string): Promise<string> {
    return argon2.hash(password, ARGON2_OPTIONS);
  }

  async verifyPassword(hash: string, password: string): Promise<boolean> {
    try {
      return await argon2.verify(hash, password);
    } catch {
      return false;
    }
  }

  hashAccessCode(code: string): Promise<string> {
    return argon2.hash(code, { ...ARGON2_OPTIONS, secret: this.config.appSecret });
  }

  async verifyAccessCode(hash: string, code: string): Promise<boolean> {
    try {
      return await argon2.verify(hash, code, { secret: this.config.appSecret });
    } catch {
      return false;
    }
  }

  /**
   * Deterministic, keyed lookup key for guest access codes, so a code alone
   * can locate its file. Keyed with APP_SECRET: a leaked database does not
   * allow testing codes offline.
   */
  codeLookup(code: string): string {
    return createHmac('sha256', this.config.appSecret).update(`fflinks:code-lookup:v1:${code}`).digest('hex');
  }

  /** Performs a verification with a fixed cost and always returns false. */
  async burnTime(): Promise<false> {
    if (this.dummyHash) {
      await argon2.verify(this.dummyHash, 'not-the-password').catch(() => false);
    }
    return false;
  }
}
