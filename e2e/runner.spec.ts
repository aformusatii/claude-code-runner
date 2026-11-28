import { expect, test } from '@playwright/test';
import { connect, startSession, TOKEN } from './helpers.ts';

test('a wrong token is explained, the right one remembers the device', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Claude Code Runner' })).toBeVisible();
  await page.getByLabel('Access token').fill('definitely-wrong-token');
  await page.getByRole('button', { name: 'Connect' }).click();
  await expect(page.getByRole('alert')).toBeVisible();

  await page.getByLabel('Access token').fill(TOKEN);
  await page.getByRole('button', { name: 'Connect' }).click();
  await expect(page.getByRole('heading', { name: 'Sessions' })).toBeVisible();

  // The token is encrypted on the device, so a reload stays connected.
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Sessions' })).toBeVisible();
});

test('starts a session, shows it working live, and answers a permission', async ({ page }) => {
  await connect(page);
  await startSession(page, 'please restart grafana', 'homelab');

  await expect(page.getByText('Waiting for you', { exact: true })).toBeVisible();
  await expect(page.getByText('docker restart grafana', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Allow' }).click();
  await expect(page.getByText('Grafana is back up.')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText('Done', { exact: true })).toBeVisible();

  // A follow-up continues the same conversation.
  await page.getByPlaceholder(/Message the agent/).fill('and memory?');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByText('Done: and memory?')).toBeVisible({ timeout: 10_000 });
});

test('answers a three-question AskUserQuestion with single, multi and Other', async ({ page }) => {
  await connect(page);
  await startSession(page, 'choose a host to check', 'homelab');

  await expect(page.getByRole('heading', { name: 'Which host?' })).toBeVisible();
  await page.getByRole('button', { name: /^main/ }).click();
  await page.getByRole('button', { name: 'Next' }).click();

  await expect(page.getByRole('heading', { name: 'Which checks?' })).toBeVisible();
  await page.getByRole('button', { name: /^disk/ }).click();
  await page.getByRole('button', { name: /^docker/ }).click();
  await page.getByRole('button', { name: 'Next' }).click();

  await expect(page.getByRole('heading', { name: 'Anything else?' })).toBeVisible();
  await page.getByRole('button', { name: 'Other' }).click();
  await page.getByPlaceholder('Type your answer…').fill('Check the logs');
  await page.getByRole('button', { name: 'Submit' }).click();

  await expect(page.getByText(/Answers: main \| disk, docker \| Check the logs/)).toBeVisible({
    timeout: 10_000,
  });
});

test('shows working live, queues, interrupts, stops and deletes', async ({ page }) => {
  await connect(page);
  await startSession(page, 'slow job', 'homelab');
  await expect(page.getByText('Working', { exact: true })).toBeVisible();

  // No Refresh: the status is live through SSE.
  await page.getByPlaceholder(/Message the agent/).fill('follow up');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByText('1 message queued')).toBeVisible();
  await expect(page.getByText('Done: slow job', { exact: true })).toBeVisible({ timeout: 10_000 });

  // A fresh slow turn, to interrupt before it finishes.
  await startSession(page, 'slow job again', 'homelab');
  await expect(page.getByText('Working', { exact: true })).toBeVisible();
  await page.getByPlaceholder(/Message the agent/).fill('do this instead');
  await page.getByRole('button', { name: 'Interrupt and send' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Interrupt and send' }).click();
  await expect(page.getByText('Done: do this instead', { exact: true })).toBeVisible({ timeout: 10_000 });

  await page.getByLabel('Session menu').click();
  await page.getByRole('button', { name: 'Stop' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Stop' }).click();
  await expect(page.locator('#main').getByText('Stopped', { exact: true })).toBeVisible();

  await page.getByLabel('Session menu').click();
  await page.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click();
  await expect(page).toHaveURL('/');
});

test('a session created through REST appears live without Refresh', async ({ page, request }) => {
  await connect(page);
  const response = await request.post('/api/sessions', {
    headers: { authorization: `Bearer ${TOKEN}` },
    data: { prompt: 'from rest', project: 'homelab' },
  });
  expect(response.ok()).toBe(true);
  await expect(page.getByRole('heading', { name: 'from rest', exact: true }).first()).toBeVisible({
    timeout: 10_000,
  });
});

test('never scrolls sideways at phone width', async ({ page }) => {
  await connect(page);
  const noSideways = async () =>
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(
      true,
    );
  await noSideways();
  await page.goto('/new');
  await noSideways();
  await startSession(page, 'please restart grafana', 'homelab');
  await noSideways();
});
