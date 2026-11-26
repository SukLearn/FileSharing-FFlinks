import { expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export function adminCredentials(): { user: string; password: string } {
  if (process.env.E2E_ADMIN_USER && process.env.E2E_ADMIN_PASSWORD) {
    return { user: process.env.E2E_ADMIN_USER, password: process.env.E2E_ADMIN_PASSWORD };
  }
  const env = readFileSync(join(__dirname, '..', '..', '.env'), 'utf8');
  const get = (k: string) => env.match(new RegExp(`^${k}=(.*)$`, 'm'))?.[1]?.trim() ?? '';
  return { user: get('BOOTSTRAP_ADMIN_USERNAME'), password: get('BOOTSTRAP_ADMIN_PASSWORD') };
}

export const uid = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
export const PASSWORD = 'e2e-correct-horse-battery';

export async function register(page: Page, username: string) {
  await page.goto('/register');
  await page.getByLabel('username').fill(username);
  await page.getByLabel('email').fill(`${username}@e2e.test`);
  await page.getByLabel('password', { exact: true }).fill(PASSWORD);
  await page.getByLabel('confirm password').fill(PASSWORD);
  await page.getByRole('button', { name: 'create account' }).click();
  await expect(page).toHaveURL(/\/dashboard/);
}

/**
 * Signs in a fixed test account, registering it on first use. Re-using
 * accounts keeps repeated runs below the per-IP registration rate limit.
 */
export async function ensureUser(page: Page, username: string) {
  await page.goto('/login');
  await page.getByLabel('username or email').fill(username);
  await page.getByLabel('password').fill(PASSWORD);
  await page.getByRole('button', { name: 'sign in' }).click();
  const outcome = await Promise.race([
    page.getByRole('button', { name: 'logout' }).waitFor().then(() => 'ok' as const),
    page.getByRole('alert').waitFor().then(() => 'failed' as const),
  ]);
  if (outcome === 'failed') await register(page, username);
}

export async function login(page: Page, identifier: string, password: string) {
  await page.goto('/login');
  await page.getByLabel('username or email').fill(identifier);
  await page.getByLabel('password').fill(password);
  await page.getByRole('button', { name: 'sign in' }).click();
  await expect(page.getByRole('button', { name: 'logout' })).toBeVisible();
}

export async function uploadViaPicker(page: Page, name: string, body: Buffer, visibility: 'public' | 'private') {
  await page.goto('/');
  await page.getByRole('radio', { name: new RegExp(visibility) }).click();
  await page.getByLabel('Choose files to upload').setInputFiles({ name, mimeType: 'application/octet-stream', buffer: body });
  const row = page.locator('li', { hasText: name }).first();
  await expect(row.getByText('stored & encrypted')).toBeVisible({ timeout: 30_000 });
  return row;
}
