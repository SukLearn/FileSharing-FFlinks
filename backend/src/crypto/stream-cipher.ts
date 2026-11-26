import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { Transform, TransformCallback } from 'node:stream';

/**
 * FFlinks segmented authenticated encryption ("FFLK v1").
 *
 * Large files are encrypted as a sequence of independently authenticated
 * AES-256-GCM segments so they can be encrypted and decrypted as streams
 * without buffering whole files in memory.
 *
 * On-disk layout of an encrypted blob:
 *
 *   header (12 bytes):  "FFLK" | version u8 (=1) | 3 reserved zero bytes | segmentSize u32 BE
 *   segment 0..n-1:     nonce (12 random bytes) | ciphertext | GCM tag (16 bytes)
 *
 * Every segment holds `segmentSize` plaintext bytes except the last one.
 * Additional authenticated data for segment i is:
 *
 *   header || u32 BE i || u8 final   (final = 1 only for the very last segment)
 *
 * which binds each segment to its position (no reordering/duplication) and
 * marks the end of the stream (truncation is detected because the last
 * segment actually present will not authenticate as "final").
 *
 * Nonces are random per segment (96 bits). With a fresh random key per file
 * and at most ~50k segments per 3 GB file this stays far below the GCM
 * random-nonce usage limits, and re-uploading a chunk never reuses a nonce.
 */

export const BLOB_MAGIC = Buffer.from('FFLK', 'ascii');
export const BLOB_FORMAT_VERSION = 1;
export const HEADER_SIZE = 12;
export const NONCE_SIZE = 12;
export const TAG_SIZE = 16;
export const SEGMENT_OVERHEAD = NONCE_SIZE + TAG_SIZE;
export const DEFAULT_SEGMENT_SIZE = 64 * 1024;
export const BLOB_ALGORITHM = 'AES-256-GCM/FFLK-v1';

/** Thrown when authentication fails or the ciphertext structure is invalid. */
export class IntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IntegrityError';
  }
}

export function buildHeader(segmentSize: number): Buffer {
  const header = Buffer.alloc(HEADER_SIZE);
  BLOB_MAGIC.copy(header, 0);
  header.writeUInt8(BLOB_FORMAT_VERSION, 4);
  header.writeUInt32BE(segmentSize, 8);
  return header;
}

export function parseHeader(header: Buffer): { segmentSize: number } {
  if (header.length < HEADER_SIZE || !header.subarray(0, 4).equals(BLOB_MAGIC)) {
    throw new IntegrityError('Invalid blob header');
  }
  if (header.readUInt8(4) !== BLOB_FORMAT_VERSION) {
    throw new IntegrityError('Unsupported blob format version');
  }
  if (header[5] !== 0 || header[6] !== 0 || header[7] !== 0) {
    throw new IntegrityError('Invalid blob header');
  }
  const segmentSize = header.readUInt32BE(8);
  if (segmentSize < 1024 || segmentSize > 16 * 1024 * 1024) {
    throw new IntegrityError('Invalid segment size in blob header');
  }
  return { segmentSize };
}

/** Number of segments for a plaintext of the given size (at least one). */
export function segmentCount(plaintextSize: number, segmentSize: number): number {
  return Math.max(1, Math.ceil(plaintextSize / segmentSize));
}

/** Encrypted size of a byte range that spans `plaintextSize` bytes. */
export function sealedSize(plaintextSize: number, segmentSize: number): number {
  return plaintextSize + segmentCount(plaintextSize, segmentSize) * SEGMENT_OVERHEAD;
}

/** Total encrypted blob size including header. */
export function encryptedBlobSize(plaintextSize: number, segmentSize: number): number {
  return HEADER_SIZE + sealedSize(plaintextSize, segmentSize);
}

