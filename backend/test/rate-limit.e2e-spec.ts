import { randomBytes } from 'node:crypto';
import { newPublicId } from '../src/common/random';
import { Client, createTestApp, createUser, randomContent, signedIn, TestContext, upload } from './helpers';

/**
 * Test limits (see helpers TEST_ENV): probe 8/IP & 8/account, login 6/IP &
 * 3/account, access code 4/IP, 3/account, 6/resource.
 */
describe('Download-guessing protection & rate limiting (e2e)', () => {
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

  /** Simulates the passage of time for every bucket. */
  async function expireBlocks() {
    await ctx.prisma.rateLimitBucket.updateMany({ data: { blockedUntil: new Date(Date.now() - 1000) } });
  }
  async function expireWindows() {
    await ctx.prisma.rateLimitBucket.updateMany({ data: { windowStart: new Date(Date.now() - 3_600_000) } });
  }

  it('throttles repeated invalid download requests from one IP', async () => {
    const anon = await Client.create(ctx, '10.30.0.1');
    for (let i = 0; i < 8; i++) {
      expect((await anon.get(`/api/files/${newPublicId()}/download`)).status).toBe(404);
    }
    const blocked = await anon.get(`/api/files/${newPublicId()}/download`);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    // Other IPs are unaffected.
    const other = await Client.create(ctx, '10.30.0.2');
    expect((await other.get(`/api/files/${newPublicId()}`)).status).toBe(404);
  });

  it('throttles sequential identifier enumeration and malformed ids', async () => {
    const anon = await Client.create(ctx, '10.31.0.1');
    const statuses: number[] = [];
    for (let i = 1; i <= 10; i++) statuses.push((await anon.get(`/api/files/${i}`)).status);
    expect(statuses.slice(0, 8).every((s) => s === 404)).toBe(true);
    expect(statuses.slice(8).every((s) => s === 429)).toBe(true);
  });

  it('throttles random share-token guessing per IP and per account', async () => {
    const { client } = await signedIn(ctx, 'guesser', { ip: '10.32.0.1' });
    for (let i = 0; i < 8; i++) {
      const token = randomBytes(32).toString('base64url');
      expect((await client.post('/api/shares/redeem', { token })).status).toBe(404);
    }
    expect((await client.post('/api/shares/redeem', { token: randomBytes(32).toString('base64url') })).status).toBe(429);
    // Switching IP does not help: the account itself is throttled too.
    client.ip = '10.32.0.99';
    expect((await client.post('/api/shares/redeem', { token: randomBytes(32).toString('base64url') })).status).toBe(429);
  });

  it('records failed attempts without storing tokens', async () => {
    const { client } = await signedIn(ctx, 'guesser', { ip: '10.33.0.1' });
    const token = randomBytes(32).toString('base64url');
    await client.post('/api/shares/redeem', { token });
    await new Promise((r) => setTimeout(r, 50));
    const events = await ctx.prisma.securityEvent.findMany({ where: { type: 'SHARE_LINK_INVALID' } });
    expect(events.length).toBeGreaterThan(0);
    expect(JSON.stringify(events)).not.toContain(token);
    const buckets = await ctx.prisma.rateLimitBucket.findMany();
    expect(JSON.stringify(buckets)).not.toContain(token);
  });

  describe('six-character access codes', () => {
    async function protectedFile() {
      const owner = await signedIn(ctx, 'owner', { ip: '10.40.0.1' });
      const { file } = await upload(owner.client, { content: randomContent(100), visibility: 'PRIVATE' });
      const share = (await owner.client.post(`/api/files/${file.publicId}/shares`, { type: 'PASSWORD' })).body;
      return { owner, publicId: file.publicId, code: share.accessCode as string };
    }
    const wrong = (code: string) => (code === 'ZZZZZZ' ? 'YYYYYY' : 'ZZZZZZ');

    it('locks an account after repeated incorrect codes (account-based)', async () => {
      const { publicId, code } = await protectedFile();
      const { client } = await signedIn(ctx, 'bob', { ip: '10.41.0.1' });
      for (let i = 0; i < 3; i++) {
        expect((await client.post(`/api/files/${publicId}/unlock`, { code: wrong(code) })).status).toBe(403);
      }
      // Even the correct code is refused while locked, from any IP.
      client.ip = '10.41.0.200';
      expect((await client.post(`/api/files/${publicId}/unlock`, { code })).status).toBe(429);
    });

    it('locks an IP used by several accounts (IP-based)', async () => {
      const { publicId, code } = await protectedFile();
      const a = await signedIn(ctx, 'acc-a', { ip: '10.42.0.1' });
      const b = await signedIn(ctx, 'acc-b', { ip: '10.42.0.1' });
      await a.client.post(`/api/files/${publicId}/unlock`, { code: wrong(code) });
      await a.client.post(`/api/files/${publicId}/unlock`, { code: wrong(code) });
      await b.client.post(`/api/files/${publicId}/unlock`, { code: wrong(code) });
      await b.client.post(`/api/files/${publicId}/unlock`, { code: wrong(code) });
      const c = await signedIn(ctx, 'acc-c', { ip: '10.42.0.1' });
      expect((await c.client.post(`/api/files/${publicId}/unlock`, { code })).status).toBe(429);
      const d = await signedIn(ctx, 'acc-d', { ip: '10.42.0.2' });
      expect((await d.client.post(`/api/files/${publicId}/unlock`, { code })).status).toBe(200);
    });

    it('protects a file against distributed guessing from many IPs (resource-based), temporarily', async () => {
      const { owner, publicId, code } = await protectedFile();
      for (let i = 0; i < 6; i++) {
        const { client } = await signedIn(ctx, `att-${i}`, { ip: `10.50.0.${i + 1}` });
        expect((await client.post(`/api/files/${publicId}/unlock`, { code: wrong(code) })).status).toBe(403);
      }
      const { client: legit } = await signedIn(ctx, 'legit', { ip: '10.60.0.1' });
      expect((await legit.post(`/api/files/${publicId}/unlock`, { code })).status).toBe(429);
      // The owner is never locked out of their own file.
      expect((await owner.client.get(`/api/files/${publicId}/download`)).status).toBe(200);
      expect((await owner.client.post(`/api/files/${publicId}/unlock`, { code })).status).toBe(200);

      // Legitimate access works again after the temporary restriction.
      await expireBlocks();
      expect((await legit.post(`/api/files/${publicId}/unlock`, { code })).status).toBe(200);
    });

    it('escalates block duration progressively on repeated lockouts', async () => {
      const { publicId, code } = await protectedFile();
      const { client } = await signedIn(ctx, 'bob', { ip: '10.43.0.1' });
      const lock = async () => {
        for (let i = 0; i < 3; i++) await client.post(`/api/files/${publicId}/unlock`, { code: wrong(code) });
        const bucket = await ctx.prisma.rateLimitBucket.findFirstOrThrow({ where: { key: { startsWith: 'code:acct:' } } });
        return bucket.blockedUntil!.getTime() - Date.now();
      };
      const first = await lock();
      await expireBlocks();
      client.ip = '10.43.0.2'; // isolate the account dimension from the IP bucket
      const second = await lock();
      expect(first).toBeGreaterThan(50_000);
      expect(second).toBeGreaterThan(first + 30_000); // ~60s then ~120s
    });

    it('resets counters when the window elapses', async () => {
      const { publicId, code } = await protectedFile();
      const { client } = await signedIn(ctx, 'bob', { ip: '10.44.0.1' });
      await client.post(`/api/files/${publicId}/unlock`, { code: wrong(code) });
      await client.post(`/api/files/${publicId}/unlock`, { code: wrong(code) });
      await expireWindows();
      await client.post(`/api/files/${publicId}/unlock`, { code: wrong(code) });
      // Only one failure in the current window: not blocked.
      expect((await client.post(`/api/files/${publicId}/unlock`, { code })).status).toBe(200);
    });
  });

  describe('login throttling', () => {
    it('temporarily locks an account after repeated wrong passwords, then recovers', async () => {
      await createUser(ctx, 'victim');
      const attacker = await Client.create(ctx, '10.70.0.1');
      for (let i = 0; i < 3; i++) expect((await attacker.login('victim', 'wrong-password!')).status).toBe(401);
      const blocked = await attacker.login('victim');
      expect(blocked.status).toBe(429);
      // Different IP, same account: still blocked (account dimension).
      const elsewhere = await Client.create(ctx, '10.70.0.2');
      expect((await elsewhere.login('victim')).status).toBe(429);
      // The block is temporary: the legitimate user gets in afterwards.
      await expireBlocks();
      expect((await elsewhere.login('victim')).status).toBe(200);
    });

    it('limits password spraying from one IP across many accounts', async () => {
      const sprayer = await Client.create(ctx, '10.71.0.1');
      for (let i = 0; i < 6; i++) expect((await sprayer.login(`user${i}`, 'Password123!')).status).toBe(401);
      await createUser(ctx, 'realuser');
      expect((await sprayer.login('realuser')).status).toBe(429);
    });
  });
});
