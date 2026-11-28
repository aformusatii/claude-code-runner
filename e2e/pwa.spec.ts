import { expect, test } from '@playwright/test';
import { connect } from './helpers.ts';

// Installability = a valid manifest + a service worker that controls the
// page. Runs only in the desktop project (see playwright.config.ts).
test.describe('PWA', () => {
  test.use({ serviceWorkers: 'allow' });

  test('has a valid manifest with the required icons', async ({ page, request }) => {
    await page.goto('/');
    const href = await page.locator('link[rel="manifest"]').getAttribute('href');
    expect(href).toBeTruthy();

    const response = await request.get(new URL(href as string, page.url()).href);
    expect(response.ok()).toBe(true);
    const manifest = await response.json();
    expect(manifest).toMatchObject({
      name: 'Claude Code Runner',
      short_name: 'Runner',
      display: 'standalone',
      start_url: '/',
      scope: '/',
    });
    expect(manifest.theme_color).toMatch(/^#/);
    expect(manifest.background_color).toMatch(/^#/);

    const icons: { src: string; sizes: string; purpose?: string }[] = manifest.icons;
    expect(icons.some((icon) => icon.sizes === '192x192')).toBe(true);
    expect(icons.some((icon) => icon.sizes === '512x512' && icon.purpose !== 'maskable')).toBe(true);
    expect(icons.some((icon) => icon.sizes === '512x512' && icon.purpose === 'maskable')).toBe(true);
    for (const icon of icons) {
      expect((await request.get(`/${icon.src}`)).ok(), icon.src).toBe(true);
    }
  });

  test('registers a service worker and keeps /api out of the cache', async ({ page }) => {
    await connect(page);
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Sessions' })).toBeVisible();
    expect(await page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);

    const cachedApiUrls = await page.evaluate(async () => {
      const urls: string[] = [];
      for (const name of await caches.keys()) {
        for (const request of await (await caches.open(name)).keys()) {
          urls.push(new URL(request.url).pathname);
        }
      }
      return urls.filter((path) => path.startsWith('/api') || path.startsWith('/mcp'));
    });
    expect(cachedApiUrls).toEqual([]);
  });

  test('shows the app shell and the offline banner without a connection', async ({ page, context }) => {
    await connect(page);
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.reload();
    await context.setOffline(true);
    await page.goto('/');
    await expect(page.getByText('You are offline.')).toBeVisible();
    // A deep link also falls back to the shell instead of a browser error.
    await page.goto('/new');
    await expect(page.getByText('You are offline.')).toBeVisible();
  });
});