function segmentAad(header: Buffer, index: number, final: boolean): Buffer {
  const aad = Buffer.alloc(HEADER_SIZE + 5);
  header.copy(aad, 0, 0, HEADER_SIZE);
  aad.writeUInt32BE(index, HEADER_SIZE);
  aad.writeUInt8(final ? 1 : 0, HEADER_SIZE + 4);
  return aad;
}

export function encryptSegment(
  key: Buffer,
  header: Buffer,
  index: number,
  final: boolean,
  plaintext: Buffer,
): Buffer {
  const nonce = randomBytes(NONCE_SIZE);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_SIZE });
  cipher.setAAD(segmentAad(header, index, final));
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([nonce, body, cipher.getAuthTag()]);
}

/** Decrypts one sealed segment. Plaintext is returned only after the tag verified. */
export function decryptSegment(
  key: Buffer,
  header: Buffer,
  index: number,
  final: boolean,
  sealed: Buffer,
): Buffer {
  if (sealed.length < SEGMENT_OVERHEAD) {
    throw new IntegrityError(`Segment ${index} is truncated`);
  }
  const nonce = sealed.subarray(0, NONCE_SIZE);
  const tag = sealed.subarray(sealed.length - TAG_SIZE);
  const body = sealed.subarray(NONCE_SIZE, sealed.length - TAG_SIZE);
  const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_SIZE });
  decipher.setAAD(segmentAad(header, index, final));
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(body), decipher.final()]);
  } catch {
    throw new IntegrityError(`Authentication failed for segment ${index}`);
  }
}

export interface SegmentRange {
  /** Global index of the first segment in this stream. */
  firstIndex: number;
  /** Global index one past the last segment contained in this stream. */
  endIndex: number;
  /** Global index of the final segment of the whole blob. */
  finalIndex: number;
}

/**
 * Synchronous incremental encryptor: feed plaintext, receive sealed segments.
 * Used for chunk uploads, where each chunk covers a contiguous segment range.
 */
export class SegmentEncryptor {
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private nextIndex: number;

  constructor(
    private readonly key: Buffer,
    private readonly header: Buffer,
    private readonly segmentSize: number,
    private readonly range: SegmentRange,
  ) {
    this.nextIndex = range.firstIndex;
  }

  push(data: Buffer): Buffer[] {
    this.pending.push(data);
    this.pendingBytes += data.length;
    const out: Buffer[] = [];
    while (this.pendingBytes >= this.segmentSize) {
      out.push(this.seal(this.take(this.segmentSize)));
    }
    return out;
  }

  end(): Buffer[] {
    const out: Buffer[] = [];
    if (this.pendingBytes > 0 || this.nextIndex === this.range.firstIndex) {
      out.push(this.seal(this.take(this.pendingBytes)));
    }
    if (this.nextIndex !== this.range.endIndex) {
      throw new IntegrityError(
        `Encrypted ${this.nextIndex - this.range.firstIndex} segments, expected ${
          this.range.endIndex - this.range.firstIndex
        }`,
      );
    }
    return out;
  }

  private seal(plaintext: Buffer): Buffer {
    const index = this.nextIndex++;
    if (index >= this.range.endIndex) {
      throw new IntegrityError('More data than the declared segment range');
    }
    return encryptSegment(this.key, this.header, index, index === this.range.finalIndex, plaintext);
  }

  private take(length: number): Buffer {
    const all = this.pending.length === 1 ? this.pending[0] : Buffer.concat(this.pending);
    const head = all.subarray(0, length);
    const rest = all.subarray(length);
    this.pending = rest.length ? [rest] : [];
    this.pendingBytes = rest.length;
    return Buffer.from(head);
  }
}

/**
 * Synchronous incremental decryptor: feed sealed bytes, receive verified
 * plaintext segments. Throws IntegrityError on tampering, truncation,
 * reordering or trailing garbage.
 */
export class SegmentDecryptor {
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private nextIndex: number;
  private readonly sealedSegment: number;

