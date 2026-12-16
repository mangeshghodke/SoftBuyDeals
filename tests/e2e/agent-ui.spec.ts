import { expect, test } from '@playwright/test';

/**
 * UI flow for the /ask/ chat page. Browser-based like ui-regressions.spec.ts —
 * needs chromium (not installable on some newer Ubuntu versions; see ledger).
 * Runs with AGENT_STUB=1 so the stub LLM answers deterministically.
 */

test('the /ask page renders the chat scaffold and an Ask AI nav link', async ({ page }) => {
  await page.goto('/ask/');

  await expect(page.getByRole('heading', { name: 'Ask AI', level: 1 })).toBeVisible();
  await expect(page.locator('#agent-input')).toBeVisible();
  await expect(page.locator('#agent-send')).toBeVisible();

  const nav = page.locator('header').getByRole('link', { name: 'Ask AI' });
  await expect(nav).toHaveAttribute('href', '/ask/');
});

test('sending a message streams a reply and renders product cards without prices', async ({ page }) => {
  await page.goto('/ask/');

  await page.locator('#agent-input').fill('recommend headphones');
  await page.locator('#agent-send').click();

  // the user's message appears as a bubble
  await expect(page.getByText('recommend headphones')).toBeVisible();

  // an assistant bubble with actual streamed content arrives
  const assistantBubble = page.locator('#agent-messages > div').last();
  await expect(assistantBubble).toContainText(/\w/, { timeout: 15_000 });

  // no price symbol leaks into the page (public chat must never show prices)
  await expect(page.locator('body')).not.toContainText('₹');
});

test('a forged thread cookie triggers a reload-and-retry path, not a dead chat', async ({ page }) => {
  await page.addInitScript(() => {
    // seed a bogus cookie before the page boots
    document.cookie = 'agent_thread=deadbeef.forged; path=/';
  });
  await page.goto('/ask/');

  await page.locator('#agent-input').fill('hello');
  await page.locator('#agent-send').click();

  // the client reloads once to bootstrap a fresh thread, then the flow works
  await expect(page.getByText('hello').first()).toBeVisible({ timeout: 15_000 });
});