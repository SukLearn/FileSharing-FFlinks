import request from 'supertest';
import { Client, createTestApp, createUser, ORIGIN, PASSWORD, randomContent, signedIn, TestContext, upload } from './helpers';

describe('Authentication & authorization (e2e)', () => {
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

  it('registers, stores an Argon2id hash, and starts a session', async () => {
    const client = await Client.create(ctx);
    const res = await client.post('/api/auth/register', { username: 'NewUser', email: 'New@Example.test', password: PASSWORD });
    expect(res.status).toBe(201);
    expect(res.body.user).toMatchObject({ username: 'newuser', email: 'new@example.test', role: 'USER' });
    const cookie = res.headers['set-cookie'] as unknown as string[];
    expect(cookie.join(';')).toMatch(/fflinks_session=.*HttpOnly.*SameSite=Strict/i);
    const row = await ctx.prisma.user.findUniqueOrThrow({ where: { username: 'newuser' } });
    expect(row.passwordHash).toMatch(/^\$argon2id\$/);
    const sessions = await ctx.prisma.session.findMany();
    expect(sessions).toHaveLength(1);
    expect(cookie.join(';')).not.toContain(sessions[0].tokenHash); // only the hash is stored
    expect((await client.get('/api/auth/me')).body.user.username).toBe('newuser');
  });

  it('validates registration input and prevents duplicates and reserved names', async () => {
    const client = await Client.create(ctx);
    expect((await client.post('/api/auth/register', { username: 'ab', email: 'x@y.test', password: PASSWORD })).status).toBe(400);
    expect((await client.post('/api/auth/register', { username: 'okname', email: 'bad', password: PASSWORD })).status).toBe(400);
    expect((await client.post('/api/auth/register', { username: 'okname', email: 'x@y.test', password: 'short' })).status).toBe(400);
    expect((await client.post('/api/auth/register', { username: 'anonymous', email: 'a@y.test', password: PASSWORD })).status).toBe(409);
    await createUser(ctx, 'taken');
    const dup = await client.post('/api/auth/register', { username: 'taken', email: 'other@y.test', password: PASSWORD });
    expect(dup.status).toBe(409);
  });

  it('logs in by username or email, rejects invalid credentials and logs out', async () => {
    await createUser(ctx, 'alice');
    const client = await Client.create(ctx);
    expect((await client.login('alice', 'nope-nope-nope')).status).toBe(401);
    expect((await client.login('nobody', PASSWORD)).body.error.code).toBe('INVALID_CREDENTIALS');
    expect((await client.login('alice@example.test')).status).toBe(200);
    expect((await client.get('/api/me/files')).status).toBe(200);
    await client.post('/api/auth/logout').expect(204);
    expect((await client.get('/api/me/files')).status).toBe(401);
    expect(await ctx.prisma.session.count()).toBe(0);
  });

  it('expires sessions (absolute and idle)', async () => {
    const { client, user } = await signedIn(ctx, 'alice');
    await ctx.prisma.session.updateMany({ where: { userId: user.id }, data: { expiresAt: new Date(Date.now() - 1) } });
    expect((await client.get('/api/me/files')).status).toBe(401);

    const second = await signedIn(ctx, 'bob');
    await ctx.prisma.session.updateMany({
      where: { userId: second.user.id },
      data: { lastSeenAt: new Date(Date.now() - 49 * 3_600_000) },
    });
    expect((await second.client.get('/api/me/files')).status).toBe(401);
  });

  it('password change invalidates other sessions; logout-all invalidates all', async () => {
    const { client: a } = await signedIn(ctx, 'alice');
    const b = await Client.create(ctx, '10.10.0.9');
    await b.login('alice');
    await a.post('/api/auth/password', { currentPassword: PASSWORD, newPassword: 'another-long-passphrase' }).expect(204);
    expect((await a.get('/api/me/files')).status).toBe(200);
    expect((await b.get('/api/me/files')).status).toBe(401);
    expect((await b.login('alice')).status).toBe(401);
    expect((await b.login('alice', 'another-long-passphrase')).status).toBe(200);
    await a.post('/api/auth/logout-all').expect(204);
    expect((await b.get('/api/me/files')).status).toBe(401);
  });

  it('banned users immediately lose access and cannot log in', async () => {
    const { client: admin } = await signedIn(ctx, 'boss', { role: 'ADMIN' });
    const { client: user, user: row } = await signedIn(ctx, 'alice', { ip: '10.10.0.2' });
    await admin.post(`/api/admin/users/${row.id}/ban`).expect(200);
    expect((await user.get('/api/me/files')).status).toBe(401);
    expect((await user.post('/api/uploads', { filename: 'a', size: 1, visibility: 'PUBLIC' })).status).toBe(201); // only as anonymous
    const login = await user.login('alice');
    expect(login.status).toBe(403);
    expect(login.body.error.code).toBe('ACCOUNT_BANNED');
    await admin.post(`/api/admin/users/${row.id}/unban`).expect(200);
    expect((await user.login('alice')).status).toBe(200);
  });

  it('protects endpoints server-side: authentication, ownership, administration', async () => {
    const anon = await Client.create(ctx);
    expect((await anon.get('/api/me/files')).status).toBe(401);
    expect((await anon.get('/api/admin/overview')).status).toBe(401);
    const { client: user } = await signedIn(ctx, 'alice');
    expect((await user.get('/api/admin/overview')).status).toBe(403);
    expect((await user.get('/api/admin/users')).status).toBe(403);
    const { client: other } = await signedIn(ctx, 'bob', { ip: '10.10.0.3' });
    const { file } = await upload(other, { content: randomContent(10), visibility: 'PUBLIC' });
    // Public read is fine, but not modification by a non-owner.
    expect((await user.get(`/api/files/${file.publicId}`)).status).toBe(200);
    expect((await user.patch(`/api/files/${file.publicId}`, { description: 'pwned' })).status).toBe(404);
    expect((await user.delete(`/api/files/${file.publicId}`)).status).toBe(404);
    const events = await ctx.prisma.securityEvent.findMany({ where: { type: 'ADMIN_ACCESS_DENIED' } });
    expect(events.length).toBeGreaterThan(0);
  });

  describe('CSRF protection', () => {
    it('rejects state-changing requests without a valid token', async () => {
      await createUser(ctx, 'alice');
      const raw = request(ctx.server);
      const noToken = await raw.post('/api/auth/login').set('origin', ORIGIN).send({ identifier: 'alice', password: PASSWORD });
      expect(noToken.status).toBe(403);
      expect(noToken.body.error.code).toBe('CSRF_FAILED');

      const client = await Client.create(ctx);
      const forged = await client.agent
        .post('/api/auth/login')
        .set({ origin: ORIGIN, 'x-csrf-token': 'A'.repeat(43) })
        .send({ identifier: 'alice', password: PASSWORD });
      expect(forged.status).toBe(403);
    });

    it('rejects foreign origins even with a token', async () => {
      const client = await Client.create(ctx);
      const res = await client.agent
        .post('/api/auth/login')
        .set({ origin: 'https://evil.example', 'x-csrf-token': client.csrf })
        .send({ identifier: 'x', password: 'y' });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('ORIGIN_REJECTED');
    });
  });

  it('respects the registration setting', async () => {
    await ctx.prisma.applicationSettings.update({ where: { id: 1 }, data: { registrationEnabled: false } });
    const client = await Client.create(ctx);
    await new Promise((r) => setTimeout(r, 3100)); // settings cache TTL
    const res = await client.post('/api/auth/register', { username: 'newbie', email: 'n@x.test', password: PASSWORD });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('REGISTRATION_DISABLED');
  });
});
