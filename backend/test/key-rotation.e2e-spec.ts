import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KeyringService } from '../src/crypto/keyring.service';
import { rewrapAll } from '../src/crypto/rewrap';
import { createTestApp, download, randomContent, signedIn, TestContext, upload } from './helpers';

const k1 = randomBytes(32).toString('base64');
const k2 = randomBytes(32).toString('base64');

describe('Key rotation (e2e)', () => {
  const contexts: TestContext[] = [];
  let shared: string;

  beforeAll(() => {
    shared = mkdtempSync(join(tmpdir(), 'fflinks-rotation-'));
  });
  afterAll(async () => {
    for (const c of contexts) await c.close().catch((err: Error) => console.error("close failed:", err.message));
    rmSync(shared, { recursive: true, force: true });
  });

  /** Starts an app instance with the given key ring over the same storage. */
  async function app(keys: string, active: number, reset: boolean) {
    const ctx = await createTestApp(
      { ENCRYPTION_KEYS: keys, ENCRYPTION_ACTIVE_KEY_VERSION: String(active) },
      { truncate: reset },
    );
    contexts.push(ctx);
    if (!reset) cpSync(shared, ctx.storageRoot, { recursive: true });
    return ctx;
  }

  it('re-wraps data keys to a new KEK and keeps every file readable after the old key is removed', async () => {
    // 1. Files stored under KEK v1.
    const v1 = await app(`1:${k1}`, 1, true);
    const { client } = await signedIn(v1, 'alice');
    const content = randomContent(300_000);
    const { file } = await upload(client, { content, visibility: 'PUBLIC' });
    expect(await v1.prisma.encryptedBlob.count({ where: { kekVersion: 1 } })).toBe(1);
    cpSync(v1.storageRoot, shared, { recursive: true });

    // 2. Rotation: both keys loaded, v2 active. Old files still readable; re-wrap.
    const both = await app(`1:${k1},2:${k2}`, 2, false);
    const bobClient = (await signedIn(both, 'bob')).client;
    expect(((await download(bobClient, file.publicId)).body as Buffer).equals(content)).toBe(true);
    const result = await rewrapAll(both.prisma, both.get(KeyringService));
    expect(result).toEqual({ rewrapped: 1, failed: [], remaining: 0 });

    // 3. Old key removed: the file is still readable with v2 only.
    const v2only = await app(`2:${k2}`, 2, false);
    const carol = (await signedIn(v2only, 'carol')).client;
    const res = await download(carol, file.publicId);
    expect(res.status).toBe(200);
    expect((res.body as Buffer).equals(content)).toBe(true);
  });
});
