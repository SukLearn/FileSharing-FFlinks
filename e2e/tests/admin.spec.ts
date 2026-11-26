import { expect, test } from '@playwright/test';
import { adminCredentials, login } from './util';

test('administrator panel sections', async ({ page }) => {
  const { user, password } = adminCredentials();
  await login(page, user, password);
  await page.goto('/admin');
  await expect(page.getByText('global quota')).toBeVisible();
  await page.screenshot({ path: 'screenshots/admin-overview.png', fullPage: true });

  await page.getByRole('tab', { name: 'users' }).click();
  await page.getByRole('button', { name: user, exact: true }).click();
  await expect(page.getByText('upload restrictions')).toBeVisible();
  await page.screenshot({ path: 'screenshots/admin-user.png', fullPage: true });
  await page.keyboard.press('Escape');

  await page.getByRole('tab', { name: 'files' }).click();
  await expect(page.getByRole('radiogroup', { name: 'Status' })).toBeVisible();
  await page.screenshot({ path: 'screenshots/admin-files.png', fullPage: true });

  await page.getByRole('tab', { name: 'security' }).click();
  await expect(page.getByText('security events').first()).toBeVisible();
  await page.screenshot({ path: 'screenshots/admin-security.png', fullPage: true });

  await page.getByRole('tab', { name: 'settings' }).click();
  await expect(page.getByText('Open registration')).toBeVisible();
  await page.screenshot({ path: 'screenshots/admin-settings.png', fullPage: true });

  await page.getByRole('tab', { name: 'storage' }).click();
  await page.getByRole('button', { name: 'run scan' }).click();
  await expect(page.getByText('findings & actions')).toBeVisible();
  await page.screenshot({ path: 'screenshots/admin-storage.png', fullPage: true });
});

test('mobile layout renders without horizontal overflow', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'browse files' })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
  await page.screenshot({ path: 'screenshots/home-mobile.png', fullPage: true });
  await ctx.close();
});
