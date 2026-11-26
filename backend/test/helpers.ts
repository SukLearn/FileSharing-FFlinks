import 'reflect-metadata';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { config as loadDotenv } from 'dotenv';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import type { Server } from 'node:http';
import { createApp } from '../src/app.factory';
import { AppConfig, loadConfig } from '../src/config/app-config';
import { PasswordHasher } from '../src/crypto/password-hasher.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { SecurityEventsService } from '../src/security/security-events.service';
import { SettingsService } from '../src/settings/settings.service';
import { UploadFinalizerService } from '../src/uploads/upload-finalizer.service';

/**
 * Scaled-down sizes so quota scenarios run in milliseconds:
 * 1 "GB" in the specification == 1 UNIT (256 KiB) in tests.
 * Global quota = 10 units, max file = 3 units, chunk = 128 KiB.
 */
export const UNIT = 256 * 1024;
export const CHUNK = 128 * 1024;
export const ORIGIN = 'http://localhost:8080';
export const PASSWORD = 'correct-horse-battery-staple';

export const TEST_ENV: Record<string, string> = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'error',
  APP_ORIGIN: ORIGIN,
  COOKIE_SECURE: 'false',
  TRUST_PROXY: 'loopback',
  WORKER_ENABLED: 'false',
  GLOBAL_QUOTA_BYTES: String(10 * UNIT),
  MAX_FILE_SIZE_BYTES: String(3 * UNIT),
  UPLOAD_CHUNK_SIZE_BYTES: String(CHUNK),
  MIN_FREE_DISK_BYTES: '0',
  DEFAULT_ANON_MAX_FILE_SIZE_BYTES: String(3 * UNIT),
  DEFAULT_ANON_TOTAL_STORAGE_BYTES: String(10 * UNIT),
  UPLOAD_MAX_ACTIVE_SESSIONS_PER_USER: '50',
  UPLOAD_MAX_ACTIVE_SESSIONS_PER_IP: '50',
  BOOTSTRAP_ADMIN_USERNAME: '',
  BOOTSTRAP_ADMIN_EMAIL: '',
  BOOTSTRAP_ADMIN_PASSWORD: '',
  CLAMAV_ENABLED: 'false',
  RL_PROBE_IP_MAX: '8',
  RL_PROBE_ACCOUNT_MAX: '8',
  RL_PROBE_WINDOW_SECONDS: '600',
  RL_LOGIN_IP_MAX: '6',
  RL_LOGIN_ACCOUNT_MAX: '3',
  RL_LOGIN_WINDOW_SECONDS: '900',
  RL_REGISTER_IP_MAX: '50',
  RL_ACCESS_CODE_IP_MAX: '4',
  RL_ACCESS_CODE_ACCOUNT_MAX: '3',
  RL_ACCESS_CODE_RESOURCE_MAX: '6',
  RL_ACCESS_CODE_WINDOW_SECONDS: '900',
  RL_GUEST_CODE_GLOBAL_MAX: '10',
  RL_UPLOAD_INIT_IP_MAX: '500',
  RL_BLOCK_BASE_SECONDS: '60',
  RL_BLOCK_MAX_SECONDS: '600',
  RL_GLOBAL_REQUESTS_PER_MINUTE: '100000',
};

export interface TestContext {
  app: NestExpressApplication;
  server: Server;
  config: AppConfig;
  prisma: PrismaService;
  storageRoot: string;
  finalizer: UploadFinalizerService;
  get<T>(type: new (...args: never[]) => T): T;
  reset(): Promise<void>;
  close(): Promise<void>;
}

const TABLES = [
  'User',
  'Session',
  'UserLimit',
  'File',
  'EncryptedBlob',
  'UploadSession',
  'UploadChunk',
  'StorageReservation',
  'FileShare',
  'ShareGrant',
  'FileReplacement',
  'AdminAuditLog',
  'SecurityEvent',
  'ApplicationSettings',
  'DownloadEvent',
  'RateLimitBucket',
];

