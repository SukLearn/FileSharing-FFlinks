#!/usr/bin/env node
// Creates local development environment files with freshly generated secrets:
//   .env          -> used by docker-compose.yml (full local stack)
//   backend/.env  -> used when running the backend directly on the host
//
// Usage: node scripts/init-env.mjs [--force]
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const force = process.argv.includes('--force');

const rootEnv = join(root, '.env');
const backendEnv = join(root, 'backend', '.env');

if (!force && (existsSync(rootEnv) || existsSync(backendEnv))) {
  console.error('Refusing to overwrite existing .env files (use --force).');
  console.error('WARNING: --force generates NEW encryption keys; files encrypted');
  console.error('with the old keys become unreadable unless you keep the old keys.');
  process.exit(1);
}

const b64 = () => randomBytes(32).toString('base64');
// URL-safe password without characters that need escaping in connection strings.
const password = () => randomBytes(18).toString('base64url').replace(/[-_]/g, 'x');

const values = {
  POSTGRES_PASSWORD: password(),
  ENCRYPTION_KEY: b64(),
  APP_SECRET: b64(),
  ADMIN_PASSWORD: password(),
};

const template = readFileSync(join(root, '.env.example'), 'utf8');
const rendered = template
  .replace('POSTGRES_PASSWORD=__GENERATE_PASSWORD__', `POSTGRES_PASSWORD=${values.POSTGRES_PASSWORD}`)
  .replace('ENCRYPTION_KEYS=1:__GENERATE_BASE64_32__', `ENCRYPTION_KEYS=1:${values.ENCRYPTION_KEY}`)
  .replace('APP_SECRET=__GENERATE_BASE64_32__', `APP_SECRET=${values.APP_SECRET}`)
  .replace('BOOTSTRAP_ADMIN_PASSWORD=__GENERATE_PASSWORD__', `BOOTSTRAP_ADMIN_PASSWORD=${values.ADMIN_PASSWORD}`);

writeFileSync(rootEnv, rendered, { mode: 0o600 });

const backendTemplate = readFileSync(join(root, 'backend', '.env.example'), 'utf8');
const backendRendered = backendTemplate
  .replace('__POSTGRES_PASSWORD__', values.POSTGRES_PASSWORD)
  .replace('__POSTGRES_PASSWORD__', values.POSTGRES_PASSWORD)
  .replace('ENCRYPTION_KEYS=1:__GENERATE_BASE64_32__', `ENCRYPTION_KEYS=1:${values.ENCRYPTION_KEY}`)
  .replace('APP_SECRET=__GENERATE_BASE64_32__', `APP_SECRET=${values.APP_SECRET}`)
  .replace('BOOTSTRAP_ADMIN_PASSWORD=__GENERATE_PASSWORD__', `BOOTSTRAP_ADMIN_PASSWORD=${values.ADMIN_PASSWORD}`);
writeFileSync(backendEnv, backendRendered, { mode: 0o600 });

console.log('Created .env and backend/.env');
console.log('');
console.log('Initial administrator (change the password after first login):');
console.log('  username: admin');
console.log(`  password: ${values.ADMIN_PASSWORD}`);
console.log('');
console.log('Back up ENCRYPTION_KEYS from .env - without it stored files cannot be decrypted.');
