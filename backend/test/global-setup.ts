import { execSync } from 'node:child_process';
import { config as loadDotenv } from 'dotenv';
import { Client } from 'pg';

/**
 * Creates (if needed) and migrates the dedicated test database.
 * TEST_DATABASE_URL must point to a database other than the dev database.
 */
export default async function globalSetup(): Promise<void> {
  loadDotenv({ quiet: true });
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL is not set (see backend/.env.example)');
  const parsed = new URL(url);
  const dbName = parsed.pathname.replace(/^\//, '');
  if (!/test/i.test(dbName)) throw new Error(`Refusing to run tests against "${dbName}" (name must contain "test")`);

  const adminUrl = new URL(url);
  adminUrl.pathname = '/postgres';
  adminUrl.search = '';
  const client = new Client({ connectionString: adminUrl.toString() });
  await client.connect();
  try {
    const exists = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
    if (exists.rowCount === 0) await client.query(`CREATE DATABASE "${dbName.replace(/"/g, '')}"`);
  } finally {
    await client.end();
  }

  execSync('npx prisma migrate deploy', {
    stdio: 'pipe',
    env: { ...process.env, DATABASE_URL: url },
  });
}