export async function createTestApp(
  overrides: Record<string, string> = {},
  opts: { truncate?: boolean } = {},
): Promise<TestContext> {
  loadDotenv({ quiet: true });
  if (!process.env.TEST_DATABASE_URL) throw new Error('TEST_DATABASE_URL missing');
  const storageRoot = mkdtempSync(join(tmpdir(), 'fflinks-test-'));
  const config = new AppConfig(
    loadConfig({
      ...process.env,
      ...TEST_ENV,
      DATABASE_URL: process.env.TEST_DATABASE_URL,
      STORAGE_ROOT: storageRoot,
      ...overrides,
    }),
  );
  const prismaForReset = new PrismaService(config);
  await prismaForReset.$connect();
  if (opts.truncate !== false) await truncateAll(prismaForReset);

  const app = await createApp(config);
  await app.init();
  const prisma = app.get(PrismaService);
  const finalizer = app.get(UploadFinalizerService);

  const ctx: TestContext = {
    app,
    server: app.getHttpServer() as Server,
    config,
    prisma,
    storageRoot,
    finalizer,
    get: <T>(type: new (...args: never[]) => T) => app.get(type),
    reset: async () => {
      await finalizer.idle();
      await app.get(SecurityEventsService).flush();
      await truncateAll(prisma);
      for (const dir of ['files', 'tmp', 'orphaned']) {
        rmSync(join(storageRoot, dir), { recursive: true, force: true });
        mkdirSync(join(storageRoot, dir), { recursive: true });
      }
      const settings = app.get(SettingsService);
      settings.invalidate();
      await settings.onModuleInit();
    },
    close: async () => {
      await finalizer.idle();
      await app.get(SecurityEventsService).flush();
      await app.close();
      await prismaForReset.$disconnect();
      rmSync(storageRoot, { recursive: true, force: true });
    },
  };
  return ctx;
}

