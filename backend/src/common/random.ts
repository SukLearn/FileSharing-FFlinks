import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';

/**
 * Cryptographically secure identifiers and credentials.
 *
 * Nothing here is sequential, time-based or derived from user data.
 */

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/** Unambiguous alphabet for human-typed access codes (no 0/O, 1/I/L). */
export const ACCESS_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const ACCESS_CODE_LENGTH = 6;

export const PUBLIC_ID_LENGTH = 22; // 22 * log2(62) ≈ 131 bits
export const PUBLIC_ID_PATTERN = /^[0-9A-Za-z]{22}$/;
export const LINK_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/; // 32 random bytes, base64url
export const BLOB_ID_PATTERN = /^[a-f0-9]{32}$/;
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Unbiased base62 string using rejection sampling. */
export function randomBase62(length: number): string {
  let out = '';
  while (out.length < length) {
    for (const byte of randomBytes(length * 2)) {
      if (byte < 248) {
        // 248 = 62 * 4: values above would bias the modulo.
        out += BASE62[byte % 62];
        if (out.length === length) break;
      }
    }
  }
  return out;
}

export const newPublicId = (): string => randomBase62(PUBLIC_ID_LENGTH);
export const newBlobId = (): string => randomBytes(16).toString('hex');
export const newOpaqueToken = (): string => randomBytes(32).toString('base64url');
export const newUuid = (): string => randomUUID();

export function newAccessCode(): string {
  let code = '';
  for (let i = 0; i < ACCESS_CODE_LENGTH; i++) {
    code += ACCESS_CODE_ALPHABET[randomInt(ACCESS_CODE_ALPHABET.length)];
  }
  return code;
}

/** Normalises user input ("abc-123 " -> "ABC123"); returns null when malformed. */
export function normalizeAccessCode(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const cleaned = input.replace(/[\s-]/g, '').toUpperCase();
  return /^[A-Z0-9]{6}$/.test(cleaned) ? cleaned : null;
}

export function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Constant-time comparison of two equal-format strings. */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) {
    // Still spend comparable time to avoid a trivial length oracle.
    timingSafeEqual(ab, ab);
    return false;
  }
  return timingSafeEqual(ab, bb);
}
