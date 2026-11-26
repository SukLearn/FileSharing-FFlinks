import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BlobStorageService } from '../src/storage/blob-storage.service';
import { QuotaService } from '../src/storage/quota.service';
import { createTestApp, download, randomContent, sendAndComplete, signedIn, TestContext, UNIT, upload } from './helpers';

describe('Administration (e2e)', () => {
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

  const admin = () => signedIn(ctx, 'boss', { role: 'ADMIN', ip: '10.90.0.1' });
  const audits = (action: string) => ctx.prisma.adminAuditLog.findMany({ where: { action } });

  it('lists users with usage and shows account details including email', async () => {
    const { client: a } = await admin();
    const { client: alice } = await signedIn(ctx, 'alice');
    await upload(alice, { content: randomContent(3000) });
    const list = await a.get('/api/admin/users?sort=usage').expect(200);
    const row = list.body.items.find((u: { username: string }) => u.username === 'alice');
    expect(row.usedBytes).toBe(3000);
    expect(row.fileCount).toBe(1);
    const detail = await a.get(`/api/admin/users/${row.id}`).expect(200);
    expect(detail.body.user.email).toBe('alice@example.test');
    expect(detail.body.uploadHistory).toHaveLength(1);
  });

  it('bans and unbans with audit entries; cannot ban self or other admins', async () => {
    const { client: a, user: me } = await admin();
    const { user: alice } = await signedIn(ctx, 'alice');
    const { user: other } = await signedIn(ctx, 'boss2', { role: 'ADMIN' });
    await a.post(`/api/admin/users/${alice.id}/ban`).expect(200);
    await a.post(`/api/admin/users/${alice.id}/unban`).expect(200);
    expect(await audits('USER_BANNED')).toHaveLength(1);
    expect(await audits('USER_UNBANNED')).toHaveLength(1);
    expect((await a.post(`/api/admin/users/${me.id}/ban`)).status).toBe(409);
    expect((await a.post(`/api/admin/users/${other.id}/ban`)).status).toBe(409);
  });

  it('applies per-user limits and never allows exceeding global limits', async () => {
    const { client: a } = await admin();
    const { client: alice, user } = await signedIn(ctx, 'alice');
    const set = (body: object) => a.put(`/api/admin/users/${user.id}/limits`, body);
    const base = { maxFileSizeBytes: null, maxStorageBytes: null, maxFileCount: null, uploadsAllowed: true, allowedRetentions: ['FOREVER', 'HOUR_1', 'DAY_1', 'WEEK_1'] };

    expect((await set({ ...base, maxFileSizeBytes: 4 * UNIT })).status).toBe(422); // above global 3 units
    expect((await set({ ...base, maxStorageBytes: 11 * UNIT })).status).toBe(422); // above global quota

    await set({ ...base, maxFileSizeBytes: 1000 }).expect(200);
    const tooBig = await alice.post('/api/uploads', { filename: 'a', size: 1001, visibility: 'PUBLIC' });
    expect(tooBig.status).toBe(413);

    await set({ ...base, allowedRetentions: ['HOUR_1'] }).expect(200);
    const cfg = await alice.get('/api/config').expect(200);
    expect(cfg.body.retentionOptions).toEqual(['HOUR_1']);
    expect((await alice.post('/api/uploads', { filename: 'a', size: 10, visibility: 'PUBLIC', retention: 'FOREVER' })).status).toBe(422);

    await set({ ...base, maxFileCount: 1 }).expect(200);
    await upload(alice, { content: randomContent(10) });
    expect((await alice.post('/api/uploads', { filename: 'b', size: 10, visibility: 'PUBLIC' })).status).toBe(409);

    await set({ ...base, uploadsAllowed: false }).expect(200);
    const blocked = await alice.post('/api/uploads', { filename: 'c', size: 10, visibility: 'PUBLIC' });
    expect(blocked.status).toBe(403);
    expect((await audits('USER_LIMITS_CHANGED')).length).toBe(4);
  });

  it('deletes a user while retaining files under administrative ownership', async () => {
    const { client: a } = await admin();
    const { client: alice, user } = await signedIn(ctx, 'alice');
    const content = randomContent(500);
    const { file } = await upload(alice, { content, visibility: 'PUBLIC' });
    await a.delete(`/api/admin/users/${user.id}?files=retain`).expect(200);
    const row = await ctx.prisma.file.findUniqueOrThrow({ where: { publicId: file.publicId } });
    expect(row.ownership).toBe('ADMIN');
    expect(row.uploaderId).toBeNull();
    expect(row.uploaderDisplay).toBe('alice');
    expect(((await download(a, file.publicId)).body as Buffer).equals(content)).toBe(true);
    expect(await audits('USER_DELETED')).toHaveLength(1);
  });

  it('deletes a user together with their files', async () => {
    const { client: a } = await admin();
    const { client: alice, user } = await signedIn(ctx, 'alice');
    const { file } = await upload(alice, { content: randomContent(700) });
    await a.delete(`/api/admin/users/${user.id}?files=delete`).expect(200);
    const row = await ctx.prisma.file.findUniqueOrThrow({ where: { publicId: file.publicId } });
    expect(row.status).toBe('DELETED');
    expect(row.purgedAt).not.toBeNull();
    expect((await ctx.get(QuotaService).snapshot()).usedBytes).toBe(0);
  });

  it('filters and deletes files with an audit trail', async () => {
    const { client: a } = await admin();
    const { client: alice } = await signedIn(ctx, 'alice');
    const pub = (await upload(alice, { content: randomContent(10), visibility: 'PUBLIC' })).file;
    const priv = (await upload(alice, { content: randomContent(10), visibility: 'PRIVATE', retention: 'HOUR_1' })).file;
    const onlyPrivate = await a.get('/api/admin/files?visibility=private').expect(200);
    expect(onlyPrivate.body.items.map((f: { publicId: string }) => f.publicId)).toEqual([priv.publicId]);
    const expiring = await a.get('/api/admin/files?expiration=expiring').expect(200);
    expect(expiring.body.items).toHaveLength(1);
    await a.delete(`/api/admin/files/${pub.publicId}`).expect(204);
    expect((await ctx.prisma.file.findUniqueOrThrow({ where: { publicId: pub.publicId } })).status).toBe('DELETED');
    expect(await audits('FILE_DELETED')).toHaveLength(1);
  });

  describe('binary replacement', () => {
    it('replaces content atomically, preserves metadata and adjusts storage by the delta', async () => {
      const { client: a } = await admin();
      const { client: alice } = await signedIn(ctx, 'alice');
      const original = randomContent(UNIT / 2); // "500 MB"
      const { file } = await upload(alice, {
        filename: 'design.pdf',
        content: Buffer.concat([Buffer.from('%PDF-1.4\n'), original]).subarray(0, UNIT / 2),
        visibility: 'PRIVATE',
        retention: 'WEEK_1',
        description: 'v1 of the design',
      });
      const before = await ctx.prisma.file.findUniqueOrThrow({ where: { publicId: file.publicId } });
      const usedBefore = (await ctx.get(QuotaService).snapshot()).usedBytes;

      const replacement = randomContent(2 * UNIT); // "2 GB"
      const init = await a.post(`/api/admin/files/${file.publicId}/replacement`, { filename: 'new.bin', size: replacement.length });
      expect(init.status).toBe(201);
      // Only the growth is reserved.
      expect((await ctx.get(QuotaService).snapshot()).reservedBytes).toBe(2 * UNIT - UNIT / 2);
      await sendAndComplete(a, init.body, replacement);

      const after = await ctx.prisma.file.findUniqueOrThrow({ where: { publicId: file.publicId } });
      // Preserved metadata
      for (const key of ['id', 'publicId', 'originalFilename', 'mimeType', 'uploadedAt', 'uploaderId', 'uploaderDisplay', 'description', 'visibility', 'retention', 'expiresAt', 'sharingEnabled'] as const) {
        expect(after[key]).toEqual(before[key]);
      }
      expect(after.mimeType).toBe('application/pdf');
      // Updated binary facts
      expect(Number(after.sizeBytes)).toBe(2 * UNIT);
      expect(after.blobId).not.toBe(before.blobId);
      expect(after.replacementCount).toBe(1);
      expect(await ctx.prisma.file.count()).toBe(1); // no new upload record
      // +1.5 "GB"
      expect((await ctx.get(QuotaService).snapshot()).usedBytes - usedBefore).toBe(2 * UNIT - UNIT / 2);
      // Content served is the new binary; old blob removed.
      expect(((await download(alice, file.publicId)).body as Buffer).equals(replacement)).toBe(true);
      expect(existsSync(ctx.get(BlobStorageService).blobPath(before.blobId!))).toBe(false);

      const detail = await a.get(`/api/admin/files/${file.publicId}`).expect(200);
      expect(detail.body.storage.currentBinarySizeBytes).toBe(2 * UNIT);
      expect(detail.body.replacements[0]).toMatchObject({ previousSizeBytes: UNIT / 2, newSizeBytes: 2 * UNIT, admin: 'boss' });
      const log = await audits('FILE_REPLACED');
      expect(log).toHaveLength(1);
      expect(log[0].result).toBe('SUCCESS');
    });

    it('keeps the previous file when a replacement fails or exceeds the quota', async () => {
      const { client: a } = await admin();
      const { client: alice } = await signedIn(ctx, 'alice');
      const content = randomContent(1000);
      const { file } = await upload(alice, { content });
      // Fill the quota so a large replacement cannot fit.
      for (let i = 0; i < 3; i++) await upload(alice, { content: randomContent(3 * UNIT) });
      const tooBig = await a.post(`/api/admin/files/${file.publicId}/replacement`, { filename: 'x.bin', size: 2 * UNIT });
      expect(tooBig.status).toBe(507);

      // A replacement that is cancelled midway leaves the original intact.
      const init = (await a.post(`/api/admin/files/${file.publicId}/replacement`, { filename: 'x.bin', size: 500 })).body;
      await a.delete(`/api/uploads/${init.uploadId}`).set('x-upload-secret', init.uploadSecret).expect(204);
      expect(((await download(alice, file.publicId)).body as Buffer).equals(content)).toBe(true);
    });

    it('validates the replacement content independently', async () => {
      const { client: a } = await admin();
      const { client: alice } = await signedIn(ctx, 'alice');
      const { file } = await upload(alice, { content: randomContent(1000) });
      expect((await a.post(`/api/admin/files/${file.publicId}/replacement`, { filename: 'evil.exe', size: 10 })).status).toBe(422);
      expect((await alice.post(`/api/admin/files/${file.publicId}/replacement`, { filename: 'a.bin', size: 10 })).status).toBe(403);
    });
  });

  it('keeps the audit log append-only at the database level', async () => {
    const { client: a } = await admin();
    const { user } = await signedIn(ctx, 'alice');
    await a.post(`/api/admin/users/${user.id}/ban`).expect(200);
    const [entry] = await audits('USER_BANNED');
    await expect(ctx.prisma.adminAuditLog.update({ where: { id: entry.id }, data: { detail: 'tampered' } })).rejects.toThrow();
    await expect(ctx.prisma.adminAuditLog.delete({ where: { id: entry.id } })).rejects.toThrow();
    const page = await a.get('/api/admin/audit').expect(200);
    expect(page.body.items[0]).toMatchObject({ action: 'USER_BANNED', adminUsername: 'boss', result: 'SUCCESS' });
  });

  it('manages global settings without exceeding hard limits', async () => {
    const { client: a } = await admin();
    expect((await a.put('/api/admin/settings', { anonymousMaxFileSizeBytes: 4 * UNIT })).status).toBe(400);
    const ok = await a.put('/api/admin/settings', { anonymousUploadsEnabled: false, anonymousMaxFileSizeBytes: UNIT }).expect(200);
    expect(ok.body.anonymousUploadsEnabled).toBe(false);
    expect(await audits('SETTINGS_CHANGED')).toHaveLength(1);
  });

  it('reports storage inconsistencies before acting, and only quarantines orphans', async () => {
    const { client: a } = await admin();
    const { client: alice } = await signedIn(ctx, 'alice');
    const { file } = await upload(alice, { content: randomContent(1000) });
    const orphan = join(ctx.storageRoot, 'files', 'ab', 'cd');
    require('node:fs').mkdirSync(orphan, { recursive: true });
    writeFileSync(join(orphan, `${'ab'.repeat(16)}.enc`), 'stray');

    const report = await a.post('/api/admin/storage/reconcile').expect(200);
    expect(report.body.summary.orphanBinaries).toBe(1);
    expect(report.body.summary.missingBinaries).toBe(0);
    // The scan itself changed nothing.
    expect(existsSync(join(orphan, `${'ab'.repeat(16)}.enc`))).toBe(true);

    const action = await a.post('/api/admin/storage/reconcile/actions', { action: 'QUARANTINE_ORPHAN_BINARIES' }).expect(200);
    expect(action.body.affected).toBe(1);
    expect(action.body.report.summary.quarantinedOrphans).toBe(1);
    expect((await download(alice, file.publicId)).status).toBe(200); // valid file untouched
    expect(await audits('STORAGE_RECONCILE_ACTION')).toHaveLength(1);
  });

  it('shows the overview with storage, users and security statistics', async () => {
    const { client: a } = await admin();
    const { client: alice } = await signedIn(ctx, 'alice');
    await upload(alice, { content: randomContent(2048), visibility: 'PRIVATE' });
    const o = await a.get('/api/admin/overview').expect(200);
    expect(o.body.storage).toMatchObject({ quotaBytes: 10 * UNIT, usedBytes: 2048 });
    expect(o.body.files).toMatchObject({ total: 1, private: 1 });
    expect(o.body.users.total).toBe(2);
  });
});