async function truncateAll(prisma: PrismaService): Promise<void> {
  await prisma.$executeRawUnsafe('ALTER TABLE "AdminAuditLog" DISABLE TRIGGER USER');
  try {
    await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${TABLES.map((t) => `"${t}"`).join(', ')} CASCADE`);
  } finally {
    await prisma.$executeRawUnsafe('ALTER TABLE "AdminAuditLog" ENABLE TRIGGER USER');
  }
  await prisma.applicationSettings.upsert({
    where: { id: 1 },
    create: { id: 1, anonymousMaxFileSizeBytes: BigInt(3 * UNIT), anonymousTotalStorageBytes: BigInt(10 * UNIT) },
    update: {},
  });
}

/** Browser-like client: cookie jar, CSRF header, Origin, simulated source IP. */
export class Client {
  readonly agent: ReturnType<typeof request.agent>;
  csrf = '';

  constructor(
    readonly ctx: TestContext,
    public ip = '10.10.0.1',
  ) {
    this.agent = request.agent(ctx.server);
  }

  static async create(ctx: TestContext, ip?: string): Promise<Client> {
    const c = new Client(ctx, ip);
    await c.refreshCsrf();
    return c;
  }

  private headers(): Record<string, string> {
    return { 'x-forwarded-for': this.ip, origin: ORIGIN };
  }

  async refreshCsrf(): Promise<void> {
    const res = await this.agent.get('/api/auth/csrf').set(this.headers());
    this.csrf = res.body.csrfToken;
  }

  get(url: string) {
    return this.agent.get(url).set(this.headers());
  }

  head(url: string) {
    return this.agent.head(url).set(this.headers());
  }

  post(url: string, body?: object) {
    const req = this.agent.post(url).set({ ...this.headers(), 'x-csrf-token': this.csrf });
    return body === undefined ? req : req.send(body);
  }

  patch(url: string, body: object) {
    return this.agent.patch(url).set({ ...this.headers(), 'x-csrf-token': this.csrf }).send(body);
  }

  put(url: string, body: object) {
    return this.agent.put(url).set({ ...this.headers(), 'x-csrf-token': this.csrf }).send(body);
  }

  delete(url: string) {
    return this.agent.delete(url).set({ ...this.headers(), 'x-csrf-token': this.csrf });
  }

  putChunk(uploadId: string, index: number, data: Buffer, secret: string, extra: Record<string, string> = {}) {
    return this.agent
      .put(`/api/uploads/${uploadId}/chunks/${index}`)
      .set({
        ...this.headers(),
        'x-csrf-token': this.csrf,
        'content-type': 'application/octet-stream',
        'x-upload-secret': secret,
        ...extra,
      })
      .send(data);
  }

  async login(identifier: string, password = PASSWORD) {
    const res = await this.post('/api/auth/login', { identifier, password });
    return res;
  }
}

export async function createUser(
  ctx: TestContext,
  username: string,
  opts: { role?: 'USER' | 'ADMIN'; password?: string } = {},
) {
  const hasher = ctx.get(PasswordHasher);
  return ctx.prisma.user.create({
    data: {
      username,
      email: `${username}@example.test`,
      passwordHash: await hasher.hashPassword(opts.password ?? PASSWORD),
      role: opts.role ?? 'USER',
    },
  });
}

/** Creates a user and returns a logged-in client for it. */
export async function signedIn(
  ctx: TestContext,
  username: string,
  opts: { role?: 'USER' | 'ADMIN'; ip?: string } = {},
): Promise<{ client: Client; user: Awaited<ReturnType<typeof createUser>> }> {
  const user = await createUser(ctx, username, { role: opts.role });
  const client = await Client.create(ctx, opts.ip);
  const res = await client.login(username);
  if (res.status !== 200) throw new Error(`login failed: ${res.status} ${JSON.stringify(res.body)}`);
  return { client, user };
}

export function randomContent(size: number): Buffer {
  return randomBytes(size);
}

export interface UploadOptions {
  filename?: string;
  content: Buffer;
  visibility?: 'PUBLIC' | 'PRIVATE';
  retention?: 'FOREVER' | 'HOUR_1' | 'DAY_1' | 'WEEK_1';
  description?: string;
}

/** Runs the complete chunked upload protocol and waits for finalisation. */
export async function upload(client: Client, opts: UploadOptions) {
  const init = await client.post('/api/uploads', {
    filename: opts.filename ?? 'data.bin',
    size: opts.content.length,
    visibility: opts.visibility ?? 'PUBLIC',
    retention: opts.retention,
    description: opts.description,
  });
  if (init.status !== 201) {
    throw new Error(`upload init failed: ${init.status} ${JSON.stringify(init.body)}`);
  }
  return sendAndComplete(client, init.body, opts.content);
}

export async function sendAndComplete(
  client: Client,
  init: { uploadId: string; uploadSecret: string; chunkSize: number; totalChunks: number },
  content: Buffer,
) {
  for (let i = 0; i < init.totalChunks; i++) {
    const part = content.subarray(i * init.chunkSize, (i + 1) * init.chunkSize);
    const res = await client.putChunk(init.uploadId, i, part, init.uploadSecret);
    if (res.status !== 200) throw new Error(`chunk ${i} failed: ${res.status} ${JSON.stringify(res.body)}`);
  }
  const complete = await client
    .post(`/api/uploads/${init.uploadId}/complete`)
    .set('x-upload-secret', init.uploadSecret);
  if (complete.status !== 202) throw new Error(`complete failed: ${complete.status} ${JSON.stringify(complete.body)}`);
  await client.ctx.finalizer.idle();
  const status = await client.get(`/api/uploads/${init.uploadId}`).set('x-upload-secret', init.uploadSecret);
  if (status.body.status !== 'COMPLETED') {
    throw new Error(`upload not completed: ${JSON.stringify(status.body)}`);
  }
  return { init, status: status.body, file: status.body.file as { publicId: string; sizeBytes: number } };
}

/** Downloads a file into a Buffer. */
export async function download(client: Client, publicId: string, headers: Record<string, string> = {}) {
  return client
    .get(`/api/files/${publicId}/download`)
    .set(headers)
    .buffer(true)
    .parse((res, cb) => {
      const parts: Buffer[] = [];
      res.on('data', (c: Buffer) => parts.push(c));
      res.on('end', () => cb(null, Buffer.concat(parts)));
      res.on('error', (err: Error) => cb(err, Buffer.concat(parts)));
    });
}
