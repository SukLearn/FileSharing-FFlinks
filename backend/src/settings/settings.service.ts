import { Injectable, OnModuleInit } from '@nestjs/common';
import { Errors } from '../common/api-error';
import { AppConfig } from '../config/app-config';
import type { ApplicationSettings } from '../generated/prisma/client';
import { PrismaService, Tx } from '../prisma/prisma.service';

export interface SettingsPatch {
  registrationEnabled?: boolean;
  anonymousUploadsEnabled?: boolean;
  publicListingEnabled?: boolean;
  anonymousMaxFileSizeBytes?: number;
  anonymousTotalStorageBytes?: number;
  defaultUserMaxFileSizeBytes?: number | null;
  defaultUserMaxStorageBytes?: number | null;
  defaultUserMaxFileCount?: number | null;
}

/** Administrator-managed application settings (singleton row). */
@Injectable()
export class SettingsService implements OnModuleInit {
  private cache: { value: ApplicationSettings; at: number } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.prisma.applicationSettings.upsert({
      where: { id: 1 },
      create: {
        id: 1,
        anonymousMaxFileSizeBytes: BigInt(this.config.defaultAnonMaxFileSizeBytes),
        anonymousTotalStorageBytes: BigInt(this.config.defaultAnonTotalStorageBytes),
      },
      update: {},
    });
  }

  async get(): Promise<ApplicationSettings> {
    if (this.cache && Date.now() - this.cache.at < 3000) return this.cache.value;
    const value = await this.prisma.applicationSettings.findUniqueOrThrow({ where: { id: 1 } });
    this.cache = { value, at: Date.now() };
    return value;
  }

  invalidate(): void {
    this.cache = null;
  }

  /** Validates against hard global limits; administrators cannot exceed them. */
  validatePatch(patch: SettingsPatch): void {
    const { maxFileSizeBytes, globalQuotaBytes } = this.config;
    const check = (value: number | null | undefined, max: number, name: string) => {
      if (value !== undefined && value !== null && (value < 0 || value > max)) {
        throw Errors.validation(`${name} must be between 0 and ${max} bytes.`);
      }
    };
    check(patch.anonymousMaxFileSizeBytes, maxFileSizeBytes, 'anonymousMaxFileSizeBytes');
    check(patch.anonymousTotalStorageBytes, globalQuotaBytes, 'anonymousTotalStorageBytes');
    check(patch.defaultUserMaxFileSizeBytes, maxFileSizeBytes, 'defaultUserMaxFileSizeBytes');
    check(patch.defaultUserMaxStorageBytes, globalQuotaBytes, 'defaultUserMaxStorageBytes');
  }

  async update(patch: SettingsPatch, adminId: string, tx?: Tx): Promise<ApplicationSettings> {
    this.validatePatch(patch);
    const big = (v: number | null | undefined) => (v === undefined ? undefined : v === null ? null : BigInt(v));
    const db = tx ?? this.prisma;
    const value = await db.applicationSettings.update({
      where: { id: 1 },
      data: {
        registrationEnabled: patch.registrationEnabled,
        anonymousUploadsEnabled: patch.anonymousUploadsEnabled,
        publicListingEnabled: patch.publicListingEnabled,
        anonymousMaxFileSizeBytes: big(patch.anonymousMaxFileSizeBytes) ?? undefined,
        anonymousTotalStorageBytes: big(patch.anonymousTotalStorageBytes) ?? undefined,
        defaultUserMaxFileSizeBytes: big(patch.defaultUserMaxFileSizeBytes),
        defaultUserMaxStorageBytes: big(patch.defaultUserMaxStorageBytes),
        defaultUserMaxFileCount: patch.defaultUserMaxFileCount,
        updatedById: adminId,
      },
    });
    this.invalidate();
    return value;
  }
}
