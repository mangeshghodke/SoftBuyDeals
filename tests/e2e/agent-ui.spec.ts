import { expect, test } from '@playwright/test';

/**
 * UI flow for the floating AI shopping-assistant chat (mounted on every page,
 * opened from the "Ask AI" nav button or the corner launcher). Browser-based
 * like ui-regressions.spec.ts — needs chromium (not installable on some newer
 * Ubuntu versions; see ledger). Runs with AGENT_STUB=1 + AGENT_STUB_INTENT=recommend
 * (wired in playwright.config.ts) so responses are deterministic.
 */

test('the chat popup is available from the homepage and opens from the nav', async ({ page }) => {
  await page.goto('/');

  const launcher = page.locator('#agent-launcher');
  const panel = page.locator('#agent-panel');
  await expect(launcher).toBeVisible();
  await expect(panel).toBeHidden();

  // nav entry point opens the popup
  await page.locator('header button[data-agent-open]').first().click();
  await expect(panel).toBeVisible();
  await expect(page.locator('#agent-input')).toBeVisible();

  // Escape closes it
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
});

test('the corner launcher opens the chat and a reply streams with product cards', async ({ page }) => {
  await page.goto('/products/'); // any page — the widget is global

  await page.locator('#agent-launcher').click();
  await expect(page.locator('#agent-panel')).toBeVisible();

  await page.locator('#agent-input').fill('recommend headphones');
  await page.locator('#agent-send').click();

  await expect(page.getByText('recommend headphones').first()).toBeVisible();

  // product cards render from the structured state payload, each with a
  // working link (affiliate URL — stub mode uses the live catalog)
  const cards = page.locator('#agent-messages a[href*="/dp/"], #agent-messages a[href^="/products/"]');
  await expect(cards.first()).toBeVisible({ timeout: 15_000 });
  expect(await cards.count()).toBeGreaterThanOrEqual(1);

  // no price symbol leaks into the page (public chat must never show prices)
  await expect(page.locator('body')).not.toContainText('₹');
});

test('there is no /ask route anymore', async ({ page }) => {
  const res = await page.goto('/ask/');
  expect(res?.status()).toBe(404);
});

test('a freshly opened chat shows the welcome message explaining what the bot does', async ({ page }) => {
  await page.goto('/');

  await page.locator('#agent-launcher').click();
  await expect(page.locator('#agent-panel')).toBeVisible();

  // welcome bubble explains the assistant (and mentions how to use it)
  const welcome = page.locator('#agent-messages [data-welcome]');
  await expect(welcome).toBeVisible();
  await expect(welcome).toContainText('shopping assistant');
  await expect(welcome).toContainText('products');
});

test('closing and reopening the popup starts a fresh conversation', async ({ page }) => {
  await page.goto('/');

  await page.locator('#agent-launcher').click();
  await page.locator('#agent-input').fill('recommend headphones');
  await page.locator('#agent-send').click();
  await expect(page.getByText('recommend headphones').first()).toBeVisible();

  // closing ends the session; reopening shows an empty chat
  await page.locator('#agent-close').click();
  await expect(page.locator('#agent-panel')).toBeHidden();
  await page.locator('#agent-launcher').click();
  await expect(page.locator('#agent-panel')).toBeVisible();
  await expect(page.locator('#agent-messages')).toBeEmpty();
});