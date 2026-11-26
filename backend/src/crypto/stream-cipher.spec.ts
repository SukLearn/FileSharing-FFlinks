import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  buildHeader,
  DecryptTransform,
  encryptedBlobSize,
  EncryptTransform,
  HEADER_SIZE,
  IntegrityError,
  parseHeader,
  SEGMENT_OVERHEAD,
  SegmentDecryptor,
  SegmentEncryptor,
  segmentCount,
  SliceTransform,
} from './stream-cipher';

const SEG = 1024; // small segments make multi-segment cases cheap

function encryptAll(key: Buffer, plaintext: Buffer, seg = SEG): Buffer {
  const header = buildHeader(seg);
  const n = segmentCount(plaintext.length, seg);
  const enc = new SegmentEncryptor(key, header, seg, { firstIndex: 0, endIndex: n, finalIndex: n - 1 });
  return Buffer.concat([header, ...enc.push(plaintext), ...enc.end()]);
}

function decryptAll(key: Buffer, blob: Buffer, plaintextSize: number, seg = SEG): Buffer {
  const header = blob.subarray(0, HEADER_SIZE);
  const n = segmentCount(plaintextSize, seg);
  const dec = new SegmentDecryptor(key, header, seg, { firstIndex: 0, endIndex: n, finalIndex: n - 1 });
  // Feed in odd-sized pieces to exercise buffering.
  const out: Buffer[] = [];
  const body = blob.subarray(HEADER_SIZE);
  for (let i = 0; i < body.length; i += 777) out.push(...dec.push(body.subarray(i, i + 777)));
  out.push(...dec.end());
  return Buffer.concat(out);
}

