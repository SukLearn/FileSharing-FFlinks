import { expect, test } from '@playwright/test';
import { uid, uploadViaPicker } from './util';

test('anonymous visitor: restricted retention, note, private upload with one-time credentials', async ({ page, browser }) => {
  await page.goto('/');
  await expect(page.getByText('Anonymous private uploads are automatically deleted within 24 hours')).toBeVisible();
  const retention = page.getByRole('radiogroup', { name: 'Retention' });
  await expect(retention.getByRole('radio')).toHaveCount(2);
  await expect(retention.getByRole('radio', { name: '1H' })).toBeVisible();
  await expect(retention.getByRole('radio', { name: '24H' })).toBeVisible();
  await page.screenshot({ path: 'screenshots/home-anonymous.png', fullPage: true });

  const name = `anon-${uid()}.txt`;
  const row = await uploadViaPicker(page, name, Buffer.from('hello from an anonymous visitor\n'.repeat(100)), 'private');
  await expect(row.getByText('Shown only once')).toBeVisible();
  const code = (await row.locator('code').last().textContent())?.trim() ?? '';
  expect(code).toMatch(/^[A-Z0-9]{6}$/);
  await page.screenshot({ path: 'screenshots/upload-anonymous-done.png', fullPage: true });

  // The uploader opens the file through the direct link: no account needed.
  await row.getByRole('link', { name: /open/ }).click();
  await expect(page.getByRole('heading', { name })).toBeVisible();
  await expect(page.getByRole('link', { name: /download/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /delete/ })).toHaveCount(0); // no owner privileges
  const fileUrl = page.url();

  // A stranger (fresh browser, not signed in) downloads with the code alone.
  const strangerCtx = await browser.newContext();
  const stranger = await strangerCtx.newPage();
  await stranger.goto('/');
  await stranger.getByLabel('Access code').fill(code);
  const download = stranger.waitForEvent('download');
  await stranger.getByRole('button', { name: 'download' }).click();
  expect((await download).suggestedFilename()).toBe(name);
  await expect(stranger.getByText('download started')).toBeVisible();
  await stranger.screenshot({ path: 'screenshots/code-retrieval.png', fullPage: true });
  await strangerCtx.close();

  // Without any credential the file page stays locked (and offers code entry).
  const otherCtx = await browser.newContext();
  const other = await otherCtx.newPage();
  await other.goto(fileUrl);
  await expect(other.getByText('access restricted')).toBeVisible();
  await expect(other.getByText('Anonymous private uploads are automatically deleted')).toBeVisible();
  await expect(other.getByText(name)).toHaveCount(0);
  await other.screenshot({ path: 'screenshots/file-locked-anonymous.png', fullPage: true });
  await other.getByLabel('access code').fill(code);
  await other.getByRole('button', { name: 'unlock' }).click();
  await expect(other.getByRole('heading', { name })).toBeVisible();
  await otherCtx.close();
});
