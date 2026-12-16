import { expect, test } from '@playwright/test';

/**
 * HTTP contract for the LangGraph assistant endpoint. Runs against the dev
 * server with AGENT_STUB=1 (set in playwright.config.ts webServer) so
 * responses are deterministic and no Groq quota is consumed. Uses the request
 * fixture only — no browser needed; the UI flow is covered by agent-ui.spec.ts.
 *
 * Requires CLOUDFLARE_API_TOKEN exported in the shell (the AI binding's dev
 * session needs it): export $(grep CLOUDFLARE_API_TOKEN .env.production)
 */

/** POST /api/agent/ and parse the SSE frames into events. */
async function postAgent(
  request: import('@playwright/test').APIRequestContext,
  body: unknown,
) {
  const res = await request.post('/api/agent/', { data: body });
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
): Promise<string> {
  const res = await request.post('/api/agent/', { data: { message: 'hi' } });
  expect(res.status()).toBe(200);
  const setCookie = res.headers()['set-cookie'];
  expect(setCookie, 'bootstrap response should set the agent_thread cookie').toContain('agent_thread=');
  return (setCookie as string).split(';')[0];
}

test('POST without a cookie bootstraps a signed thread and streams a reply', async ({ request }) => {
  const { status, events } = await postAgent(request, { message: 'recommend headphones' });

  expect(status).toBe(200);
  expect(events.at(-1)?.type).toBe('done');
  expect(events.some((e) => e.type === 'done' && Array.isArray(e.products))).toBe(true);
});

test('a tampered agent_thread cookie is rejected 401 before any LLM call', async ({ request }) => {
  const res = await request.post('/api/agent/', {
    headers: { Cookie: 'agent_thread=deadbeef.forged' },
    data: { message: 'hello' },
  });
  expect(res.status()).toBe(401);
});

test('a message over 500 characters is rejected 400', async ({ request }) => {
  const { status } = await postAgent(request, { message: 'x'.repeat(501) });
  expect(status).toBe(400);
});

test('an empty message is rejected 400', async ({ request }) => {
  const { status } = await postAgent(request, { message: '   ' });
  expect(status).toBe(400);
});

test('the 11th message in a minute from one thread is throttled 429', async ({ request }) => {
  const cookie = await bootstrapCookie(request); // message 1

  let lastStatus = 0;
  for (let i = 0; i < 10; i++) {
    // messages 2..11
    const res = await request.post('/api/agent/', {
      headers: { Cookie: cookie },
      data: { message: 'hi' },
    });
    lastStatus = res.status();
  }
  expect(lastStatus).toBe(429);
});

test('GET history returns messages for a known thread', async ({ request }) => {
  const cookie = await bootstrapCookie(request);
  const res = await request.post('/api/agent/', {
    headers: { Cookie: cookie },
    data: { message: 'recommend headphones' },
  });
  expect(res.status()).toBe(200);

  const history = await request.get('/api/agent/', { headers: { Cookie: cookie } });
  expect(history.status()).toBe(200);
  const { messages } = await history.json();
  expect(messages.length).toBeGreaterThan(0);
  expect(messages.every((m: any) => typeof m.content === 'string')).toBe(true);
});