import { Controller, Get, HttpException, Res } from '@nestjs/common';
import type { Response } from 'express';
import { PrismaService } from '../prisma/prisma.service';
import { BlobStorageService } from '../storage/blob-storage.service';

@Controller('health')
export class HealthController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: BlobStorageService,
  ) {}

  /** Liveness: the process is up. */
  @Get()
  live(@Res({ passthrough: true }) res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    return { status: 'ok' };
  }

  /** Readiness: database reachable and storage writable. */
  @Get('ready')
  async ready(@Res({ passthrough: true }) res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    const checks = { database: false, storage: false };
    try {
      await this.prisma.$queryRawUnsafe('SELECT 1');
      checks.database = true;
    } catch {
      /* reported below */
    }
    checks.storage = await this.storage.isWritable();
    if (!checks.database || !checks.storage) {
      throw new HttpException({ status: 'unavailable', checks }, 503);
    }
    return { status: 'ready', checks };
  }
}
