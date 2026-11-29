import { expect, test } from '@playwright/test';
import { connect, TOKEN } from './helpers.ts';

test('the new-session form picks a harness and runs it', async ({ page }) => {
  await connect(page);
  await page.goto('/new');

  // The picker lists both harnesses.
  await expect(page.getByLabel('Claude')).toBeVisible();
  await expect(page.getByLabel('OpenCode')).toBeVisible();

  await page.getByLabel('OpenCode').click();
  await page.getByLabel('What should the agent do?').fill('inspect homelab');
  await page.getByRole('button', { name: 'Start' }).click();
  await expect(page).toHaveURL(/\/s\/s_/);

  // The fake OpenCode answers the turn.
  await expect(page.getByText('OpenCode done: inspect homelab')).toBeVisible({ timeout: 10_000 });
  // The header shows the harness badge.
  await expect(page.getByTestId('harness-badge')).toHaveText('OpenCode');
});

test('a Claude session shows the Claude badge', async ({ page }) => {
  await connect(page);
  await page.goto('/new');
  await page.getByLabel('Claude').click();
  await page.getByLabel('What should the agent do?').fill('say hi');
  await page.getByRole('button', { name: 'Start' }).click();
  await expect(page).toHaveURL(/\/s\/s_/);
  await expect(page.getByText('Done: say hi')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('harness-badge')).toHaveText('Claude');
});

test('settings shows the default session settings and stores an OpenCode provider key without echoing it', async ({
  page,
}) => {
  await connect(page);
  await page.goto('/settings');

  // The runner defaults are editable here: harness, model and permission mode.
  await expect(page.getByRole('heading', { name: 'Default session settings' })).toBeVisible();
  await expect(page.getByLabel('Default harness')).toBeVisible();
  await expect(page.getByLabel('Default project folder')).toBeVisible();
  await expect(page.getByLabel('Default model')).toBeVisible();
  await expect(page.getByLabel('Default permission mode')).toBeVisible();

  // The key form shows the provider and a write-only key field.
  await page.getByPlaceholder('sk-…').fill('sk-e2e-dummy-key');
  await page.getByRole('button', { name: 'Save', exact: true }).click();

  await expect(page.getByText('Configured')).toBeVisible();
  // The key is never shown back.
  await expect(page.getByText('sk-e2e-dummy-key')).toHaveCount(0);
});

test('never scrolls sideways on the settings page at phone width', async ({ page }) => {
  await connect(page);
  await page.goto('/settings');
  const noSideways = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
  expect(noSideways).toBe(true);
  expect(TOKEN).toBeTruthy();
});
