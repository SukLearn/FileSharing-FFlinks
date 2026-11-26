import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';

/**
 * Typed, validated application configuration.
 *
 * Every value comes from environment variables. Secrets may alternatively be
 * provided through `<NAME>_FILE` (e.g. Docker secrets mounted under
 * /run/secrets), which keeps them out of `docker inspect` output.
 */

const SEGMENT_SIZE = 64 * 1024;

const DEFAULT_BLOCKED_EXTENSIONS =
  'exe,com,scr,pif,msi,msp,mst,bat,cmd,vbs,vbe,js,jse,wsf,wsh,ws,ps1,psm1,psd1,hta,cpl,jar,lnk,reg,dll,sys,drv,ocx,inf,scf,url,application,gadget,msc,appx,appxbundle,msix,msixbundle';

const SECRET_FILE_VARS = [
  'DATABASE_URL',
  'ENCRYPTION_KEYS',
  'APP_SECRET',
  'BOOTSTRAP_ADMIN_PASSWORD',
] as const;

const bool = (def: boolean) =>
  z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .optional()
    .transform((v) => (v === undefined ? def : v === 'true' || v === '1' || v === 'yes'));

const int = (def: number, min = 0, max = Number.MAX_SAFE_INTEGER) =>
  z.coerce.number().int().min(min).max(max).default(def);

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: int(3000, 1, 65535),
  LOG_LEVEL: z.enum(['error', 'warn', 'info', 'debug']).default('info'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  STORAGE_ROOT: z.string().min(1).default('./storage'),

  ENCRYPTION_KEYS: z.string().min(1, 'ENCRYPTION_KEYS is required'),
  ENCRYPTION_ACTIVE_KEY_VERSION: int(1, 1, 65535),
  APP_SECRET: z.string().min(1, 'APP_SECRET is required'),

  APP_ORIGIN: z.string().default('http://localhost:8080'),
  COOKIE_SECURE: z.enum(['true', 'false', '1', '0']).optional(),
  TRUST_PROXY: z.string().default('false'),
  SESSION_TTL_HOURS: int(168, 1, 24 * 90),
  SESSION_IDLE_HOURS: int(48, 1, 24 * 90),

  GLOBAL_QUOTA_BYTES: int(10_737_418_240, 1),
  MAX_FILE_SIZE_BYTES: int(3_221_225_472, 1),
  UPLOAD_CHUNK_SIZE_BYTES: int(8 * 1024 * 1024, SEGMENT_SIZE, 64 * 1024 * 1024),
  UPLOAD_SESSION_TTL_MINUTES: int(1440, 5, 7 * 24 * 60),
  UPLOAD_MAX_ACTIVE_SESSIONS_PER_USER: int(4, 1, 100),
  UPLOAD_MAX_ACTIVE_SESSIONS_PER_IP: int(4, 1, 100),
  MIN_FREE_DISK_BYTES: int(1_073_741_824, 0),
  DEFAULT_ANON_MAX_FILE_SIZE_BYTES: int(3_221_225_472, 1),
  DEFAULT_ANON_TOTAL_STORAGE_BYTES: int(5_368_709_120, 0),

  BLOCK_EXECUTABLES: bool(true),
  BLOCKED_EXTENSIONS: z.string().default(DEFAULT_BLOCKED_EXTENSIONS),

  WORKER_ENABLED: bool(true),
  WORKER_INTERVAL_SECONDS: int(60, 5, 3600),

  CLAMAV_ENABLED: bool(false),
  CLAMAV_HOST: z.string().default('clamav'),
  CLAMAV_PORT: int(3310, 1, 65535),
  CLAMAV_TIMEOUT_MS: int(600_000, 1000),

  BOOTSTRAP_ADMIN_USERNAME: z.string().optional(),
  BOOTSTRAP_ADMIN_EMAIL: z.string().optional(),
  BOOTSTRAP_ADMIN_PASSWORD: z.string().optional(),

  RL_PROBE_IP_MAX: int(30, 1),
  RL_PROBE_ACCOUNT_MAX: int(30, 1),
  RL_PROBE_WINDOW_SECONDS: int(600, 1),
  RL_LOGIN_IP_MAX: int(10, 1),
  RL_LOGIN_ACCOUNT_MAX: int(5, 1),
  RL_LOGIN_WINDOW_SECONDS: int(900, 1),
  RL_REGISTER_IP_MAX: int(5, 1),
  RL_REGISTER_WINDOW_SECONDS: int(3600, 1),
  RL_ACCESS_CODE_IP_MAX: int(5, 1),
  RL_ACCESS_CODE_ACCOUNT_MAX: int(5, 1),
  RL_ACCESS_CODE_RESOURCE_MAX: int(20, 1),
  RL_ACCESS_CODE_WINDOW_SECONDS: int(900, 1),
  RL_GUEST_CODE_GLOBAL_MAX: int(200, 1),
  RL_UPLOAD_INIT_IP_MAX: int(30, 1),
  RL_UPLOAD_INIT_WINDOW_SECONDS: int(3600, 1),
  RL_BLOCK_BASE_SECONDS: int(60, 1),
  RL_BLOCK_MAX_SECONDS: int(3600, 1),
  RL_STRIKE_DECAY_SECONDS: int(86_400, 1),
  RL_GLOBAL_REQUESTS_PER_MINUTE: int(1200, 10),
});

