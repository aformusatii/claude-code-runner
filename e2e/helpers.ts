import { expect, type Page } from '@playwright/test';

export const TOKEN = 'e2e-token-0123456789';

/** Connects this browser context. Every test gets a fresh one. */
export async function connect(page: Page) {
  await page.goto('/');
  const token = page.getByLabel('Access token');
  if (await token.isVisible().catch(() => false)) {
    await token.fill(TOKEN);
    await page.getByRole('button', { name: 'Connect' }).click();
  }
  await expect(page.getByRole('heading', { name: 'Sessions' })).toBeVisible();
}

/** Starts a session from /new and waits for its chat. */
export async function startSession(page: Page, prompt: string, project?: string) {
  await page.goto('/new');
  await page.getByLabel('What should the agent do?').fill(prompt);
  if (project) await page.getByLabel('Folder').fill(project);
  await page.getByRole('button', { name: 'Start' }).click();
  await expect(page).toHaveURL(/\/s\/s_/);
}

export async function openSessionMenu(page: Page) {
  await page.getByLabel('Session menu').click();
}
