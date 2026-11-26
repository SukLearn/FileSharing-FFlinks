import { Client, createTestApp, download, randomContent, sendAndComplete, signedIn, TestContext, upload } from './helpers';

describe('Visibility & sharing (e2e)', () => {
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

  async function privateFile() {
    const owner = await signedIn(ctx, 'owner', { ip: '10.1.0.1' });
    const content = randomContent(5000);
    const { file } = await upload(owner.client, { content, visibility: 'PRIVATE', description: 'secret plans' });
    return { owner, content, publicId: file.publicId };
  }

  it('serves public files to anonymous visitors and lists them publicly', async () => {
    const { client } = await signedIn(ctx, 'owner');
    const content = randomContent(3000);
    const { file } = await upload(client, { content, visibility: 'PUBLIC' });
    const anon = await Client.create(ctx, '10.5.0.1');
    const meta = await anon.get(`/api/files/${file.publicId}`).expect(200);
    expect(meta.body.uploader).toBe('owner');
    expect(JSON.stringify(meta.body)).not.toContain('@example.test');
    expect(meta.body).not.toHaveProperty('id');
    expect(meta.body).not.toHaveProperty('blobId');
    expect(((await download(anon, file.publicId)).body as Buffer).equals(content)).toBe(true);
    const list = await anon.get('/api/files').expect(200);
    expect(list.body.items.map((i: { publicId: string }) => i.publicId)).toContain(file.publicId);
  });

  it('hides private files from anonymous users, listings and other accounts', async () => {
    const { publicId } = await privateFile();
    const anon = await Client.create(ctx, '10.5.0.1');
    expect((await anon.get(`/api/files/${publicId}`)).status).toBe(404);
    expect((await anon.get(`/api/files/${publicId}/download`)).status).toBe(404);
    const list = await anon.get('/api/files');
    expect(list.body.items).toHaveLength(0);

    const { client: mallory } = await signedIn(ctx, 'mallory', { ip: '10.6.0.1' });
    expect((await mallory.get(`/api/files/${publicId}`)).status).toBe(404);
    expect((await mallory.get(`/api/files/${publicId}/download`)).status).toBe(404);
    expect((await mallory.get(`/api/files/${publicId}/shares`)).status).toBe(404);
    expect((await mallory.delete(`/api/files/${publicId}`)).status).toBe(404);
    expect((await mallory.patch(`/api/files/${publicId}`, { visibility: 'PUBLIC' })).status).toBe(404);
  });

  it('returns byte-identical responses for private and non-existent files (no metadata leak)', async () => {
    const { publicId } = await privateFile();
    const { client: mallory } = await signedIn(ctx, 'mallory', { ip: '10.6.0.1' });
    const existing = await mallory.get(`/api/files/${publicId}`);
    const missing = await mallory.get(`/api/files/${'Z'.repeat(22)}`);
    expect(existing.status).toBe(missing.status);
    expect(existing.text).toBe(missing.text);
    expect(existing.text).not.toContain('secret plans');
  });

  it('lets the owner and administrators access private files', async () => {
    const { owner, content, publicId } = await privateFile();
    expect(((await download(owner.client, publicId)).body as Buffer).equals(content)).toBe(true);
    const { client: admin } = await signedIn(ctx, 'root1', { role: 'ADMIN', ip: '10.9.0.1' });
    const meta = await admin.get(`/api/files/${publicId}`).expect(200);
    expect(meta.body.canManage).toBe(true);
    expect(((await download(admin, publicId)).body as Buffer).equals(content)).toBe(true);
  });

  describe('share links', () => {
    it('requires authentication plus the link, then grants access', async () => {
      const { owner, content, publicId } = await privateFile();
      const share = await owner.client.post(`/api/files/${publicId}/shares`, { type: 'LINK' }).expect(201);
      const token: string = share.body.linkToken;
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);

      // Stored only as a hash.
      const row = await ctx.prisma.fileShare.findUniqueOrThrow({ where: { id: share.body.share.id } });
      expect(row.tokenHash).not.toBe(token);
      expect(row.tokenHash).toHaveLength(64);

      const anon = await Client.create(ctx, '10.5.0.1');
      const anonRedeem = await anon.post('/api/shares/redeem', { token });
      expect(anonRedeem.status).toBe(401);
      expect(anonRedeem.body.error.code).toBe('SIGN_IN_REQUIRED');

      const { client: bob } = await signedIn(ctx, 'bob', { ip: '10.7.0.1' });
      expect((await bob.get(`/api/files/${publicId}`)).status).toBe(404); // URL alone is not enough
      const redeemed = await bob.post('/api/shares/redeem', { token }).expect(200);
      expect(redeemed.body.publicId).toBe(publicId);
      expect(((await download(bob, publicId)).body as Buffer).equals(content)).toBe(true);
      const shared = await bob.get('/api/me/shared').expect(200);
      expect(shared.body.items[0].publicId).toBe(publicId);

      // A different account without the link still has no access.
      const { client: carol } = await signedIn(ctx, 'carol', { ip: '10.7.0.2' });
      expect((await download(carol, publicId)).status).toBe(404);
    });

    it('rejects invalid tokens and immediately invalidates revoked links', async () => {
      const { owner, publicId } = await privateFile();
      const share = (await owner.client.post(`/api/files/${publicId}/shares`, { type: 'LINK' })).body;
      const { client: bob } = await signedIn(ctx, 'bob', { ip: '10.7.0.1' });
      expect((await bob.post('/api/shares/redeem', { token: 'x'.repeat(43) })).status).toBe(404);
      expect((await bob.post('/api/shares/redeem', { token: 'short' })).status).toBe(404);

      await bob.post('/api/shares/redeem', { token: share.linkToken }).expect(200);
      expect((await download(bob, publicId)).status).toBe(200);
      await owner.client.delete(`/api/shares/${share.share.id}`).expect(204);
      expect((await download(bob, publicId)).status).toBe(404);
      expect((await bob.post('/api/shares/redeem', { token: share.linkToken })).status).toBe(404);
    });

    it('allows revoking one recipient without affecting others', async () => {
      const { owner, publicId } = await privateFile();
      const share = (await owner.client.post(`/api/files/${publicId}/shares`, { type: 'LINK' })).body;
      const { client: bob } = await signedIn(ctx, 'bob', { ip: '10.7.0.1' });
      const { client: carol } = await signedIn(ctx, 'carol', { ip: '10.7.0.2' });
      await bob.post('/api/shares/redeem', { token: share.linkToken }).expect(200);
      await carol.post('/api/shares/redeem', { token: share.linkToken }).expect(200);

      const list = await owner.client.get(`/api/files/${publicId}/shares`).expect(200);
      const bobGrant = list.body.shares[0].grants.find((g: { username: string }) => g.username === 'bob');
      await owner.client.delete(`/api/grants/${bobGrant.id}`).expect(204);

      expect((await download(bob, publicId)).status).toBe(404);
      expect((await download(carol, publicId)).status).toBe(200);
      // Re-using the same link does not restore an individually revoked grant.
      expect((await bob.post('/api/shares/redeem', { token: share.linkToken })).status).toBe(404);
    });

    it('suspends all grants when the owner disables sharing', async () => {
      const { owner, publicId } = await privateFile();
      const share = (await owner.client.post(`/api/files/${publicId}/shares`, { type: 'LINK' })).body;
      const { client: bob } = await signedIn(ctx, 'bob', { ip: '10.7.0.1' });
      await bob.post('/api/shares/redeem', { token: share.linkToken }).expect(200);
      await owner.client.patch(`/api/files/${publicId}`, { sharingEnabled: false }).expect(200);
      expect((await download(bob, publicId)).status).toBe(404);
      await owner.client.patch(`/api/files/${publicId}`, { sharingEnabled: true }).expect(200);
      expect((await download(bob, publicId)).status).toBe(200);
    });
  });

  describe('six-character access codes', () => {
    it('grants access with the right code and rejects wrong ones generically', async () => {
      const { owner, content, publicId } = await privateFile();
      const created = await owner.client.post(`/api/files/${publicId}/shares`, { type: 'PASSWORD' }).expect(201);
      const code: string = created.body.accessCode;
      expect(code).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);
      const row = await ctx.prisma.fileShare.findUniqueOrThrow({ where: { id: created.body.share.id } });
      expect(row.passwordHash).toMatch(/^\$argon2id\$/);

      // Codes created by registered owners never work without an account
      // (generic answer, identical to a wrong code).
      const anon = await Client.create(ctx, '10.5.0.1');
      expect((await anon.post(`/api/files/${publicId}/unlock`, { code })).status).toBe(403);

      const { client: bob } = await signedIn(ctx, 'bob', { ip: '10.7.0.1' });
      const wrong = await bob.post(`/api/files/${publicId}/unlock`, { code: code === 'AAAAAA' ? 'BBBBBB' : 'AAAAAA' });
      const ghost = await bob.post(`/api/files/${'Q'.repeat(22)}/unlock`, { code });
      expect(wrong.status).toBe(403);
      expect(ghost.status).toBe(403);
      expect(wrong.body).toEqual(ghost.body);

      const ok = await bob.post(`/api/files/${publicId}/unlock`, { code: code.toLowerCase() }).expect(200);
      expect(ok.body.canDownload).toBe(true);
      expect(((await download(bob, publicId)).body as Buffer).equals(content)).toBe(true);
    });

    it('stops working once revoked', async () => {
      const { owner, publicId } = await privateFile();
      const created = (await owner.client.post(`/api/files/${publicId}/shares`, { type: 'PASSWORD' })).body;
      await owner.client.delete(`/api/shares/${created.share.id}`).expect(204);
      const { client: bob } = await signedIn(ctx, 'bob', { ip: '10.7.0.1' });
      expect((await bob.post(`/api/files/${publicId}/unlock`, { code: created.accessCode })).status).toBe(403);
    });

    it('is not offered for public files', async () => {
      const { client } = await signedIn(ctx, 'owner');
      const { file } = await upload(client, { content: randomContent(10), visibility: 'PUBLIC' });
      const res = await client.post(`/api/files/${file.publicId}/shares`, { type: 'PASSWORD' });
      expect(res.status).toBe(409);
    });
  });

  it('anonymous private uploads are shareable via their one-time link and code', async () => {
    const anon = await Client.create(ctx, '10.20.0.1');
    const content = randomContent(2000);
    const init = (await anon.post('/api/uploads', { filename: 'a.txt', size: content.length, visibility: 'PRIVATE' })).body;
    const { file } = await sendAndComplete(anon, init, content);

    const { client: bob } = await signedIn(ctx, 'bob', { ip: '10.7.0.1' });
    await bob.post('/api/shares/redeem', { token: init.anonymousShare.linkToken }).expect(200);
    expect(((await download(bob, file.publicId)).body as Buffer).equals(content)).toBe(true);

    const { client: carol } = await signedIn(ctx, 'carol', { ip: '10.7.0.2' });
    await carol.post(`/api/files/${file.publicId}/unlock`, { code: init.anonymousShare.accessCode }).expect(200);
    expect((await download(carol, file.publicId)).status).toBe(200);
    // Nobody but administrators can manage an anonymous file.
    expect((await carol.delete(`/api/files/${file.publicId}`)).status).toBe(404);
  });
});
