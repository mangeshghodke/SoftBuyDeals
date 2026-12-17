import { expect, test } from '@playwright/test';

/**
 * HTTP contract for the LangGraph assistant endpoint. Runs against the dev
 * server with AGENT_STUB=1 (set in playwright.config.ts webServer) so
 * responses are deterministic and no Groq quota is consumed. Uses the request
 * fixture only — no browser needed; the UI flow is covered by agent-ui.spec.ts.
 *
 * Requires CLOUDFLARE_API_TOKEN exported in the shell (the AI binding's dev
 * session needs it): export $(grep CLOUDFLARE_API_TOKEN .env.production)
 *
 * Each test sends a distinct CF-Connecting-IP so the per-IP daily quota state
 * never leaks between tests (Cloudflare sets this header in production; it is
 * the endpoint's client-identity source).
 */

let ipCounter = 100;
// fresh per file-load (each Playwright worker process has its own value), so
// IPs never collide across parallel workers or across repeated test runs —
// the per-IP daily quota state in D1 is per test-run, not polluted.
const ipSalt = Math.floor(Math.random() * 256);

function nextIp(): string {
  return `10.${ipCounter++}.${ipSalt}.7`;
}

function headers(ip: string, extra: Record<string, string> = {}): Record<string, string> {
  return { 'CF-Connecting-IP': ip, ...extra };
}

/** POST /api/agent/ and parse the SSE frames into events. */
async function postAgent(
  request: import('@playwright/test').APIRequestContext,
  ip: string,
  body: unknown,
  cookie?: string,
) {
  const h = headers(ip, cookie ? { Cookie: cookie } : {});
  const res = await request.post('/api/agent/', { headers: h, data: body });
  const text = await res.text();
  const events = text
    .split('\n\n')
    .map((frame) => frame.replace(/^data: /, '').trim())
    .filter(Boolean)
    .map((json) => {
      try {
        return JSON.parse(json);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  return { status: res.status(), events };
}

/** The signed `agent_thread=...` cookie header value from a bootstrap POST. */
async function bootstrapCookie(
  request: import('@playwright/test').APIRequestContext,
  ip: string,
): Promise<string> {
  const res = await request.post('/api/agent/', { headers: headers(ip), data: { message: 'hi' } });
  expect(res.status()).toBe(200);
  const setCookie = res.headers()['set-cookie'];
  expect(setCookie, 'bootstrap response should set the agent_thread cookie').toContain('agent_thread=');
  return (setCookie as string).split(';')[0];
}

test('POST without a cookie bootstraps a signed thread and streams a reply', async ({ request }) => {
  const ip = nextIp();
  const { status, events } = await postAgent(request, ip, { message: 'recommend headphones' });

  expect(status).toBe(200);
  expect(events.at(-1)?.type).toBe('done');
  expect(events.some((e) => e.type === 'done' && Array.isArray(e.products))).toBe(true);
});

test('a tampered agent_thread cookie is rejected 401 before any LLM call', async ({ request }) => {
  const res = await request.post('/api/agent/', {
    // 3-part (current) format with a forged signature
    headers: headers(nextIp(), { Cookie: 'agent_thread=deadbeef.1797400000000.forgedsig' }),
    data: { message: 'hello' },
  });
  expect(res.status()).toBe(401);
});

test('a legacy 2-part cookie is migrated to a fresh thread, not rejected', async ({ request }) => {
  // pre-TTL browsers hold id.signature cookies; treating them as forged would
  // trap those visitors in a 401/reload loop.
  const ip = nextIp();
  const res = await request.post('/api/agent/', {
    headers: headers(ip, { Cookie: 'agent_thread=oldthread1.abcdefabcdef' }),
    data: { message: 'hello' },
  });
  expect(res.status()).toBe(200);
  const setCookie = res.headers()['set-cookie'] ?? '';
  expect(setCookie).toContain('agent_thread=');
  expect(setCookie).not.toContain('oldthread1');
});

test('a message over 500 characters is rejected 400', async ({ request }) => {
  const { status } = await postAgent(request, nextIp(), { message: 'x'.repeat(501) });
  expect(status).toBe(400);
});

test('an empty message is rejected 400', async ({ request }) => {
  const { status } = await postAgent(request, nextIp(), { message: '   ' });
  expect(status).toBe(400);
});

test('the 11th message in a minute from one thread is throttled 429', async ({ request }) => {
  const ip = nextIp();
  const cookie = await bootstrapCookie(request, ip); // message 1

  let lastStatus = 0;
  for (let i = 0; i < 10; i++) {
    // messages 2..11
    const { status } = await postAgent(request, ip, { message: 'hi' }, cookie);
    lastStatus = status;
  }
  expect(lastStatus).toBe(429);
});

test('a cookie-less client is blocked after the per-IP daily quota', async ({ request }) => {
  // A client that omits its cookie gets a fresh thread each request — thread
  // throttles alone can't stop it draining the shared Groq budget. The daily
  // per-IP cap (25) can.
  const ip = nextIp();
  let lastStatus = 0;
  for (let i = 0; i < 26; i++) {
    const { status } = await postAgent(request, ip, { message: 'hi' });
    lastStatus = status;
    if (status === 429) break;
  }
  expect(lastStatus).toBe(429);
});

test('GET history returns properly-roled messages without tool internals', async ({ request }) => {
  const ip = nextIp();
  const cookie = await bootstrapCookie(request, ip);
  const { status } = await postAgent(request, ip, { message: 'recommend headphones' }, cookie);
  expect(status).toBe(200);

  const history = await request.get('/api/agent/', { headers: headers(ip, { Cookie: cookie }) });
  expect(history.status()).toBe(200);
  const { messages } = await history.json();
  expect(messages.length).toBeGreaterThan(0);
  expect(messages[0].role).toBe('user'); // history must not render everything as the bot
  for (const m of messages) {
    expect(typeof m.content).toBe('string');
    expect(m.content).not.toContain('TOOL_RESULT');
    expect(m.content).not.toContain('search_products');
  }
});