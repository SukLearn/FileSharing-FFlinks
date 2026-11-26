import { formatBytes } from '../../lib/format';

export const MB = 1024 * 1024;
export const GB = 1024 * MB;

export const SIZE_STEPS = [10 * MB, 50 * MB, 100 * MB, 250 * MB, 500 * MB, GB, 2 * GB, 3 * GB, 5 * GB, 8 * GB, 10 * GB];
export const COUNT_STEPS = [5, 10, 25, 50, 100, 250, 500, 1000, 5000];

/** Presets up to `max`, always including `max` itself. */
export function sizePresets(max: number): number[] {
  const list = SIZE_STEPS.filter((s) => s < max);
  list.push(max);
  return list;
}

export const fmtSize = (v: number | null, nullLabel = 'default') => (v === null ? nullLabel : formatBytes(v, v % GB === 0 || v % MB === 0 ? 0 : 2));
export const fmtCount = (v: number | null, nullLabel = 'default') => (v === null ? nullLabel : String(v));

export const adminKey = (...parts: (string | number | undefined)[]) => ['admin', ...parts.filter((p) => p !== undefined)];