export interface RateLimitRule {
  max: number;
  windowSeconds: number;
}

export interface AppConfigValues {
  nodeEnv: 'development' | 'production' | 'test';
  isProduction: boolean;
  port: number;
  logLevel: 'error' | 'warn' | 'info' | 'debug';
  databaseUrl: string;
  storageRoot: string;
  encryptionKeys: Map<number, Buffer>;
  activeKeyVersion: number;
  appSecret: Buffer;
  appOrigins: string[];
  cookieSecure: boolean;
  trustProxy: boolean | number | string;
  sessionTtlMs: number;
  sessionIdleMs: number;
  globalQuotaBytes: number;
  maxFileSizeBytes: number;
  segmentSize: number;
  chunkSize: number;
  uploadSessionTtlMs: number;
  maxActiveSessionsPerUser: number;
  maxActiveSessionsPerIp: number;
  minFreeDiskBytes: number;
  defaultAnonMaxFileSizeBytes: number;
  defaultAnonTotalStorageBytes: number;
  blockExecutables: boolean;
  blockedExtensions: Set<string>;
  workerEnabled: boolean;
  workerIntervalMs: number;
  clamav: { enabled: boolean; host: string; port: number; timeoutMs: number };
  bootstrapAdmin: { username: string; email: string; password: string } | null;
  rateLimits: {
    probeIp: RateLimitRule;
    probeAccount: RateLimitRule;
    loginIp: RateLimitRule;
    loginAccount: RateLimitRule;
    registerIp: RateLimitRule;
    accessCodeIp: RateLimitRule;
    accessCodeAccount: RateLimitRule;
    accessCodeResource: RateLimitRule;
    /** Failures of code-only retrieval summed over ALL clients. */
    guestCodeGlobal: RateLimitRule;
    uploadInitIp: RateLimitRule;
    blockBaseSeconds: number;
    blockMaxSeconds: number;
    strikeDecaySeconds: number;
    globalRequestsPerMinute: number;
  };
}

function readSecretFiles(env: NodeJS.ProcessEnv): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    // Treat empty strings as "not set" so defaults apply.
    out[key] = value === '' ? undefined : value;
  }
  for (const name of SECRET_FILE_VARS) {
    const filePath = env[`${name}_FILE`];
    if (filePath) {
      out[name] = readFileSync(filePath, 'utf8').trim();
    }
  }
  return out;
}

