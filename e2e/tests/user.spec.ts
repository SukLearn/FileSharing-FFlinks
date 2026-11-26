import { expect, test } from '@playwright/test';
import { ensureUser, uid, uploadViaPicker } from './util';

test('registered user: full retention options, public upload listed and downloadable', async ({ page }) => {
  await ensureUser(page, 'e2e-user');
  await page.goto('/');
  await expect(page.getByText('Anonymous private uploads are automatically deleted')).toHaveCount(0);
  await expect(page.getByRole('radiogroup', { name: 'Retention' }).getByRole('radio')).toHaveCount(4);

  const name = `public-${uid()}.txt`;
  await uploadViaPicker(page, name, Buffer.from('public content '.repeat(1000)), 'public');
  await page.reload();
  const listed = page.getByRole('link', { name, exact: true });
  await expect(listed).toBeVisible();
  await page.screenshot({ path: 'screenshots/home-user.png', fullPage: true });

  await listed.click();
  const download = page.waitForEvent('download');
  await page.getByRole('link', { name: /download/ }).click();
  expect((await download).suggestedFilename()).toBe(name);

  await page.goto('/dashboard');
  await expect(page.getByRole('link', { name, exact: true })).toBeVisible();
  await page.screenshot({ path: 'screenshots/dashboard.png', fullPage: true });
});

test('private sharing with a six-character access code between two accounts', async ({ browser }) => {
  const ownerCtx = await browser.newContext();
  const owner = await ownerCtx.newPage();
  await ensureUser(owner, 'e2e-owner');
  const name = `secret-${uid()}.txt`;
  const row = await uploadViaPicker(owner, name, Buffer.from('top secret '.repeat(500)), 'private');
  await row.getByRole('link', { name: /open/ }).click();
  const fileUrl = owner.url();
  await owner.getByRole('button', { name: 'new access code' }).click();
  const code = (await owner.getByRole('dialog').locator('code').last().textContent())?.trim() ?? '';
  expect(code).toMatch(/^[A-Z0-9]{6}$/);
  await owner.screenshot({ path: 'screenshots/share-created.png', fullPage: true });
  await owner.getByRole('button', { name: 'done' }).click();

  const guestCtx = await browser.newContext();
  const guest = await guestCtx.newPage();
  const guestName = 'e2e-guest';
  await ensureUser(guest, guestName);
  await guest.goto(fileUrl);
  await expect(guest.getByText('access restricted')).toBeVisible();
  await guest.getByLabel('access code').fill('ZZZZZZ');
  await guest.getByRole('button', { name: 'unlock' }).click();
  await expect(guest.getByRole('alert')).toBeVisible();
  await guest.getByLabel('access code').fill(code);
  await guest.getByRole('button', { name: 'unlock' }).click();
  await expect(guest.getByRole('heading', { name })).toBeVisible();
  await expect(guest.getByRole('link', { name: /download/ })).toBeVisible();
  await guest.screenshot({ path: 'screenshots/file-unlocked.png', fullPage: true });

  // The owner now sees the recipient listed under the access code.
  await owner.reload();
  await expect(owner.getByText(guestName)).toBeVisible();
  await owner.screenshot({ path: 'screenshots/share-recipients.png', fullPage: true });
  await ownerCtx.close();
  await guestCtx.close();
});
