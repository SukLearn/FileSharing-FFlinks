import type { Retention } from '../api/types';

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

/** Binary units (1 GB = 1024^3 bytes), matching the specification's limits. */
export function formatBytes(bytes: number | null | undefined, digits = 2): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(value >= 100 ? 0 : digits)} ${UNITS[unit]}`;
}

const pad = (n: number) => String(n).padStart(2, '0');

export function formatDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

export function relativeTime(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '—';
  const diff = new Date(iso).getTime() - now;
  return diff >= 0 ? `in ${formatDuration(diff)}` : `${formatDuration(-diff)} ago`;
}

export function expiryLabel(expiresAt: string | null, now = Date.now()): string {
  if (!expiresAt) return 'never';
  const diff = new Date(expiresAt).getTime() - now;
  return diff > 0 ? `in ${formatDuration(diff)}` : 'expired';
}

export const RETENTION_LABEL: Record<Retention, string> = {
  FOREVER: 'until deleted',
  HOUR_1: '1 hour',
  DAY_1: '24 hours',
  WEEK_1: '7 days',
};

export const RETENTION_SHORT: Record<Retention, string> = {
  FOREVER: '∞ KEEP',
  HOUR_1: '1H',
  DAY_1: '24H',
  WEEK_1: '7D',
};

export function percent(part: number, total: number): number {
  if (!total) return 0;
  return Math.min(100, Math.max(0, (part / total) * 100));
}

export function shareLinkFor(token: string): string {
  return `${window.location.origin}/s#${token}`;
}

export function fileLinkFor(publicId: string): string {
  return `${window.location.origin}/f/${publicId}`;
}
