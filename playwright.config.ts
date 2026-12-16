import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 30_000,
  expect: {
    timeout: 5_000,
  },
  fullyParallel: true,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: 'http://127.0.0.1:4321',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  webServer: {
    // AGENT_STUB=1 makes /api/agent deterministic offline (no Groq calls);
    // AGENT_STUB_INTENT=recommend exercises the product-card path too.
    // CLOUDFLARE_API_TOKEN is required for the AI binding's dev session.
    command: 'AGENT_STUB=1 npm run dev -- --host 127.0.0.1 --port 4321',
    env: {
      AGENT_STUB: '1',
      AGENT_STUB_INTENT: 'recommend',
      AGENT_SESSION_COOLDOWN_MS: '0', // deterministic contract tests
      CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN || '',
    },
    url: 'http://127.0.0.1:4321',
    reuseExistingServer: true,
    timeout: 120_000,
  },
  projects: [
    {
      name: 'chromium-desktop',
      use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 900 } },
    },
    {
      name: 'chromium-tablet',
      use: { ...devices['Desktop Chrome'], viewport: { width: 1024, height: 768 } },
    },
    {
      name: 'mobile-chrome',
      use: { ...devices['Pixel 5'] },
    },
  ],
});