  constructor(
    private readonly key: Buffer,
    private readonly header: Buffer,
    private readonly segmentSize: number,
    private readonly range: SegmentRange,
  ) {
    this.nextIndex = range.firstIndex;
    this.sealedSegment = segmentSize + SEGMENT_OVERHEAD;
  }

  push(data: Buffer): Buffer[] {
    this.pending.push(data);
    this.pendingBytes += data.length;
    const out: Buffer[] = [];
    // A full-size sealed segment can be opened as soon as it is complete. The
    // final segment of the blob may also be full-size; it is recognised by index.
    while (this.pendingBytes >= this.sealedSegment && this.nextIndex < this.range.endIndex) {
      out.push(this.open(this.take(this.sealedSegment)));
    }
    if (this.nextIndex >= this.range.endIndex && this.pendingBytes > 0) {
      throw new IntegrityError('Unexpected data after the last segment');
    }
    return out;
  }

  end(): Buffer[] {
    const out: Buffer[] = [];
    if (this.pendingBytes > 0) {
      if (this.nextIndex !== this.range.finalIndex) {
        throw new IntegrityError('Encrypted stream is truncated');
      }
      out.push(this.open(this.take(this.pendingBytes)));
    }
    if (this.nextIndex !== this.range.endIndex) {
      throw new IntegrityError('Encrypted stream is truncated');
    }
    return out;
  }

  private open(sealed: Buffer): Buffer {
    const index = this.nextIndex++;
    return decryptSegment(this.key, this.header, index, index === this.range.finalIndex, sealed);
  }

  private take(length: number): Buffer {
    const all = this.pending.length === 1 ? this.pending[0] : Buffer.concat(this.pending);
    const head = all.subarray(0, length);
    const rest = all.subarray(length);
    this.pending = rest.length ? [rest] : [];
    this.pendingBytes = rest.length;
    return head;
  }
}

/** Stream wrapper around SegmentEncryptor. */
export class EncryptTransform extends Transform {
  private readonly encryptor: SegmentEncryptor;

  constructor(key: Buffer, header: Buffer, segmentSize: number, range: SegmentRange) {
    super();
    this.encryptor = new SegmentEncryptor(key, header, segmentSize, range);
  }

  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    try {
      for (const sealed of this.encryptor.push(chunk)) this.push(sealed);
      cb();
    } catch (err) {
      cb(err as Error);
    }
  }

  override _flush(cb: TransformCallback): void {
    try {
      for (const sealed of this.encryptor.end()) this.push(sealed);
      cb();
    } catch (err) {
      cb(err as Error);
    }
  }
}

/** Stream wrapper around SegmentDecryptor. */
export class DecryptTransform extends Transform {
  private readonly decryptor: SegmentDecryptor;

  constructor(key: Buffer, header: Buffer, segmentSize: number, range: SegmentRange) {
    super();
    this.decryptor = new SegmentDecryptor(key, header, segmentSize, range);
  }

  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    try {
      for (const plain of this.decryptor.push(chunk)) this.push(plain);
      cb();
    } catch (err) {
      cb(err as Error);
    }
  }

  override _flush(cb: TransformCallback): void {
    try {
      for (const plain of this.decryptor.end()) this.push(plain);
      cb();
    } catch (err) {
      cb(err as Error);
    }
  }
}

/** Skips `skip` bytes then passes through at most `length` bytes. */
export class SliceTransform extends Transform {
  private toSkip: number;
  private remaining: number;

  constructor(skip: number, length: number) {
    super();
    this.toSkip = skip;
    this.remaining = length;
  }

  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    let data = chunk;
    if (this.toSkip > 0) {
      const n = Math.min(this.toSkip, data.length);
      data = data.subarray(n);
      this.toSkip -= n;
    }
    if (data.length > 0 && this.remaining > 0) {
      const part = data.subarray(0, Math.min(this.remaining, data.length));
      this.remaining -= part.length;
      this.push(part);
    }
    cb();
  }
}
