import { RetentionPolicy } from '../generated/prisma/enums';

/**
 * Pure, side-effect-free upload policy rules (unit tested in isolation).
 */

export const ALL_RETENTIONS: readonly RetentionPolicy[] = ['FOREVER', 'HOUR_1', 'DAY_1', 'WEEK_1'];
/** Anonymous uploads may never outlive 24 hours. */
export const ANONYMOUS_RETENTIONS: readonly RetentionPolicy[] = ['HOUR_1', 'DAY_1'];
export const ANONYMOUS_DEFAULT_RETENTION: RetentionPolicy = 'DAY_1';

export const RETENTION_MS: Record<RetentionPolicy, number | null> = {
  FOREVER: null,
  HOUR_1: 60 * 60 * 1000,
  DAY_1: 24 * 60 * 60 * 1000,
  WEEK_1: 7 * 24 * 60 * 60 * 1000,
};

export class PolicyViolation extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'PolicyViolation';
  }
}

/**
 * Resolves the retention for an upload. Anonymous uploads default to one day
 * and may only shorten it; any other value is rejected (never silently
 * widened or narrowed).
 */
export function resolveRetention(
  requested: RetentionPolicy | undefined,
  isAnonymous: boolean,
  allowed: readonly RetentionPolicy[],
): RetentionPolicy {
  if (isAnonymous) {
    const value = requested ?? ANONYMOUS_DEFAULT_RETENTION;
    if (!ANONYMOUS_RETENTIONS.includes(value)) {
      throw new PolicyViolation(
        'RETENTION_NOT_ALLOWED',
        'Anonymous uploads are deleted within 24 hours; choose 1 hour or 1 day.',
      );
    }
    return value;
  }
  if (allowed.length === 0) {
    throw new PolicyViolation('RETENTION_NOT_ALLOWED', 'No retention option is available for your account.');
  }
  const value = requested ?? (allowed.includes('FOREVER') ? 'FOREVER' : allowed[0]);
  if (!allowed.includes(value)) {
    throw new PolicyViolation('RETENTION_NOT_ALLOWED', 'This retention option is not available for your account.');
  }
  return value;
}

/** Expiration is counted from successful upload completion. */
export function computeExpiresAt(policy: RetentionPolicy, completedAt: Date): Date | null {
  const ms = RETENTION_MS[policy];
  return ms === null ? null : new Date(completedAt.getTime() + ms);
}

// ---------------------------------------------------------------------------
// Filenames
// ---------------------------------------------------------------------------

const MAX_FILENAME_BYTES = 255;
const MAX_EXTENSION_LENGTH = 16;
// C0/C1 controls, DEL, bidi overrides/isolates, zero-width & BOM characters.
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b\u200c\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;
const RESERVED_CHARS = /[<>:"|?*]/g;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i;

export interface SanitizedFilename {
  /** Safe display name. */
  name: string;
  /** Final extension (lowercase) or null. */
  extension: string | null;
  /** All dot-separated extensions after the base name, lowercase. */
  extensions: string[];
}

/**
 * Produces a display-safe filename. The result is still only ever used for
 * display and Content-Disposition, never as a filesystem path.
 */
export function sanitizeFilename(raw: string): SanitizedFilename {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new PolicyViolation('INVALID_FILENAME', 'A filename is required.');
  }
  if (raw.includes('\0') || /%00/i.test(raw)) {
    throw new PolicyViolation('INVALID_FILENAME', 'Filenames must not contain null bytes.');
  }
  if (raw.length > 1024) {
    throw new PolicyViolation('INVALID_FILENAME', 'Filename is too long.');
  }

  let name = raw.normalize('NFC');
  // Keep only the last path component (browsers may send "C:\fakepath\x").
  name = name.split(/[\\/]/).pop() ?? '';
  name = name.replace(UNSAFE_CHARS, '').replace(RESERVED_CHARS, '_');
  name = name.replace(/\s+/g, ' ').trim();
  // Trailing dots/spaces are stripped by Windows ("evil.exe." runs as .exe).
  name = name.replace(/[. ]+$/, '');
  if (name === '' || /^\.+$/.test(name)) name = 'file';

  const firstPart = name.split('.')[0];
  if (WINDOWS_RESERVED.test(firstPart)) name = `_${name}`;

  name = truncateUtf8Preserving(name, MAX_FILENAME_BYTES);

  const parts = name.split('.');
  const extensions = parts
    .slice(1)
    .map((p) => p.trim().toLowerCase())
    .filter((p) => p.length > 0);
  const last = extensions.length ? extensions[extensions.length - 1] : null;
  const extension = last && last.length <= MAX_EXTENSION_LENGTH && /^[\p{L}\p{N}_+-]+$/u.test(last) ? last : null;

  return { name, extension, extensions };
}

function truncateUtf8Preserving(name: string, maxBytes: number): string {
  if (Buffer.byteLength(name, 'utf8') <= maxBytes) return name;
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 && name.length - dot <= MAX_EXTENSION_LENGTH + 1 ? name.slice(dot) : '';
  let base = ext ? name.slice(0, dot) : name;
  const budget = maxBytes - Buffer.byteLength(ext, 'utf8');
  // Trim whole code points until it fits.
  const chars = Array.from(base);
  while (chars.length > 0 && Buffer.byteLength(chars.join(''), 'utf8') > budget) chars.pop();
  base = chars.join('');
  return `${base}${ext}`;
}

/**
 * Extension policy:
 *  - a blocked final extension is rejected;
 *  - a blocked final extension behind a decoy ("invoice.pdf.exe") is
 *    reported as a deceptive double extension.
 */
export function checkExtensionPolicy(file: SanitizedFilename, blocked: ReadonlySet<string>): void {
  const exts = file.extensions;
  if (exts.length === 0) return;
  const last = exts[exts.length - 1];
  if (blocked.has(last)) {
    if (exts.length >= 2) {
      throw new PolicyViolation(
        'DOUBLE_EXTENSION_REJECTED',
        `Deceptive double extension ".${exts.slice(-2).join('.')}" is not allowed.`,
      );
    }
    throw new PolicyViolation('EXTENSION_BLOCKED', `Files with the ".${last}" extension are not allowed.`);
  }
}

/** Removes control/bidi characters from free text; returns null when empty. */
export function sanitizeDescription(raw: string | null | undefined, maxLength = 500): string | null {
  if (raw === null || raw === undefined) return null;
  const cleaned = raw
    .normalize('NFC')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/\r\n?/g, '\n')
    .trim();
  if (!cleaned) return null;
  return Array.from(cleaned).slice(0, maxLength).join('');
}
