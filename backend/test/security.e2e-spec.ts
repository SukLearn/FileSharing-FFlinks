import { readFileSync, writeFileSync } from 'node:fs';
import request from 'supertest';
import { BlobStorageService } from '../src/storage/blob-storage.service';
import { HEADER_SIZE } from '../src/crypto/stream-cipher';
import { Client, createTestApp, download, randomContent, signedIn, TestContext, upload } from './helpers';

describe('Security controls (e2e)', () => {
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

  it('sets hardened security headers on API responses', async () => {
    const res = await request(ctx.server).get('/api/health');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    expect(res.headers['x-frame-options']).toBeDefined();
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['access-control-allow-origin']).toBeUndefined(); // no CORS
  });

  it('never serves uploaded HTML/SVG as active content', async () => {
    const { client } = await signedIn(ctx, 'alice');
    const html = Buffer.from('<!DOCTYPE html><html><body><script>alert(document.cookie)</script></body></html>');
    const { file } = await upload(client, { filename: 'page.html', content: html });
    const res = await download(client, file.publicId);
    expect(res.headers['content-type']).toBe('application/octet-stream');
    expect(res.headers['content-disposition']).toMatch(/^attachment;/);
    expect(res.headers['content-security-policy']).toContain('sandbox');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('stores XSS payloads in names/descriptions verbatim as data and keeps headers safe', async () => {
    const { client } = await signedIn(ctx, 'alice');
    const name = '"><img src=x onerror=alert(1)>.txt';
    const { file } = await upload(client, { filename: name, content: Buffer.from('hi'), description: '<script>alert(1)</script>' });
    const meta = await client.get(`/api/files/${file.publicId}`).expect(200);
    expect(meta.headers['content-type']).toContain('application/json');
    expect(meta.body.description).toBe('<script>alert(1)</script>');
    const dl = await download(client, file.publicId);
    expect(dl.headers['content-disposition']).not.toMatch(/[<>]/);
  });

  it('treats SQL injection attempts as plain data', async () => {
    const anon = await Client.create(ctx);
    expect((await anon.login("admin' OR '1'='1", "' OR 1=1 --")).status).toBe(401);
    expect((await anon.get("/api/files?sort=newest;DROP TABLE \"User\"")).status).toBe(400);
    expect((await anon.get("/api/files/' OR 1=1 --")).status).toBe(404);
    expect(await ctx.prisma.user.count()).toBe(0); // table intact (query works)
  });

  it('denies decryption to unauthorised users and aborts tampered downloads', async () => {
    const { client } = await signedIn(ctx, 'alice');
    const content = randomContent(200_000);
    const { file } = await upload(client, { content, visibility: 'PRIVATE' });
    const { client: eve } = await signedIn(ctx, 'eve', { ip: '10.66.0.1' });
    expect((await eve.get(`/api/files/${file.publicId}/download`)).status).toBe(404);

    // Tamper with the ciphertext on disk.
    const row = await ctx.prisma.file.findUniqueOrThrow({ where: { publicId: file.publicId } });
    const path = ctx.get(BlobStorageService).blobPath(row.blobId!);
    const blob = readFileSync(path);
    blob[HEADER_SIZE + 150_000] ^= 0xff;
    writeFileSync(path, blob);

    // Errors thrown by Node core come from another realm in Jest, so test the
    // shape rather than `instanceof Error`.
    const res = (await download(client, file.publicId).catch(() => ({ aborted: true }))) as {
      status?: number;
      body?: unknown;
      headers?: Record<string, string>;
    };
    // Never a complete corrupted file: an error status, an aborted socket or a short body.
    if (typeof res.status === 'number' && res.headers) {
      if (res.status === 200) {
        expect(Buffer.isBuffer(res.body) ? (res.body as Buffer).length : 0).toBeLessThan(content.length);
      } else {
        expect(res.status).toBe(500);
        expect(res.headers['content-disposition']).toBeUndefined();
      }
    }
    await new Promise((r) => setTimeout(r, 100));
    const after = await ctx.prisma.file.findUniqueOrThrow({ where: { publicId: file.publicId } });
    expect(after.status).toBe('QUARANTINED');
    expect(after.scanResult).toBe('INTEGRITY_FAILURE');
    expect(await ctx.prisma.securityEvent.count({ where: { type: 'INTEGRITY_FAILURE' } })).toBe(1);
    expect((await client.get(`/api/files/${file.publicId}/download`)).status).toBe(409);
  });

  it('rejects oversized JSON bodies and non-octet-stream chunks', async () => {
    const client = await Client.create(ctx);
    const huge = await client.post('/api/auth/login', { identifier: 'x'.repeat(100_000), password: 'y' });
    expect(huge.status).toBe(413);
    const init = (await client.post('/api/uploads', { filename: 'a', size: 10, visibility: 'PUBLIC' })).body;
    const wrongType = await client.agent
      .put(`/api/uploads/${init.uploadId}/chunks/0`)
      .set({ origin: 'http://localhost:8080', 'x-csrf-token': client.csrf, 'x-upload-secret': init.uploadSecret, 'content-type': 'application/json' })
      .send({ a: 1 });
    expect(wrongType.status).toBe(415);
  });

  it('returns generic errors without stack traces or internals', async () => {
    const res = await request(ctx.server).get('/api/does-not-exist');
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toMatch(/at \w+ \(|node_modules|\\src\\|\/src\//);
  });

  it('upload secrets and session tokens never appear in stored rows', async () => {
    const { client } = await signedIn(ctx, 'alice');
    const init = (await client.post('/api/uploads', { filename: 'a', size: 10, visibility: 'PUBLIC' })).body;
    const session = await ctx.prisma.uploadSession.findUniqueOrThrow({ where: { id: init.uploadId } });
    expect(session.secretHash).not.toBe(init.uploadSecret);
    const blob = await ctx.prisma.encryptedBlob.findUniqueOrThrow({ where: { id: session.blobId! } });
    expect(blob.wrappedDek.length).toBe(60); // nonce + wrapped 32-byte key + tag, never a raw key
  });
});
