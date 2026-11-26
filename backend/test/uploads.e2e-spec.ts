import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { QuotaService } from '../src/storage/quota.service';
import {
  CHUNK,
  Client,
  createTestApp,
  download,
  randomContent,
  sendAndComplete,
  signedIn,
  TestContext,
  UNIT,
  upload,
} from './helpers';

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

describe('Uploads (e2e)', () => {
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

  const usage = () => ctx.get(QuotaService).snapshot();

  it('uploads a multi-chunk file, encrypts it at rest and downloads it intact', async () => {
    const { client } = await signedIn(ctx, 'alice');
    const content = randomContent(2 * CHUNK + 12_345);
    const { file, init } = await upload(client, { filename: 'report.bin', content, description: 'quarterly' });
    expect(init.totalChunks).toBe(3);

    const res = await download(client, file.publicId);
    expect(res.status).toBe(200);
    expect((res.body as Buffer).equals(content)).toBe(true);
    expect(res.headers['content-disposition']).toContain('attachment');
    expect(res.headers['x-content-type-options']).toBe('nosniff');

    const row = await ctx.prisma.file.findUniqueOrThrow({ where: { publicId: file.publicId } });
    expect(row.sha256).toBe(createHash('sha256').update(content).digest('hex'));
    expect(Number(row.sizeBytes)).toBe(content.length);

    // On disk: one encrypted blob, starts with the FFLK header, contains no plaintext.
    const blobs = walk(join(ctx.storageRoot, 'files'));
    expect(blobs).toHaveLength(1);
    const raw = readFileSync(blobs[0]);
    expect(raw.subarray(0, 4).toString()).toBe('FFLK');
    expect(raw.includes(content.subarray(1000, 1064))).toBe(false);
    // No temporary data left behind.
    expect(readdirSync(join(ctx.storageRoot, 'tmp')).filter((n) => !n.startsWith('.'))).toHaveLength(0);
  });

  it('supports byte-range downloads and HEAD', async () => {
    const { client } = await signedIn(ctx, 'alice');
    const content = randomContent(CHUNK + 999);
    const { file } = await upload(client, { content });
    const res = await download(client, file.publicId, { range: 'bytes=70000-70099' });
    expect(res.status).toBe(206);
    expect(res.headers['content-range']).toBe(`bytes 70000-70099/${content.length}`);
    expect((res.body as Buffer).equals(content.subarray(70000, 70100))).toBe(true);

    const suffix = await download(client, file.publicId, { range: 'bytes=-10' });
    expect((suffix.body as Buffer).equals(content.subarray(content.length - 10))).toBe(true);

    const bad = await client.get(`/api/files/${file.publicId}/download`).set('range', `bytes=${content.length + 5}-`);
    expect(bad.status).toBe(416);

    const head = await client.head(`/api/files/${file.publicId}/download`);
    expect(head.status).toBe(200);
    expect(head.headers['content-length']).toBe(String(content.length));
  });

  it('rejects files above the 3 GB (scaled) per-file limit', async () => {
    const { client } = await signedIn(ctx, 'alice');
    const res = await client.post('/api/uploads', { filename: 'big.bin', size: 3 * UNIT + 1, visibility: 'PUBLIC' });
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe('FILE_TOO_LARGE');
    const ok = await client.post('/api/uploads', { filename: 'max.bin', size: 3 * UNIT, visibility: 'PUBLIC' });
    expect(ok.status).toBe(201);
  });

  describe('global 10 GB quota (scaled: 1 GB = 256 KiB)', () => {
    async function fillTo(units: number) {
      // Reserve space directly through the API in 3-unit steps, then commit by uploading.
      const { client } = await signedIn(ctx, 'filler');
      let remaining = units * UNIT;
      while (remaining > 0) {
        const size = Math.min(3 * UNIT, remaining);
        await upload(client, { content: randomContent(size) });
        remaining -= size;
      }
    }

    it('0 GB used + 3 GB upload -> allowed', async () => {
      const { client } = await signedIn(ctx, 'alice');
      const res = await client.post('/api/uploads', { filename: 'a', size: 3 * UNIT, visibility: 'PUBLIC' });
      expect(res.status).toBe(201);
    });

    it('7 GB used + 3 GB upload -> allowed', async () => {
      await fillTo(7);
      const { client } = await signedIn(ctx, 'alice');
      const res = await client.post('/api/uploads', { filename: 'a', size: 3 * UNIT, visibility: 'PUBLIC' });
      expect(res.status).toBe(201);
    });

    it('9 GB used + 1.2 GB upload -> rejected; 9 GB + 0.5 GB -> allowed', async () => {
      await fillTo(9);
      expect((await usage()).usedBytes).toBe(9 * UNIT);
      const { client } = await signedIn(ctx, 'alice');
      const rejected = await client.post('/api/uploads', { filename: 'a', size: Math.round(1.2 * UNIT), visibility: 'PUBLIC' });
      expect(rejected.status).toBe(507);
      expect(rejected.body.error.code).toBe('QUOTA_GLOBAL_EXCEEDED');
      const allowed = await client.post('/api/uploads', { filename: 'b', size: UNIT / 2, visibility: 'PUBLIC' });
      expect(allowed.status).toBe(201);
    });

    it('counts active reservations, so concurrent uploads cannot oversubscribe', async () => {
      const { client } = await signedIn(ctx, 'alice');
      const attempts = await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          client.post('/api/uploads', { filename: `c${i}`, size: 3 * UNIT, visibility: 'PUBLIC' }),
        ),
      );
      const ok = attempts.filter((r) => r.status === 201).length;
      expect(ok).toBe(3); // 3 x 3 units = 9 <= 10 < 12
      expect(attempts.filter((r) => r.status === 507)).toHaveLength(5);
      const snap = await usage();
      expect(snap.reservedBytes).toBe(9 * UNIT);
      expect(snap.usedBytes + snap.reservedBytes).toBeLessThanOrEqual(snap.quotaBytes);
    });
  });

  it('enforces per-user storage limits', async () => {
    const { client, user } = await signedIn(ctx, 'alice');
    await ctx.prisma.userLimit.create({ data: { userId: user.id, maxStorageBytes: BigInt(2 * UNIT) } });
    await upload(client, { content: randomContent(UNIT + 100) });
    const res = await client.post('/api/uploads', { filename: 'x', size: UNIT, visibility: 'PUBLIC' });
    expect(res.status).toBe(507);
    expect(res.body.error.code).toBe('QUOTA_USER_EXCEEDED');
  });

  it('releases the reservation and temp data when an upload is cancelled', async () => {
    const { client } = await signedIn(ctx, 'alice');
    const init = await client.post('/api/uploads', { filename: 'c.bin', size: 2 * CHUNK, visibility: 'PUBLIC' });
    const { uploadId, uploadSecret } = init.body;
    await client.putChunk(uploadId, 0, randomContent(CHUNK), uploadSecret).expect(200);
    expect((await usage()).reservedBytes).toBe(2 * CHUNK);

    await client.delete(`/api/uploads/${uploadId}`).set('x-upload-secret', uploadSecret).expect(204);
    expect((await usage()).reservedBytes).toBe(0);
    const session = await ctx.prisma.uploadSession.findUniqueOrThrow({ where: { id: uploadId } });
    expect(session.status).toBe('CANCELLED');
    expect(readdirSync(join(ctx.storageRoot, 'tmp'))).not.toContain(uploadId);
    expect(await ctx.prisma.encryptedBlob.count()).toBe(0);
    // Further chunks are refused.
    const late = await client.putChunk(uploadId, 1, randomContent(CHUNK), uploadSecret);
    expect(late.status).toBe(409);
  });

  it('recovers interrupted uploads: lists received chunks and resumes', async () => {
    const { client } = await signedIn(ctx, 'alice');
    const content = randomContent(3 * CHUNK);
    const init = (await client.post('/api/uploads', { filename: 'r.bin', size: content.length, visibility: 'PUBLIC' })).body;
    await client.putChunk(init.uploadId, 0, content.subarray(0, CHUNK), init.uploadSecret).expect(200);
    await client.putChunk(init.uploadId, 2, content.subarray(2 * CHUNK), init.uploadSecret).expect(200);

    // A truncated chunk body (connection dropped mid-way) is rejected and not stored.
    const partial = await client.putChunk(init.uploadId, 1, content.subarray(CHUNK, CHUNK + 1000), init.uploadSecret);
    expect(partial.status).toBe(400);

    const early = await client.post(`/api/uploads/${init.uploadId}/complete`).set('x-upload-secret', init.uploadSecret);
    expect(early.status).toBe(409);
    expect(early.body.error.missingChunks).toEqual([1]);

    const status = await client.get(`/api/uploads/${init.uploadId}`).set('x-upload-secret', init.uploadSecret);
    expect(status.body.receivedChunks).toEqual([0, 2]);

    await client.putChunk(init.uploadId, 1, content.subarray(CHUNK, 2 * CHUNK), init.uploadSecret).expect(200);
    const duplicate = await client.putChunk(init.uploadId, 1, content.subarray(CHUNK, 2 * CHUNK), init.uploadSecret);
    expect(duplicate.body.duplicate).toBe(true);
    await client.post(`/api/uploads/${init.uploadId}/complete`).set('x-upload-secret', init.uploadSecret).expect(202);
    await ctx.finalizer.idle();
    const done = await client.get(`/api/uploads/${init.uploadId}`).set('x-upload-secret', init.uploadSecret);
    expect(done.body.status).toBe('COMPLETED');
    expect(((await download(client, done.body.file.publicId)).body as Buffer).equals(content)).toBe(true);
  });

  it('verifies the actual number of received bytes and checksums', async () => {
    const { client } = await signedIn(ctx, 'alice');
    const init = (await client.post('/api/uploads', { filename: 'v.bin', size: CHUNK, visibility: 'PUBLIC' })).body;
    const tooMuch = await client.putChunk(init.uploadId, 0, randomContent(CHUNK + 1), init.uploadSecret);
    expect(tooMuch.status).toBe(400); // Content-Length mismatch rejected before reading
    const data = randomContent(CHUNK);
    const wrongSum = await client.putChunk(init.uploadId, 0, data, init.uploadSecret, { 'x-chunk-sha256': 'a'.repeat(64) });
    expect(wrongSum.status).toBe(400);
    expect(wrongSum.body.error.code).toBe('CHUNK_CHECKSUM_MISMATCH');
    const sum = createHash('sha256').update(data).digest('hex');
    await client.putChunk(init.uploadId, 0, data, init.uploadSecret, { 'x-chunk-sha256': sum }).expect(200);
    const outOfRange = await client.putChunk(init.uploadId, 5, data, init.uploadSecret);
    expect(outOfRange.status).toBe(400);
  });

  it('detects MIME type from content, ignoring the claimed extension', async () => {
    const { client } = await signedIn(ctx, 'alice');
    const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), randomContent(5000)]);
    const { file } = await upload(client, { filename: 'holiday.png', content: pdf });
    const meta = await client.get(`/api/files/${file.publicId}`);
    expect(meta.body.mimeType).toBe('application/pdf');
    expect(meta.body.filename).toBe('holiday.png');
  });

  it('rejects executable content even with a harmless name, and frees capacity', async () => {
    const { client } = await signedIn(ctx, 'alice');
    const exe = Buffer.alloc(4096);
    exe.write('MZ', 0, 'latin1');
    exe.writeUInt32LE(0x80, 0x3c);
    exe.write('PE\0\0', 0x80, 'latin1');
    const init = (await client.post('/api/uploads', { filename: 'cat.jpg', size: exe.length, visibility: 'PUBLIC' })).body;
    const res = await client.putChunk(init.uploadId, 0, exe, init.uploadSecret);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('EXECUTABLE_REJECTED');
    expect((await usage()).reservedBytes).toBe(0);
    expect((await ctx.prisma.uploadSession.findUniqueOrThrow({ where: { id: init.uploadId } })).status).toBe('REJECTED');
  });

  it.each([
    ['setup.exe', 'EXTENSION_BLOCKED'],
    ['invoice.pdf.exe', 'DOUBLE_EXTENSION_REJECTED'],
    ['run.bat', 'EXTENSION_BLOCKED'],
  ])('rejects dangerous filename %s', async (filename, code) => {
    const { client } = await signedIn(ctx, 'alice');
    const res = await client.post('/api/uploads', { filename, size: 100, visibility: 'PUBLIC' });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe(code);
  });

  it('rejects null bytes and neutralises traversal in filenames', async () => {
    const { client } = await signedIn(ctx, 'alice');
    const nul = await client.post('/api/uploads', { filename: 'a.txt\u0000.exe', size: 10, visibility: 'PUBLIC' });
    expect(nul.status).toBe(422);
    const { file } = await upload(client, { filename: '../../../etc/passwd', content: Buffer.from('root:x:0:0') });
    const meta = await client.get(`/api/files/${file.publicId}`);
    expect(meta.body.filename).toBe('passwd');
    // Nothing was written outside the storage tree.
    expect(walk(join(ctx.storageRoot, 'files')).every((p) => p.endsWith('.enc'))).toBe(true);
  });

  it('binds upload sessions to their secret and their account', async () => {
    const { client: alice } = await signedIn(ctx, 'alice');
    const { client: bob } = await signedIn(ctx, 'bob', { ip: '10.10.0.2' });
    const init = (await alice.post('/api/uploads', { filename: 'x', size: 100, visibility: 'PUBLIC' })).body;
    const wrongSecret = await alice.putChunk(init.uploadId, 0, randomContent(100), 'A'.repeat(43));
    expect(wrongSecret.status).toBe(404);
    const otherUser = await bob.putChunk(init.uploadId, 0, randomContent(100), init.uploadSecret);
    expect(otherUser.status).toBe(404);
    const noSecret = await alice.get(`/api/uploads/${init.uploadId}`);
    expect(noSecret.status).toBe(404);
  });

  it('allows anonymous uploads and returns one-time share credentials for private ones', async () => {
    const anon = await Client.create(ctx, '10.20.0.1');
    const content = randomContent(1000);
    const init = await anon.post('/api/uploads', { filename: 'anon.txt', size: content.length, visibility: 'PRIVATE' });
    expect(init.status).toBe(201);
    expect(init.body.retention).toBe('DAY_1');
    expect(init.body.anonymousShare.linkToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(init.body.anonymousShare.accessCode).toMatch(/^[A-Z0-9]{6}$/);
    const { file } = await sendAndComplete(anon, init.body, content);
    const row = await ctx.prisma.file.findUniqueOrThrow({ where: { publicId: file.publicId } });
    expect(row.ownership).toBe('ANONYMOUS');
    expect(row.uploaderId).toBeNull();
    expect(row.sharingEnabled).toBe(true);
    // Credentials are stored hashed only.
    const shares = await ctx.prisma.fileShare.findMany({ where: { fileId: row.id } });
    expect(shares).toHaveLength(2);
    for (const s of shares) {
      expect(JSON.stringify(s)).not.toContain(init.body.anonymousShare.linkToken);
      expect(JSON.stringify(s)).not.toContain(init.body.anonymousShare.accessCode);
    }
    // The anonymous uploader gains no owner privileges.
    expect((await anon.get(`/api/files/${file.publicId}`)).status).toBe(404);
  });

  it('limits concurrently active uploads per account (resource exhaustion)', async () => {
    const local = await createTestApp({ UPLOAD_MAX_ACTIVE_SESSIONS_PER_USER: '2' });
    try {
      const { client } = await signedIn(local, 'alice');
      await client.post('/api/uploads', { filename: 'a', size: 10, visibility: 'PUBLIC' }).expect(201);
      await client.post('/api/uploads', { filename: 'b', size: 10, visibility: 'PUBLIC' }).expect(201);
      const third = await client.post('/api/uploads', { filename: 'c', size: 10, visibility: 'PUBLIC' });
      expect(third.status).toBe(429);
      expect(third.body.error.code).toBe('TOO_MANY_ACTIVE_UPLOADS');
    } finally {
      await local.close();
    }
  });
});
