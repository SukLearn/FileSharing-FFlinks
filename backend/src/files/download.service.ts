import { Injectable, Logger } from '@nestjs/common';
import type { Response } from 'express';
import { pipeline } from 'node:stream/promises';
import { ApiError } from '../common/api-error';
import { attachmentDisposition } from '../common/content-disposition';
import type { AppRequest, AuthUser } from '../common/request';
import { IntegrityError } from '../crypto/stream-cipher';
import type { EncryptedBlob, File } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { SecurityEventsService } from '../security/security-events.service';
import { BlobReaderService, ByteRange } from '../storage/blob-reader.service';
import { downloadContentType } from '../uploads/signature-detector';
import { FilesService } from './files.service';

/**
 * Streams decrypted file contents to authorised clients.
 *
 * Response hardening: always `Content-Disposition: attachment`, `nosniff`,
 * a sandboxing CSP and an allow-listed Content-Type, so uploaded HTML/SVG or
 * scripts can never execute in the application's origin.
 */
@Injectable()
export class DownloadService {
  private readonly logger = new Logger(DownloadService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly reader: BlobReaderService,
    private readonly files: FilesService,
    private readonly events: SecurityEventsService,
  ) {}

  async stream(req: AppRequest, res: Response, file: File, viewer: AuthUser | null): Promise<void> {
    const blob = file.blobId ? await this.prisma.encryptedBlob.findUnique({ where: { id: file.blobId } }) : null;
    if (!blob) throw new ApiError(409, 'FILE_UNAVAILABLE', 'This file is currently unavailable.');

    const size = Number(blob.plaintextSize);
    const etag = `"${file.sha256.slice(0, 32)}"`;
    const range = this.parseRange(req, size, etag);
    if (range === 'unsatisfiable') {
      res.setHeader('Content-Range', `bytes */${size}`);
      throw new ApiError(416, 'RANGE_NOT_SATISFIABLE', 'Requested range is not satisfiable.');
    }

    let opened;
    try {
      opened = await this.reader.open(blob, range ?? undefined);
    } catch (err) {
      if (err instanceof IntegrityError) await this.quarantine(file, blob, err, req, viewer);
      throw err;
    }
    const { stream, length } = opened;

    res.status(range ? 206 : 200);
    res.setHeader('Content-Type', downloadContentType(file.mimeType));
    res.setHeader('Content-Length', String(length));
    res.setHeader('Content-Disposition', attachmentDisposition(file.originalFilename));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('X-Download-Options', 'noopen');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('ETag', etag);
    if (range) res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${size}`);

    if (req.method === 'HEAD') {
      stream.destroy();
      res.end();
      return;
    }

    let sent = 0;
    stream.on('data', (chunk: Buffer) => (sent += chunk.length));
    try {
      await pipeline(stream, res);
      const reachedEnd = !range || range.end === size - 1;
      await this.files
        .recordDownload(file.id, viewer, req.clientIp, sent, !!range, reachedEnd && sent === length)
        .catch((err: Error) => this.logger.warn(`Could not record download: ${err.message}`));
    } catch (err) {
      const integrity = err instanceof IntegrityError;
      if (integrity) {
        await this.quarantine(file, blob, err, req, viewer);
      } else {
        // Client aborted or network failure: log as incomplete download.
        await this.files.recordDownload(file.id, viewer, req.clientIp, sent, !!range, false).catch(() => undefined);
      }
      if (res.headersSent) {
        res.destroy();
        return;
      }
      for (const h of ['Content-Length', 'Content-Range', 'Content-Disposition', 'Content-Type', 'ETag', 'Accept-Ranges']) {
        res.removeHeader(h);
      }
      if (integrity) {
        throw new ApiError(500, 'INTEGRITY_FAILURE', 'The stored file failed integrity verification and was quarantined.');
      }
      throw err;
    }
  }

  private parseRange(req: AppRequest, size: number, etag: string): ByteRange | null | 'unsatisfiable' {
    const header = req.headers.range;
    if (!header || size === 0) return null;
    const ifRange = req.headers['if-range'];
    if (ifRange && ifRange !== etag) return null; // representation changed: send everything
    const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
    if (!match || (match[1] === '' && match[2] === '')) return null; // ignore unsupported/multi ranges
    let start: number;
    let end: number;
    if (match[1] === '') {
      const suffix = Number(match[2]);
      if (suffix === 0) return 'unsatisfiable';
      start = Math.max(0, size - suffix);
      end = size - 1;
    } else {
      start = Number(match[1]);
      end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || start > end) {
      return 'unsatisfiable';
    }
    return { start, end };
  }

  /** Stops serving a file whose ciphertext failed authentication. */
  private async quarantine(file: File, blob: EncryptedBlob, err: Error, req: AppRequest, viewer: AuthUser | null) {
    this.logger.error(`Integrity failure on file ${file.publicId}: ${err.message}`);
    this.events.record('INTEGRITY_FAILURE', {
      ip: req.clientIp,
      userId: viewer?.id,
      subject: file.publicId,
      detail: { message: err.message },
    });
    await this.prisma.file
      .updateMany({
        where: { id: file.id, blobId: blob.id, status: 'AVAILABLE' },
        data: { status: 'QUARANTINED', scanResult: 'INTEGRITY_FAILURE' },
      })
      .catch(() => undefined);
  }
}