function parseKeyring(raw: string): Map<number, Buffer> {
  const keys = new Map<number, Buffer>();
  for (const entry of raw.split(/[,\s]+/).filter(Boolean)) {
    const idx = entry.indexOf(':');
    if (idx <= 0) {
      throw new Error('ENCRYPTION_KEYS entries must look like "<version>:<base64 key>"');
    }
    const version = Number(entry.slice(0, idx));
    if (!Number.isInteger(version) || version < 1 || version > 65535) {
      throw new Error(`ENCRYPTION_KEYS: invalid key version "${entry.slice(0, idx)}"`);
    }
    const key = Buffer.from(entry.slice(idx + 1), 'base64');
    if (key.length !== 32) {
      throw new Error(`ENCRYPTION_KEYS: key version ${version} must decode to exactly 32 bytes`);
    }
    if (keys.has(version)) {
      throw new Error(`ENCRYPTION_KEYS: duplicate key version ${version}`);
    }
    keys.set(version, key);
  }
  if (keys.size === 0) {
    throw new Error('ENCRYPTION_KEYS must contain at least one key');
  }
  return keys;
}

function parseTrustProxy(raw: string): boolean | number | string {
  const value = raw.trim();
  if (value === 'true') return true;
  if (value === 'false' || value === '') return false;
  if (/^\d+$/.test(value)) return Number(value);
  return value; // e.g. "loopback", "10.0.0.0/8"
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfigValues {
  const parsed = envSchema.safeParse(readSecretFiles(env));
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid configuration:\n${details}`);
  }
  const e = parsed.data;

  const encryptionKeys = parseKeyring(e.ENCRYPTION_KEYS);
  if (!encryptionKeys.has(e.ENCRYPTION_ACTIVE_KEY_VERSION)) {
    throw new Error(
      `ENCRYPTION_ACTIVE_KEY_VERSION=${e.ENCRYPTION_ACTIVE_KEY_VERSION} is not present in ENCRYPTION_KEYS`,
    );
  }

  const appSecret = Buffer.from(e.APP_SECRET, 'base64');
  if (appSecret.length < 32) {
    throw new Error('APP_SECRET must be base64 encoding of at least 32 random bytes');
  }

  if (e.UPLOAD_CHUNK_SIZE_BYTES % SEGMENT_SIZE !== 0) {
    throw new Error(`UPLOAD_CHUNK_SIZE_BYTES must be a multiple of ${SEGMENT_SIZE}`);
  }
  if (e.MAX_FILE_SIZE_BYTES > e.GLOBAL_QUOTA_BYTES) {
    throw new Error('MAX_FILE_SIZE_BYTES cannot exceed GLOBAL_QUOTA_BYTES');
  }

  const isProduction = e.NODE_ENV === 'production';
  const cookieSecure =
    e.COOKIE_SECURE === undefined ? isProduction : e.COOKIE_SECURE === 'true' || e.COOKIE_SECURE === '1';

  const storageRoot = isAbsolute(e.STORAGE_ROOT) ? e.STORAGE_ROOT : resolve(process.cwd(), e.STORAGE_ROOT);

  const bootstrapAdmin =
    e.BOOTSTRAP_ADMIN_USERNAME && e.BOOTSTRAP_ADMIN_EMAIL && e.BOOTSTRAP_ADMIN_PASSWORD
      ? {
          username: e.BOOTSTRAP_ADMIN_USERNAME,
          email: e.BOOTSTRAP_ADMIN_EMAIL,
          password: e.BOOTSTRAP_ADMIN_PASSWORD,
        }
      : null;

  return {
    nodeEnv: e.NODE_ENV,
    isProduction,
    port: e.PORT,
    logLevel: e.LOG_LEVEL,
    databaseUrl: e.DATABASE_URL,
    storageRoot,
    encryptionKeys,
    activeKeyVersion: e.ENCRYPTION_ACTIVE_KEY_VERSION,
    appSecret,
    appOrigins: e.APP_ORIGIN.split(',')
      .map((o) => o.trim().replace(/\/+$/, ''))
      .filter(Boolean),
    cookieSecure,
    trustProxy: parseTrustProxy(e.TRUST_PROXY),
    sessionTtlMs: e.SESSION_TTL_HOURS * 3_600_000,
    sessionIdleMs: e.SESSION_IDLE_HOURS * 3_600_000,
    globalQuotaBytes: e.GLOBAL_QUOTA_BYTES,
    maxFileSizeBytes: e.MAX_FILE_SIZE_BYTES,
    segmentSize: SEGMENT_SIZE,
    chunkSize: e.UPLOAD_CHUNK_SIZE_BYTES,
    uploadSessionTtlMs: e.UPLOAD_SESSION_TTL_MINUTES * 60_000,
    maxActiveSessionsPerUser: e.UPLOAD_MAX_ACTIVE_SESSIONS_PER_USER,
    maxActiveSessionsPerIp: e.UPLOAD_MAX_ACTIVE_SESSIONS_PER_IP,
    minFreeDiskBytes: e.MIN_FREE_DISK_BYTES,
    defaultAnonMaxFileSizeBytes: Math.min(e.DEFAULT_ANON_MAX_FILE_SIZE_BYTES, e.MAX_FILE_SIZE_BYTES),
    defaultAnonTotalStorageBytes: Math.min(e.DEFAULT_ANON_TOTAL_STORAGE_BYTES, e.GLOBAL_QUOTA_BYTES),
    blockExecutables: e.BLOCK_EXECUTABLES,
    blockedExtensions: new Set(
      e.BLOCKED_EXTENSIONS.split(',')
        .map((x) => x.trim().toLowerCase().replace(/^\./, ''))
        .filter(Boolean),
    ),
    workerEnabled: e.WORKER_ENABLED,
    workerIntervalMs: e.WORKER_INTERVAL_SECONDS * 1000,
    clamav: {
      enabled: e.CLAMAV_ENABLED,
      host: e.CLAMAV_HOST,
      port: e.CLAMAV_PORT,
      timeoutMs: e.CLAMAV_TIMEOUT_MS,
    },
    bootstrapAdmin,
    rateLimits: {
      probeIp: { max: e.RL_PROBE_IP_MAX, windowSeconds: e.RL_PROBE_WINDOW_SECONDS },
      probeAccount: { max: e.RL_PROBE_ACCOUNT_MAX, windowSeconds: e.RL_PROBE_WINDOW_SECONDS },
      loginIp: { max: e.RL_LOGIN_IP_MAX, windowSeconds: e.RL_LOGIN_WINDOW_SECONDS },
      loginAccount: { max: e.RL_LOGIN_ACCOUNT_MAX, windowSeconds: e.RL_LOGIN_WINDOW_SECONDS },
      registerIp: { max: e.RL_REGISTER_IP_MAX, windowSeconds: e.RL_REGISTER_WINDOW_SECONDS },
      accessCodeIp: { max: e.RL_ACCESS_CODE_IP_MAX, windowSeconds: e.RL_ACCESS_CODE_WINDOW_SECONDS },
      accessCodeAccount: { max: e.RL_ACCESS_CODE_ACCOUNT_MAX, windowSeconds: e.RL_ACCESS_CODE_WINDOW_SECONDS },
      accessCodeResource: { max: e.RL_ACCESS_CODE_RESOURCE_MAX, windowSeconds: e.RL_ACCESS_CODE_WINDOW_SECONDS },
      guestCodeGlobal: { max: e.RL_GUEST_CODE_GLOBAL_MAX, windowSeconds: e.RL_ACCESS_CODE_WINDOW_SECONDS },
      uploadInitIp: { max: e.RL_UPLOAD_INIT_IP_MAX, windowSeconds: e.RL_UPLOAD_INIT_WINDOW_SECONDS },
      blockBaseSeconds: e.RL_BLOCK_BASE_SECONDS,
      blockMaxSeconds: Math.max(e.RL_BLOCK_MAX_SECONDS, e.RL_BLOCK_BASE_SECONDS),
      strikeDecaySeconds: e.RL_STRIKE_DECAY_SECONDS,
      globalRequestsPerMinute: e.RL_GLOBAL_REQUESTS_PER_MINUTE,
    },
  };
}

/**
 * Injectable configuration object. Declaration merging exposes every field of
 * AppConfigValues directly (e.g. `config.maxFileSizeBytes`).
 */
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export interface AppConfig extends AppConfigValues {}
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export class AppConfig {
  constructor(values: AppConfigValues) {
    Object.assign(this, values);
  }
}
