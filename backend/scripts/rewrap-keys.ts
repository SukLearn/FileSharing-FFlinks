/**
 * Key rotation: re-wraps every data key (DEK) that is protected by an older
 * key-encryption key (KEK) with the active KEK. File contents are NOT
 * re-encrypted; only the 60-byte wrapped keys in the database change.
 *
 * Procedure (see server.md §16):
 *   1. Add the new key:  ENCRYPTION_KEYS=1:<old>,2:<new>
 *   2. Activate it:      ENCRYPTION_ACTIVE_KEY_VERSION=2   (restart the app)
 *   3. Run:              node dist/scripts/rewrap-keys.js [--dry-run]
 *   4. When it reports 0 remaining, the old key may be removed (keep a backup).
 */
import 'reflect-metadata';
import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { AppConfig, loadConfig } from '../src/config/app-config';
import { KeyringService } from '../src/crypto/keyring.service';
import { rewrapAll } from '../src/crypto/rewrap';
import { PrismaClient } from '../src/generated/prisma/client';

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run');
  const config = new AppConfig(loadConfig());
  const keyring = new KeyringService(config);
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: config.databaseUrl }) });
  try {
    const pending = await prisma.encryptedBlob.count({ where: { kekVersion: { not: keyring.activeVersion } } });
    console.log(`Active KEK version ${keyring.activeVersion}; ${pending} wrapped key(s) use older versions.`);
    if (dryRun || pending === 0) return;
    const result = await rewrapAll(prisma, keyring);
    for (const f of result.failed) console.error(`  ${f.blob}…: ${f.error}`);
    console.log(`Re-wrapped ${result.rewrapped}, failed ${result.failed.length}, remaining ${result.remaining}.`);
    if (result.failed.length > 0) process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err: Error) => {
  console.error(`Failed: ${err.message}`);
  process.exit(1);
});
