import {
  checkExtensionPolicy,
  computeExpiresAt,
  PolicyViolation,
  resolveRetention,
  sanitizeDescription,
  sanitizeFilename,
} from './upload-policy';

const BLOCKED = new Set(['exe', 'bat', 'js', 'scr', 'ps1']);

describe('sanitizeFilename', () => {
  it('keeps normal names', () => {
    expect(sanitizeFilename('Report 2024.pdf')).toEqual({ name: 'Report 2024.pdf', extension: 'pdf', extensions: ['pdf'] });
  });

  it('strips directory traversal and path components', () => {
    expect(sanitizeFilename('../../etc/passwd').name).toBe('passwd');
    expect(sanitizeFilename('..\\..\\windows\\system32\\cmd.txt').name).toBe('cmd.txt');
    expect(sanitizeFilename('C:\\fakepath\\photo.jpg').name).toBe('photo.jpg');
    expect(sanitizeFilename('..').name).toBe('file');
  });

  it('rejects null bytes (raw and percent-encoded)', () => {
    expect(() => sanitizeFilename('evil.txt\0.exe')).toThrow(PolicyViolation);
    expect(() => sanitizeFilename('evil.txt%00.exe')).toThrow(PolicyViolation);
  });

  it('removes control and bidi override characters (RTLO spoofing)', () => {
    const spoof = 'invoice\u202Efdp.exe';
    const result = sanitizeFilename(spoof);
    expect(result.name).toBe('invoicefdp.exe');
    expect(result.extension).toBe('exe');
    expect(sanitizeFilename('a\u0007b\u001b.txt').name).toBe('ab.txt');
  });

  it('replaces reserved characters and handles Windows device names', () => {
    expect(sanitizeFilename('a<b>c:d"e|f?g*h.txt').name).toBe('a_b_c_d_e_f_g_h.txt');
    expect(sanitizeFilename('CON.txt').name).toBe('_CON.txt');
    expect(sanitizeFilename('lpt1').name).toBe('_lpt1');
  });

  it('strips trailing dots and spaces that Windows ignores', () => {
    expect(sanitizeFilename('evil.exe. . ').extension).toBe('exe');
  });

  it('normalises Unicode (NFC) and keeps non-Latin names', () => {
    const decomposed = 'Cafe\u0301.txt';
    expect(sanitizeFilename(decomposed).name).toBe('Caf\u00e9.txt');
    expect(sanitizeFilename('отчёт-資料.pdf').name).toBe('отчёт-資料.pdf');
  });

  it('truncates overly long names to 255 bytes and keeps the extension', () => {
    const result = sanitizeFilename(`${'ж'.repeat(300)}.pdf`);
    expect(Buffer.byteLength(result.name)).toBeLessThanOrEqual(255);
    expect(result.extension).toBe('pdf');
  });
});

describe('checkExtensionPolicy', () => {
  it('blocks dangerous extensions case-insensitively', () => {
    expect(() => checkExtensionPolicy(sanitizeFilename('setup.EXE'), BLOCKED)).toThrow(/not allowed/);
  });

  it('reports deceptive double extensions', () => {
    try {
      checkExtensionPolicy(sanitizeFilename('invoice.pdf.exe'), BLOCKED);
      fail('expected rejection');
    } catch (err) {
      expect((err as PolicyViolation).code).toBe('DOUBLE_EXTENSION_REJECTED');
    }
    expect(() => checkExtensionPolicy(sanitizeFilename('photo.jpg      .scr'), BLOCKED)).toThrow(PolicyViolation);
  });

  it('allows harmless names', () => {
    expect(() => checkExtensionPolicy(sanitizeFilename('archive.tar.gz'), BLOCKED)).not.toThrow();
    expect(() => checkExtensionPolicy(sanitizeFilename('README'), BLOCKED)).not.toThrow();
  });
});

describe('retention rules', () => {
  const ALL = ['FOREVER', 'HOUR_1', 'DAY_1', 'WEEK_1'] as const;

  it('anonymous uploads default to one day', () => {
    expect(resolveRetention(undefined, true, ALL)).toBe('DAY_1');
  });

  it('anonymous uploads may shorten to one hour', () => {
    expect(resolveRetention('HOUR_1', true, ALL)).toBe('HOUR_1');
  });

  it('anonymous uploads can never exceed 24 hours, regardless of the allowed list', () => {
    expect(() => resolveRetention('FOREVER', true, ALL)).toThrow(PolicyViolation);
    expect(() => resolveRetention('WEEK_1', true, ALL)).toThrow(PolicyViolation);
  });

  it('authenticated users get FOREVER by default and are limited to their allowed set', () => {
    expect(resolveRetention(undefined, false, ALL)).toBe('FOREVER');
    expect(resolveRetention(undefined, false, ['DAY_1', 'WEEK_1'])).toBe('DAY_1');
    expect(() => resolveRetention('FOREVER', false, ['DAY_1'])).toThrow(PolicyViolation);
  });

  it('computes expiration from completion time', () => {
    const t = new Date('2026-01-01T00:00:00Z');
    expect(computeExpiresAt('HOUR_1', t)?.toISOString()).toBe('2026-01-01T01:00:00.000Z');
    expect(computeExpiresAt('DAY_1', t)?.toISOString()).toBe('2026-01-02T00:00:00.000Z');
    expect(computeExpiresAt('WEEK_1', t)?.toISOString()).toBe('2026-01-08T00:00:00.000Z');
    expect(computeExpiresAt('FOREVER', t)).toBeNull();
  });
});

describe('sanitizeDescription', () => {
  it('keeps text (HTML is escaped at render time, not stripped) and removes control chars', () => {
    expect(sanitizeDescription('<script>alert(1)</script>')).toBe('<script>alert(1)</script>');
    expect(sanitizeDescription('a\u0000b\u202Ec')).toBe('abc');
    expect(sanitizeDescription('   ')).toBeNull();
    expect(sanitizeDescription('x'.repeat(900))?.length).toBe(500);
  });
});
