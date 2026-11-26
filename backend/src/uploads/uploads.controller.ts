import { Body, Controller, Delete, Get, Headers, HttpCode, Param, Post, Put, Req } from '@nestjs/common';
import { Errors } from '../common/api-error';
import type { AppRequest, AuthUser } from '../common/request';
import { ClientIp, CurrentUser } from '../common/request';
import { ZodPipe } from '../common/zod.pipe';
import { AppConfig } from '../config/app-config';
import { QuotaService } from '../storage/quota.service';
import { SettingsService } from '../settings/settings.service';
import { ANONYMOUS_DEFAULT_RETENTION } from './upload-policy';
import { InitUploadInput, initUploadSchema } from './upload.schemas';
import { UploadsService } from './uploads.service';

@Controller()
export class UploadsController {
  constructor(
    private readonly uploads: UploadsService,
    private readonly quota: QuotaService,
    private readonly settings: SettingsService,
    private readonly config: AppConfig,
  ) {}

  /** Upload limits and options for the current (possibly anonymous) viewer. */
  @Get('config')
  async clientConfig(@CurrentUser() user: AuthUser | null) {
    const settings = await this.settings.get();
    const { limits, maxBytes } = await this.quota.effectiveMaxUpload(user);
    const storage = await this.quota.snapshot();
    let account = null;
    if (user) {
      const usage = await this.quota.userUsage(user.id);
      account = {
        usedBytes: usage.usedBytes,
        reservedBytes: usage.reservedBytes,
        fileCount: usage.fileCount,
        maxStorageBytes: limits.maxStorageBytes,
        maxFileCount: limits.maxFileCount,
      };
    }
    return {
      isAnonymous: user === null,
      uploadsAllowed: limits.uploadsAllowed,
      maxFileSizeBytes: limits.maxFileSizeBytes,
      effectiveMaxUploadBytes: maxBytes,
      chunkSizeBytes: this.config.chunkSize,
      retentionOptions: limits.allowedRetentions,
      defaultRetention: user
        ? limits.allowedRetentions.includes('FOREVER')
          ? 'FOREVER'
          : (limits.allowedRetentions[0] ?? null)
        : ANONYMOUS_DEFAULT_RETENTION,
      registrationEnabled: settings.registrationEnabled,
      anonymousUploadsEnabled: settings.anonymousUploadsEnabled,
      publicListingEnabled: settings.publicListingEnabled,
      storage,
      account,
    };
  }

  @Post('uploads')
  @HttpCode(201)
  init(
    @Body(new ZodPipe(initUploadSchema)) body: InitUploadInput,
    @CurrentUser() user: AuthUser | null,
    @ClientIp() ip: string,
  ) {
    return this.uploads.init(user, ip, body);
  }

  @Get('uploads/:id')
  status(
    @Param('id') id: string,
    @Headers('x-upload-secret') secret: string | undefined,
    @CurrentUser() user: AuthUser | null,
    @ClientIp() ip: string,
  ) {
    return this.uploads.status(id, secret, user, ip);
  }

  @Put('uploads/:id/chunks/:index')
  @HttpCode(200)
  chunk(
    @Param('id') id: string,
    @Param('index') index: string,
    @Headers('x-upload-secret') secret: string | undefined,
    @Headers('x-chunk-sha256') checksum: string | undefined,
    @CurrentUser() user: AuthUser | null,
    @Req() req: AppRequest,
  ) {
    if (!/^\d{1,6}$/.test(index)) throw Errors.validation('Invalid chunk index.');
    return this.uploads.receiveChunk(id, Number(index), req, user, secret, checksum);
  }

  @Post('uploads/:id/complete')
  @HttpCode(202)
  complete(
    @Param('id') id: string,
    @Headers('x-upload-secret') secret: string | undefined,
    @CurrentUser() user: AuthUser | null,
    @ClientIp() ip: string,
  ) {
    return this.uploads.complete(id, secret, user, ip);
  }

  @Delete('uploads/:id')
  @HttpCode(204)
  async cancel(
    @Param('id') id: string,
    @Headers('x-upload-secret') secret: string | undefined,
    @CurrentUser() user: AuthUser | null,
    @ClientIp() ip: string,
  ): Promise<void> {
    await this.uploads.cancel(id, secret, user, ip);
  }
}

