import { describe, expect, it } from 'vitest';
import { expiryLabel, formatBytes, formatDuration, percent } from './format';
import { resumeKey } from './uploader';

describe('formatBytes', () => {
  it('uses binary units matching the specification limits', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(3_221_225_472)).toBe('3.00 GB');
    expect(formatBytes(10_737_418_240)).toBe('10.00 GB');
    expect(formatBytes(1_288_490_189)).toBe('1.20 GB');
    expect(formatBytes(null)).toBe('—');
  });
});

describe('time helpers', () => {
  it('formats durations compactly', () => {
    expect(formatDuration(45_000)).toBe('45s');
    expect(formatDuration(3_600_000 + 120_000)).toBe('1h 2m');
    expect(formatDuration(26 * 3_600_000)).toBe('1d 2h');
  });

  it('labels expiry', () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    expect(expiryLabel(null, now)).toBe('never');
    expect(expiryLabel('2026-01-01T01:00:00Z', now)).toBe('in 1h 0m');
    expect(expiryLabel('2025-12-31T23:00:00Z', now)).toBe('expired');
  });

  it('clamps percentages', () => {
    expect(percent(5, 10)).toBe(50);
    expect(percent(20, 10)).toBe(100);
    expect(percent(1, 0)).toBe(0);
  });
});

describe('resumeKey', () => {
  const file = { name: 'a.bin', size: 10, lastModified: 1 };
  const opts = { visibility: 'PRIVATE' as const, retention: 'DAY_1' as const, description: '' };
  it('identifies the same file + options', () => {
    expect(resumeKey(file, 'new', undefined, opts)).toBe(resumeKey({ ...file }, 'new', undefined, { ...opts }));
  });
  it('differs when the file or options differ', () => {
    expect(resumeKey(file, 'new', undefined, opts)).not.toBe(resumeKey({ ...file, size: 11 }, 'new', undefined, opts));
    expect(resumeKey(file, 'new', undefined, opts)).not.toBe(resumeKey(file, 'new', undefined, { ...opts, visibility: 'PUBLIC' }));
  });
});
