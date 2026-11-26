import { randomBytes } from 'node:crypto';
import { loadConfig } from '../config/app-config';
import { attachmentDisposition } from './content-disposition';
import {
  ACCESS_CODE_ALPHABET,
  LINK_TOKEN_PATTERN,
  newAccessCode,
  newOpaqueToken,
  newPublicId,
  normalizeAccessCode,
  PUBLIC_ID_PATTERN,
  safeEqual,
} from './random';

describe('random identifiers', () => {
  it('public ids are 22 base62 chars and unique', () => {
    const ids = new Set(Array.from({ length: 2000 }, () => newPublicId()));
    expect(ids.size).toBe(2000);
    for (const id of ids) expect(PUBLIC_ID_PATTERN.test(id)).toBe(true);
  });

  it('link tokens carry 256 bits (43 base64url chars)', () => {
    expect(LINK_TOKEN_PATTERN.test(newOpaqueToken())).toBe(true);
  });

  it('access codes use the unambiguous alphabet', () => {
    for (let i = 0; i < 500; i++) {
      const code = newAccessCode();
      expect(code).toHaveLength(6);
      for (const ch of code) expect(ACCESS_CODE_ALPHABET).toContain(ch);
    }
  });

  it('normalises user-entered codes', () => {
    expect(normalizeAccessCode(' ab-c 23x ')).toBe('ABC23X');
    expect(normalizeAccessCode('ABC')).toBeNull();
    expect(normalizeAccessCode("' OR 1=1")).toBeNull();
    expect(normalizeAccessCode(42)).toBeNull();
  });

  it('safeEqual compares correctly', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
  });
});

describe('attachmentDisposition', () => {
  it('produces an injection-safe header with UTF-8 name', () => {
    const header = attachmentDisposition('evil"\r\nSet-Cookie: x=1;.txt');
    expect(header).not.toMatch(/[\r\n]/);
    expect(header.startsWith('attachment; filename="')).toBe(true);
    expect(attachmentDisposition('отчёт.pdf')).toContain("filename*=UTF-8''%D0%BE%D1%82%D1%87%D1%91%D1%82.pdf");
  });
});

describe('configuration validation', () => {
  const base = {
    DATABASE_URL: 'postgresql://x@localhost/x',
    ENCRYPTION_KEYS: `1:${randomBytes(32).toString('base64')}`,
    APP_SECRET: randomBytes(32).toString('base64'),
  };

  it('accepts a minimal valid configuration with spec defaults', () => {
    const c = loadConfig(base);
    expect(c.globalQuotaBytes).toBe(10_737_418_240);
    expect(c.maxFileSizeBytes).toBe(3_221_225_472);
  });

  it('rejects short keys, unknown active versions and short secrets', () => {
    expect(() => loadConfig({ ...base, ENCRYPTION_KEYS: '1:c2hvcnQ=' })).toThrow(/32 bytes/);
    expect(() => loadConfig({ ...base, ENCRYPTION_ACTIVE_KEY_VERSION: '2' })).toThrow(/not present/);
    expect(() => loadConfig({ ...base, APP_SECRET: 'c2hvcnQ=' })).toThrow(/APP_SECRET/);
  });

  it('rejects chunk sizes that are not segment multiples and per-file limits above the quota', () => {
    expect(() => loadConfig({ ...base, UPLOAD_CHUNK_SIZE_BYTES: '100000' })).toThrow(/multiple/);
    expect(() => loadConfig({ ...base, MAX_FILE_SIZE_BYTES: '20', GLOBAL_QUOTA_BYTES: '10' })).toThrow(/exceed/);
  });

  it('defaults cookies to Secure in production', () => {
    expect(loadConfig({ ...base, NODE_ENV: 'production' }).cookieSecure).toBe(true);
    expect(loadConfig({ ...base, NODE_ENV: 'development' }).cookieSecure).toBe(false);
  });
});