describe('segmented AES-256-GCM stream cipher', () => {
  const key = randomBytes(32);

  it.each([1, 100, SEG - 1, SEG, SEG + 1, 3 * SEG, 5 * SEG + 17])('round-trips %i bytes', (size) => {
    const plaintext = randomBytes(size);
    const blob = encryptAll(key, plaintext);
    expect(blob.length).toBe(encryptedBlobSize(size, SEG));
    expect(decryptAll(key, blob, size).equals(plaintext)).toBe(true);
  });

  it('never stores plaintext and uses fresh nonces (same input -> different ciphertext)', () => {
    const plaintext = Buffer.alloc(4 * SEG, 0x41);
    const a = encryptAll(key, plaintext);
    const b = encryptAll(key, plaintext);
    expect(a.includes(Buffer.alloc(64, 0x41))).toBe(false);
    expect(a.equals(b)).toBe(false);
  });

  it('detects a flipped bit anywhere in the ciphertext', () => {
    const plaintext = randomBytes(3 * SEG);
    const blob = encryptAll(key, plaintext);
    for (const pos of [HEADER_SIZE + 3, HEADER_SIZE + SEG + 40, blob.length - 1]) {
      const tampered = Buffer.from(blob);
      tampered[pos] ^= 0x01;
      expect(() => decryptAll(key, tampered, plaintext.length)).toThrow(IntegrityError);
    }
  });

  it('detects truncation (dropping the final segment)', () => {
    const plaintext = randomBytes(3 * SEG + 10);
    const blob = encryptAll(key, plaintext);
    const truncated = blob.subarray(0, blob.length - (10 + SEGMENT_OVERHEAD));
    expect(() => decryptAll(key, truncated, plaintext.length)).toThrow(IntegrityError);
  });

  it('detects a non-final segment presented as the end of the stream', () => {
    const plaintext = randomBytes(2 * SEG);
    const blob = encryptAll(key, plaintext);
    const firstOnly = blob.subarray(0, HEADER_SIZE + SEG + SEGMENT_OVERHEAD);
    const header = blob.subarray(0, HEADER_SIZE);
    // Claim the file had only one segment: the "final" flag will not authenticate.
    const dec = new SegmentDecryptor(key, header, SEG, { firstIndex: 0, endIndex: 1, finalIndex: 0 });
    expect(() => [...dec.push(firstOnly.subarray(HEADER_SIZE)), ...dec.end()]).toThrow(IntegrityError);
  });

  it('detects swapped segments', () => {
    const plaintext = randomBytes(3 * SEG);
    const blob = encryptAll(key, plaintext);
    const s = SEG + SEGMENT_OVERHEAD;
    const seg0 = blob.subarray(HEADER_SIZE, HEADER_SIZE + s);
    const seg1 = blob.subarray(HEADER_SIZE + s, HEADER_SIZE + 2 * s);
    const swapped = Buffer.concat([blob.subarray(0, HEADER_SIZE), seg1, seg0, blob.subarray(HEADER_SIZE + 2 * s)]);
    expect(() => decryptAll(key, swapped, plaintext.length)).toThrow(IntegrityError);
  });

  it('detects trailing garbage', () => {
    const plaintext = randomBytes(SEG + 5);
    const blob = Buffer.concat([encryptAll(key, plaintext), Buffer.from('junk')]);
    expect(() => decryptAll(key, blob, plaintext.length)).toThrow(IntegrityError);
  });

  it('rejects the wrong key', () => {
    const plaintext = randomBytes(500);
    const blob = encryptAll(key, plaintext);
    expect(() => decryptAll(randomBytes(32), blob, plaintext.length)).toThrow(IntegrityError);
  });

  it('rejects a modified header (segment size is authenticated)', () => {
    const plaintext = randomBytes(2 * SEG);
    const blob = encryptAll(key, plaintext);
    const tampered = Buffer.from(blob);
    tampered[7] = 1; // reserved byte
    expect(() => parseHeader(tampered)).toThrow(IntegrityError);
  });

  it('chunk-wise encryption equals a contiguous segment sequence', () => {
    // Two "upload chunks" of 2 segments each, encrypted independently.
    const plaintext = randomBytes(4 * SEG - 100);
    const header = buildHeader(SEG);
    const final = segmentCount(plaintext.length, SEG) - 1;
    const c0 = new SegmentEncryptor(key, header, SEG, { firstIndex: 0, endIndex: 2, finalIndex: final });
    const c1 = new SegmentEncryptor(key, header, SEG, { firstIndex: 2, endIndex: 4, finalIndex: final });
    const part0 = Buffer.concat([...c0.push(plaintext.subarray(0, 2 * SEG)), ...c0.end()]);
    const part1 = Buffer.concat([...c1.push(plaintext.subarray(2 * SEG)), ...c1.end()]);
    const blob = Buffer.concat([header, part0, part1]);
    expect(decryptAll(key, blob, plaintext.length).equals(plaintext)).toBe(true);
  });

  it('streams with range slicing', async () => {
    const plaintext = randomBytes(6 * SEG + 123);
    const blob = encryptAll(key, plaintext);
    const header = blob.subarray(0, HEADER_SIZE);
    const start = 2 * SEG + 10;
    const end = 4 * SEG + 500;
    const firstSeg = Math.floor(start / SEG);
    const lastSeg = Math.floor(end / SEG);
    const s = SEG + SEGMENT_OVERHEAD;
    const region = blob.subarray(HEADER_SIZE + firstSeg * s, HEADER_SIZE + (lastSeg + 1) * s);
    const out: Buffer[] = [];
    await pipeline(
      Readable.from([region]),
      new DecryptTransform(key, header, SEG, {
        firstIndex: firstSeg,
        endIndex: lastSeg + 1,
        finalIndex: segmentCount(plaintext.length, SEG) - 1,
      }),
      new SliceTransform(start - firstSeg * SEG, end - start + 1),
      async function* (source) {
        for await (const c of source) out.push(c as Buffer);
      },
    );
    expect(Buffer.concat(out).equals(plaintext.subarray(start, end + 1))).toBe(true);
  });

  it('EncryptTransform rejects more data than the declared range', async () => {
    const header = buildHeader(SEG);
    const transform = new EncryptTransform(key, header, SEG, { firstIndex: 0, endIndex: 1, finalIndex: 0 });
    await expect(
      pipeline(Readable.from([randomBytes(2 * SEG)]), transform, async function* (src) {
        for await (const _ of src) void _;
      }),
    ).rejects.toThrow(IntegrityError);
  });
});
