import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, mkdir, open, readdir, rename, rm, stat, statfs, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { BLOB_ID_PATTERN, UUID_PATTERN } from '../common/random';
import { AppConfig } from '../config/app-config';
import { HEADER_SIZE } from '../crypto/stream-cipher';

/**
 * Filesystem layout under STORAGE_ROOT (never served statically):
 *
 *   files/<aa>/<bb>/<blobId>.enc   finalized encrypted blobs
 *   tmp/<uploadSessionId>/          encrypted chunks of in-progress uploads
 *   orphaned/                       quarantined files found by reconciliation
 *
 * Paths are derived exclusively from validated random identifiers; user
 * supplied names never reach the filesystem.
 */
@Injectable()
export class BlobStorageService implements OnModuleInit {
  private readonly logger = new Logger(BlobStorageService.name);
  readonly filesDir: string;
  readonly tmpDir: string;
  readonly orphanedDir: string;

  constructor(private readonly config: AppConfig) {
    this.filesDir = join(config.storageRoot, 'files');
    this.tmpDir = join(config.storageRoot, 'tmp');
    this.orphanedDir = join(config.storageRoot, 'orphaned');
  }

  async onModuleInit(): Promise<void> {
    for (const dir of [this.filesDir, this.tmpDir, this.orphanedDir]) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
    }
    if (!(await this.isWritable())) {
      throw new Error(`Storage root ${this.config.storageRoot} is not writable`);
    }
    this.logger.log(`Storage root: ${this.config.storageRoot}`);
  }

  blobPath(blobId: string): string {
    if (!BLOB_ID_PATTERN.test(blobId)) throw new Error('Invalid blob id');
    return join(this.filesDir, blobId.slice(0, 2), blobId.slice(2, 4), `${blobId}.enc`);
  }

  sessionDir(sessionId: string): string {
    if (!UUID_PATTERN.test(sessionId)) throw new Error('Invalid session id');
    return join(this.tmpDir, sessionId);
  }

  chunkPath(sessionId: string, index: number): string {
    return join(this.sessionDir(sessionId), `${String(index).padStart(6, '0')}.chunk`);
  }

  partPath(sessionId: string, index: number): string {
    return join(this.sessionDir(sessionId), `${String(index).padStart(6, '0')}.${randomBytes(6).toString('hex')}.part`);
  }

  assembledPath(sessionId: string): string {
    return join(this.sessionDir(sessionId), 'assembled.enc');
  }

  async ensureSessionDir(sessionId: string): Promise<void> {
    await mkdir(this.sessionDir(sessionId), { recursive: true, mode: 0o700 });
  }

  async removeSessionDir(sessionId: string): Promise<void> {
    await rm(this.sessionDir(sessionId), { recursive: true, force: true, maxRetries: 3 });
  }

  async ensureBlobDir(blobId: string): Promise<void> {
    await mkdir(dirname(this.blobPath(blobId)), { recursive: true, mode: 0o700 });
  }

  /** Atomically moves a fully written file into its final blob location. */
  async moveIntoPlace(source: string, blobId: string): Promise<void> {
    await this.ensureBlobDir(blobId);
    await rename(source, this.blobPath(blobId));
    await fsyncDir(dirname(this.blobPath(blobId)));
  }

  /** Deletes an encrypted blob; a missing file is treated as already deleted. */
  async deleteBlob(blobId: string): Promise<'deleted' | 'missing'> {
    try {
      await unlink(this.blobPath(blobId));
      return 'deleted';
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
      throw err;
    }
  }

  async blobSize(blobId: string): Promise<number | null> {
    try {
      return (await stat(this.blobPath(blobId))).size;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  async readHeader(path: string): Promise<Buffer> {
    const handle = await open(path, 'r');
    try {
      const buf = Buffer.alloc(HEADER_SIZE);
      const { bytesRead } = await handle.read(buf, 0, HEADER_SIZE, 0);
      return buf.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  }

  /** Free bytes available to this process on the storage filesystem. */
  async freeBytes(): Promise<number> {
    const s = await statfs(this.config.storageRoot);
    return Number(s.bavail) * Number(s.bsize);
  }

  async totalBytes(): Promise<number> {
    const s = await statfs(this.config.storageRoot);
    return Number(s.blocks) * Number(s.bsize);
  }

  async isWritable(): Promise<boolean> {
    const probe = join(this.tmpDir, `.probe-${randomBytes(4).toString('hex')}`);
    try {
      await access(this.config.storageRoot, fsConstants.W_OK);
      const h = await open(probe, 'wx', 0o600);
      await h.close();
      await unlink(probe);
      return true;
    } catch {
      return false;
    }
  }

  /** Enumerates every *.enc file under files/ (for reconciliation). */
  async listBlobFiles(): Promise<{ blobId: string | null; path: string; size: number }[]> {
    const out: { blobId: string | null; path: string; size: number }[] = [];
    const walk = async (dir: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw err;
      }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile()) {
          const match = /^([a-f0-9]{32})\.enc$/.exec(entry.name);
          const size = (await stat(full)).size;
          out.push({ blobId: match ? match[1] : null, path: full, size });
        }
      }
    };
    await walk(this.filesDir);
    return out;
  }

  async listSessionDirs(): Promise<{ name: string; mtimeMs: number }[]> {
    const entries = await readdir(this.tmpDir, { withFileTypes: true });
    const out: { name: string; mtimeMs: number }[] = [];
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const s = await stat(join(this.tmpDir, e.name));
      out.push({ name: e.name, mtimeMs: s.mtimeMs });
    }
    return out;
  }

  async listOrphaned(): Promise<{ name: string; size: number }[]> {
    const entries = await readdir(this.orphanedDir, { withFileTypes: true });
    const out: { name: string; size: number }[] = [];
    for (const e of entries) {
      if (e.isFile()) out.push({ name: e.name, size: (await stat(join(this.orphanedDir, e.name))).size });
    }
    return out;
  }

  /** Moves a file out of the live tree; never deletes it. */
  async moveToOrphaned(path: string): Promise<string> {
    const target = join(this.orphanedDir, `${Date.now()}-${randomBytes(4).toString('hex')}-${path.split(/[\\/]/).pop()}`);
    await rename(path, target);
    return target;
  }

  async purgeOrphaned(): Promise<number> {
    const files = await this.listOrphaned();
    for (const f of files) await unlink(join(this.orphanedDir, f.name));
    return files.length;
  }
}

/** Best-effort directory fsync so a rename survives a crash (no-op on Windows). */
export async function fsyncDir(dir: string): Promise<void> {
  if (process.platform === 'win32') return;
  try {
    const handle = await open(dir, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Not supported on every filesystem; durability then relies on the FS.
  }
}
