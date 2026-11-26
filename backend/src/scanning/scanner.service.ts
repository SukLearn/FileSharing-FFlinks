import { Injectable, Logger } from '@nestjs/common';
import { once } from 'node:events';
import { connect } from 'node:net';
import type { Readable } from 'node:stream';
import { AppConfig } from '../config/app-config';
import type { EncryptedBlob, File } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { SecurityEventsService } from '../security/security-events.service';
import { BlobReaderService } from '../storage/blob-reader.service';

export interface ScanVerdict {
  clean: boolean;
  signature: string | null;
}

/**
 * Optional ClamAV integration (clamd INSTREAM over TCP).
 *
 * When CLAMAV_ENABLED=true, new and replaced files start as PENDING_SCAN and
 * are not downloadable by anyone until a scan succeeds. Infected files become
 * QUARANTINED. Scanner outages keep files pending (fail closed); the
 * maintenance worker retries them.
 */
@Injectable()
export class ScannerService {
  private readonly logger = new Logger(ScannerService.name);
  private running = false;
  private rerun = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    private readonly reader: BlobReaderService,
    private readonly events: SecurityEventsService,
  ) {}

  get enabled(): boolean {
    return this.config.clamav.enabled;
  }

  /** Schedules a scan pass soon (no-op when scanning is disabled). */
  kick(): void {
    if (!this.enabled) return;
    setImmediate(() => {
      this.processPending().catch((err: Error) => this.logger.error(`Scan pass failed: ${err.message}`));
    });
  }

  async processPending(limit = 10): Promise<number> {
    if (!this.enabled) return 0;
    if (this.running) {
      this.rerun = true;
      return 0;
    }
    this.running = true;
    let processed = 0;
    try {
      const files = await this.prisma.file.findMany({
        where: { status: 'PENDING_SCAN', purgedAt: null, blobId: { not: null } },
        include: { blob: true },
        orderBy: { uploadedAt: 'asc' },
        take: limit,
      });
      for (const file of files) {
        if (!file.blob) continue;
        try {
          await this.scanFile(file, file.blob);
          processed++;
        } catch (err) {
          this.logger.warn(`Scan of ${file.publicId} deferred: ${(err as Error).message}`);
          break; // scanner probably unavailable; retry next cycle
        }
      }
    } finally {
      this.running = false;
      if (this.rerun) {
        this.rerun = false;
        this.kick();
      }
    }
    return processed;
  }

  private async scanFile(file: File, blob: EncryptedBlob): Promise<void> {
    const { stream } = await this.reader.open(blob);
    const verdict = await this.scanStream(stream);
    const now = new Date();
    if (verdict.clean) {
      await this.prisma.file.updateMany({
        where: { id: file.id, status: 'PENDING_SCAN', blobId: blob.id },
        data: { status: 'AVAILABLE', scanResult: 'CLEAN', scannedAt: now },
      });
    } else {
      await this.prisma.file.updateMany({
        where: { id: file.id, status: 'PENDING_SCAN', blobId: blob.id },
        data: { status: 'QUARANTINED', scanResult: `INFECTED: ${verdict.signature}`.slice(0, 255), scannedAt: now },
      });
      this.events.record('MALWARE_DETECTED', {
        severity: 'HIGH',
        subject: file.publicId,
        detail: { signature: verdict.signature },
      });
    }
  }

  /** Streams content to clamd and parses its verdict. */
  async scanStream(source: Readable): Promise<ScanVerdict> {
    const { host, port, timeoutMs } = this.config.clamav;
    const reply = await new Promise<string>((resolve, reject) => {
      const socket = connect({ host, port });
      let response = '';
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        source.destroy();
        if (response) resolve(response.replace(/\0/g, '').trim());
        else reject(err ?? new Error('clamd closed the connection without a reply'));
      };
      socket.setTimeout(timeoutMs, () => socket.destroy(new Error('clamd timed out')));
      socket.on('data', (d: Buffer) => (response += d.toString('utf8')));
      socket.on('error', (err) => finish(err));
      socket.on('close', () => finish());
      socket.on('connect', () => {
        (async () => {
          socket.write('zINSTREAM\0');
          for await (const chunk of source) {
            const buf = chunk as Buffer;
            for (let off = 0; off < buf.length; off += 65_536) {
              const piece = buf.subarray(off, off + 65_536);
              const len = Buffer.alloc(4);
              len.writeUInt32BE(piece.length);
              if (!socket.write(Buffer.concat([len, piece]))) await once(socket, 'drain');
            }
          }
          socket.end(Buffer.alloc(4));
        })().catch((err: Error) => socket.destroy(err));
      });
    });

    if (/:\s*OK$/.test(reply)) return { clean: true, signature: null };
    const found = /:\s*(.+)\s+FOUND$/.exec(reply);
    if (found) return { clean: false, signature: found[1] };
    throw new Error(`clamd error: ${reply.slice(0, 200)}`);
  }
}
