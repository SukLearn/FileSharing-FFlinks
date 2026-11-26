import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { BlobStorageService } from '../src/storage/blob-storage.service';
import { QuotaService } from '../src/storage/quota.service';
import { MaintenanceService } from '../src/worker/maintenance.service';
import { Client, createTestApp, download, randomContent, sendAndComplete, signedIn, TestContext, upload } from './helpers';

const HOUR = 3_600_000;

describe('Retention & expiration (e2e)', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(async () => {
    await ctx.close();
  });
  beforeEach(async () => {
    await ctx.reset();
  });

  const fileRow = (publicId: string) => ctx.prisma.file.findUniqueOrThrow({ where: { publicId } });

  it.each([
    ['HOUR_1', HOUR],
    ['DAY_1', 24 * HOUR],
    ['WEEK_1', 7 * 24 * HOUR],
  ] as const)('%s expires exactly that long after upload completion', async (retention, ms) => {
    const { client } = await signedIn(ctx, 'alice');
    const content = randomContent(1000);
    const init = (await client.post('/api/uploads', { filename: 'f', size: content.length, visibility: 'PUBLIC', retention })).body;
    await new Promise((r) => setTimeout(r, 300)); // completion happens later than init
    const { file } = await sendAndComplete(client, init, content);
    const row = await fileRow(file.publicId);
    expect(row.retention).toBe(retention);
    expect(row.expiresAt!.getTime() - row.uploadedAt.getTime()).toBe(ms);
    const session = await ctx.prisma.uploadSession.findUniqueOrThrow({ where: { id: init.uploadId } });
    expect(row.uploadedAt.getTime()).toBeGreaterThanOrEqual(session.createdAt.getTime() + 250);
  });

  it('"until manually deleted" never expires automatically', async () => {
    const { client } = await signedIn(ctx, 'alice');
    const { file } = await upload(client, { content: randomContent(100), retention: 'FOREVER' });
    expect((await fileRow(file.publicId)).expiresAt).toBeNull();
    await ctx.get(MaintenanceService).runOnce();
    expect((await fileRow(file.publicId)).status).toBe('AVAILABLE');
    expect((await download(client, file.publicId)).status).toBe(200);
  });

  describe('anonymous uploads', () => {
    it('default to 24 hours', async () => {
      const anon = await Client.create(ctx, '10.80.0.1');
      const content = randomContent(100);
      const init = (await anon.post('/api/uploads', { filename: 'a', size: content.length, visibility: 'PRIVATE' })).body;
      const { file } = await sendAndComplete(anon, init, content);
      const row = await fileRow(file.publicId);
      expect(row.retention).toBe('DAY_1');
      expect(row.expiresAt!.getTime() - row.uploadedAt.getTime()).toBe(24 * HOUR);
    });

    it('may shorten to one hour', async () => {
      const anon = await Client.create(ctx, '10.80.0.1');
      const content = randomContent(100);
      const init = (
        await anon.post('/api/uploads', { filename: 'a', size: content.length, visibility: 'PRIVATE', retention: 'HOUR_1' })
      ).body;
      const { file } = await sendAndComplete(anon, init, content);
      expect((await fileRow(file.publicId)).expiresAt!.getTime() - (await fileRow(file.publicId)).uploadedAt.getTime()).toBe(HOUR);
    });

    it.each(['FOREVER', 'WEEK_1'])('cannot extend beyond 24 hours (%s rejected server-side)', async (retention) => {
      const anon = await Client.create(ctx, '10.80.0.1');
      for (const visibility of ['PRIVATE', 'PUBLIC']) {
        const res = await anon.post('/api/uploads', { filename: 'a', size: 10, visibility, retention });
        expect(res.status).toBe(422);
        expect(res.body.error.code).toBe('RETENTION_NOT_ALLOWED');
      }
    });

    it('cannot be extended through a modified request after upload either (database constraint)', async () => {
      const anon = await Client.create(ctx, '10.80.0.1');
      const content = randomContent(100);
      const init = (await anon.post('/api/uploads', { filename: 'a', size: content.length, visibility: 'PUBLIC' })).body;
      const { file } = await sendAndComplete(anon, init, content);
      await expect(
        ctx.prisma.file.update({ where: { publicId: file.publicId }, data: { retention: 'FOREVER', expiresAt: null } }),
      ).rejects.toThrow();
    });
  });

  it('expired files stop downloading, are purged and release storage + key material', async () => {
    const { client } = await signedIn(ctx, 'alice');
    const content = randomContent(5000);
    const { file } = await upload(client, { content, retention: 'HOUR_1' });
    const quota = ctx.get(QuotaService);
    expect((await quota.snapshot()).usedBytes).toBe(5000);
    const row = await fileRow(file.publicId);
    const blobPath = ctx.get(BlobStorageService).blobPath(row.blobId!);
    expect(existsSync(blobPath)).toBe(true);

    // Time passes: the deadline is now in the past.
    await ctx.prisma.file.update({ where: { id: row.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    // Downloads are refused immediately, even before the worker runs.
    expect((await download(client, file.publicId)).status).toBe(409);
    const anon = await Client.create(ctx, '10.81.0.1');
    expect((await anon.get(`/api/files/${file.publicId}/download`)).status).toBe(404);

    const report = await ctx.get(MaintenanceService).runOnce();
    expect(report.expiredFiles).toBe(1);
    expect(report.purgedFiles).toBe(1);
    const after = await fileRow(file.publicId);
    expect(after.status).toBe('EXPIRED');
    expect(after.purgedAt).not.toBeNull();
    expect(after.blobId).toBeNull();
    expect(existsSync(blobPath)).toBe(false);
    expect(await ctx.prisma.encryptedBlob.count({ where: { id: row.blobId! } })).toBe(0);
    expect((await quota.snapshot()).usedBytes).toBe(0);
  });

  it('never purges valid files and survives a storage outage without deleting anything', async () => {
    const { client } = await signedIn(ctx, 'alice');
    const valid = (await upload(client, { content: randomContent(100), retention: 'WEEK_1' })).file;
    const doomed = (await upload(client, { content: randomContent(100), retention: 'HOUR_1' })).file;
    await ctx.prisma.file.update({ where: { publicId: doomed.publicId }, data: { expiresAt: new Date(Date.now() - 1) } });

    const storage = ctx.get(BlobStorageService);
    const original = storage.deleteBlob.bind(storage);
    storage.deleteBlob = async () => {
      throw Object.assign(new Error('EIO: simulated disk failure'), { code: 'EIO' });
    };
    try {
      await ctx.get(MaintenanceService).runOnce();
    } finally {
      storage.deleteBlob = original;
    }
    const d = await fileRow(doomed.publicId);
    expect(d.status).toBe('EXPIRED');
    expect(d.purgedAt).toBeNull(); // will be retried, storage still accounted
    expect((await fileRow(valid.publicId)).status).toBe('AVAILABLE');

    await ctx.get(MaintenanceService).runOnce();
    expect((await fileRow(doomed.publicId)).purgedAt).not.toBeNull();
    expect((await fileRow(valid.publicId)).status).toBe('AVAILABLE');
    expect((await download(client, valid.publicId)).status).toBe(200);
  });

  it('expires abandoned upload sessions and releases their reservations', async () => {
    const { client } = await signedIn(ctx, 'alice');
    const init = (await client.post('/api/uploads', { filename: 'x', size: 50_000, visibility: 'PUBLIC' })).body;
    await client.putChunk(init.uploadId, 0, randomContent(50_000), init.uploadSecret).expect(200);
    expect((await ctx.get(QuotaService).snapshot()).reservedBytes).toBe(50_000);
    await ctx.prisma.uploadSession.update({ where: { id: init.uploadId }, data: { expiresAt: new Date(Date.now() - 1) } });

    const report = await ctx.get(MaintenanceService).runOnce();
    expect(report.expiredUploads).toBe(1);
    expect((await ctx.get(QuotaService).snapshot()).reservedBytes).toBe(0);
    expect(readdirSync(join(ctx.storageRoot, 'tmp'))).not.toContain(init.uploadId);
  });

  it('owner deletion removes the binary and releases storage immediately', async () => {
    const { client } = await signedIn(ctx, 'alice');
    const { file } = await upload(client, { content: randomContent(4000) });
    await client.delete(`/api/files/${file.publicId}`).expect(204);
    const row = await fileRow(file.publicId);
    expect(row.status).toBe('DELETED');
    expect(row.purgedAt).not.toBeNull();
    expect((await ctx.get(QuotaService).snapshot()).usedBytes).toBe(0);
    expect((await client.get(`/api/files/${file.publicId}/download`)).status).toBe(409);
  });
});
