import { Injectable } from '@nestjs/common';
import { createReadStream } from 'node:fs';
import { pipeline, Readable } from 'node:stream';
import { KeyringService } from '../crypto/keyring.service';
import {
  DecryptTransform,
  HEADER_SIZE,
  IntegrityError,
  parseHeader,
  SEGMENT_OVERHEAD,
  segmentCount,
  SliceTransform,
} from '../crypto/stream-cipher';
import type { EncryptedBlob } from '../generated/prisma/client';
import { BlobStorageService } from './blob-storage.service';

export interface ByteRange {
  start: number;
  end: number; // inclusive
}

/**
 * Opens encrypted blobs as verified plaintext streams.
 *
 * Only the segments covering the requested range are read and decrypted.
 * Each segment is authenticated before any of its plaintext is emitted; a
 * failure destroys the stream (the HTTP response is aborted, so a client never
 * receives a "complete" corrupted file).
 */
@Injectable()
export class BlobReaderService {
  constructor(
    private readonly storage: BlobStorageService,
    private readonly keyring: KeyringService,
  ) {}

  async open(blob: EncryptedBlob, range?: ByteRange): Promise<{ stream: Readable; length: number }> {
    const path = this.storage.blobPath(blob.id);
    const header = await this.storage.readHeader(path);
    const { segmentSize } = parseHeader(header);
    if (segmentSize !== blob.segmentSize) throw new IntegrityError('Blob header does not match its metadata');

    const size = Number(blob.plaintextSize);
    const start = range?.start ?? 0;
    const end = range?.end ?? size - 1;
    if (size > 0 && (start < 0 || end >= size || start > end)) throw new RangeError('Invalid byte range');

    const finalIndex = segmentCount(size, segmentSize) - 1;
    const firstSeg = size === 0 ? 0 : Math.floor(start / segmentSize);
    const lastSeg = size === 0 ? 0 : Math.floor(end / segmentSize);
    const sealedSegment = segmentSize + SEGMENT_OVERHEAD;
    const fileStart = HEADER_SIZE + firstSeg * sealedSegment;
    const fileEnd = Math.min(HEADER_SIZE + (lastSeg + 1) * sealedSegment, Number(blob.encryptedSize)) - 1;

    const dek = this.keyring.unwrapDek(blob.wrappedDek, blob.id, blob.kekVersion);
    const source = createReadStream(path, { start: fileStart, end: fileEnd, highWaterMark: 256 * 1024 });
    const decrypt = new DecryptTransform(dek, header, segmentSize, {
      firstIndex: firstSeg,
      endIndex: lastSeg + 1,
      finalIndex,
    });
    const length = size === 0 ? 0 : end - start + 1;
    const slice = new SliceTransform(start - firstSeg * segmentSize, length);
    const stream = pipeline(source, decrypt, slice, () => dek.fill(0));
    return { stream, length };
  }
}
