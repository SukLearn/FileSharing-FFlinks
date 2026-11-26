import { randomBytes } from 'node:crypto';
import { AppConfig, loadConfig } from '../config/app-config';
import { KeyringService } from './keyring.service';
import { IntegrityError } from './stream-cipher';

function keyring(keys: string, active = 1): KeyringService {
  const config = new AppConfig(
    loadConfig({
      DATABASE_URL: 'postgresql://x@localhost/x',
      ENCRYPTION_KEYS: keys,
      ENCRYPTION_ACTIVE_KEY_VERSION: String(active),
      APP_SECRET: randomBytes(32).toString('base64'),
    }),
  );
  return new KeyringService(config);
}

describe('KeyringService (envelope encryption)', () => {
  const k1 = randomBytes(32).toString('base64');
  const k2 = randomBytes(32).toString('base64');

  it('wraps and unwraps a DEK', () => {
    const ring = keyring(`1:${k1}`);
    const dek = ring.generateDek();
    const { kekVersion, wrapped } = ring.wrapDek(dek, 'a'.repeat(32));
    expect(kekVersion).toBe(1);
    expect(wrapped.includes(dek)).toBe(false);
    expect(ring.unwrapDek(wrapped, 'a'.repeat(32), 1).equals(dek)).toBe(true);
  });

  it('binds the wrapped key to its blob id', () => {
    const ring = keyring(`1:${k1}`);
    const { wrapped } = ring.wrapDek(ring.generateDek(), 'a'.repeat(32));
    expect(() => ring.unwrapDek(wrapped, 'b'.repeat(32), 1)).toThrow(IntegrityError);
  });

  it('fails when the KEK is wrong or missing', () => {
    const ring1 = keyring(`1:${k1}`);
    const { wrapped } = ring1.wrapDek(ring1.generateDek(), 'c'.repeat(32));
    expect(() => keyring(`1:${k2}`).unwrapDek(wrapped, 'c'.repeat(32), 1)).toThrow(IntegrityError);
    expect(() => ring1.unwrapDek(wrapped, 'c'.repeat(32), 7)).toThrow(/not configured/);
  });

  it('supports rotation: old keys stay readable, new keys use the active version', () => {
    const old = keyring(`1:${k1}`);
    const dek = old.generateDek();
    const { wrapped } = old.wrapDek(dek, 'd'.repeat(32));
    const rotated = keyring(`1:${k1},2:${k2}`, 2);
    expect(rotated.unwrapDek(wrapped, 'd'.repeat(32), 1).equals(dek)).toBe(true);
    const rewrapped = rotated.rewrap(wrapped, 'd'.repeat(32), 1);
    expect(rewrapped.kekVersion).toBe(2);
    expect(rotated.unwrapDek(rewrapped.wrapped, 'd'.repeat(32), 2).equals(dek)).toBe(true);
  });
});
