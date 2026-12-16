import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { AgentState, buildAgentGraph, createGroqModels } from '../../lib/agent/graph';
import { createStubModels } from '../../lib/agent/stub';
import { createAgentTools } from '../../lib/agent/tools';
import { createD1Checkpointer } from '../../lib/agent/checkpointer';
import { checkGroqBudget, consumeGroqBudget, checkSessionThrottle } from '../../lib/agent/budget';
import { signThreadId, verifyThreadId } from '../../lib/agent/thread-cookie';

const MAX_MESSAGE_CHARS = 500;
const RESTING_MESSAGE =
  'Our assistant is resting today — it has answered a lot of queries! Browse the deals meanwhile and come back tomorrow.';

/** SSE event frame. */
function sseEvent(payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function streamEvents(events: Array<Record<string, unknown>>): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const event of events) controller.enqueue(encoder.encode(sseEvent(event)));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    },
  });
}

/**
 * POST /api/agent/ — one shopping-assistant turn, streamed as SSE.
 *
 * Order matters: cookie gate → length check → throttle → budget → (llm).
 * The budget gate runs before any Groq call, because the free account's
 * limits are shared across every visitor.
 */
export const POST: APIRoute = async ({ request, cookies }) => {
  const db = env.DB;
  const secret = env.SESSION_SECRET as string;
  const stubMode = env.AGENT_STUB === '1';

  // 1. Thread identity: a missing cookie is bootstrapped; a forged one is not.
  // The thread id is ALWAYS the bare uuid — the cookie carries its signature.
  let threadId: string;
  const existing = cookies.get('agent_thread')?.value;
  if (existing) {
    const verified = verifyThreadId(existing, secret);
    if (!verified) {
      return new Response(JSON.stringify({ error: 'Invalid session. Please reload.' }), {
        status: 401, headers: { 'Content-Type': 'application/json' },
      });
    }
    threadId = verified;
  } else {
    threadId = crypto.randomUUID();
  }
  const setCookie = () => {
    cookies.set('agent_thread', signThreadId(threadId, secret), {
      path: '/', httpOnly: true, secure: import.meta.env.PROD, sameSite: 'lax', maxAge: 60 * 60 * 24 * 30,
    });
  };

  // 2. Input validation.
  let message = '';
  try {
    const body = await request.json();
    message = String(body?.message ?? '');
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON body' }), {
      status: 400, headers: { 'Content-Type': 'application/json' },
    });
  }
  const trimmed = message.trim();
  if (!trimmed) {
    return new Response(JSON.stringify({ error: 'Message is required' }), {
      status: 400, headers: { 'Content-Type': 'application/json' },
    });
  }
  if (trimmed.length > MAX_MESSAGE_CHARS) {
    return new Response(JSON.stringify({ error: `Message too long (max ${MAX_MESSAGE_CHARS} characters)` }), {
      status: 400, headers: { 'Content-Type': 'application/json' },
    });
  }

  // 3. Per-thread throttle (runaway visitor guard).
  if (await checkSessionThrottle(db, threadId)) {
    return new Response(JSON.stringify({ error: 'Slow down a sec — too many messages.' }), {
      status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '60' },
    });
  }

  // 4. Global Groq budget (2 calls per turn: router + answer).
  const budget = await checkGroqBudget(db);
  const reservation = budget.allowed ? await consumeGroqBudget(db, 2) : { ok: false, exhausted: true };
  if (!reservation.ok) {
    setCookie();
    return streamEvents([
      { type: 'token', content: RESTING_MESSAGE },
      { type: 'done', products: [], resting: true },
    ]);
  }

  // 5. The graph.
  const tools = createAgentTools(db);
  const checkpointer = createD1Checkpointer(db);
  const models = stubMode ? createStubModels({}) : createGroqModels(env.GROQ_API_KEY as string);

  let graph;
  try {
    graph = buildAgentGraph({ routerModel: models.router as any, answerModel: models.answer as any, checkpointer }, tools);
  } catch (err) {
    console.error('agent graph build failed:', err);
    return new Response(JSON.stringify({ error: 'Assistant unavailable. Try again later.' }), {
      status: 500, headers: { 'Content-Type': 'application/json' },
    });
  }

  const config = { configurable: { thread_id: threadId } };
  const encoder = new TextEncoder();

  // 6. Stream tokens from the answer node, then one done event with the
  // products found (from state — never from the LLM's text).
  const body = new ReadableStream({
    async start(controller) {
      try {
        const stream = await graph.stream(
          { messages: [{ role: 'user', content: trimmed }] },
          { ...config, streamMode: 'messages' as const },
        );
        for await (const chunk of stream) {
          const [message, meta] = chunk as [any, any];
          if (meta?.langgraph_node !== 'answer') continue;
          const text = typeof message?.content === 'string' ? message.content : '';
          if (text) controller.enqueue(encoder.encode(sseEvent({ type: 'token', content: text })));
        }
        const snapshot = await graph.getState(config as any);
        const products = ((snapshot as any)?.values as typeof AgentState.State)?.products ?? [];
        controller.enqueue(encoder.encode(sseEvent({ type: 'done', products })));
      } catch (err) {
        console.error('agent stream failed:', err);
        controller.enqueue(encoder.encode(sseEvent({ type: 'error', content: 'Assistant hiccuped. Try again.' })));
      }
      controller.close();
    },
  });

  const res = new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    },
  });
  setCookie();
  return res;
};

/** GET /api/agent/?thread_id= — prior messages, for reload rehydration. */
export const GET: APIRoute = async ({ cookies, url }) => {
  const db = env.DB;
  const secret = env.SESSION_SECRET as string;
  const existing = cookies.get('agent_thread')?.value;
  const threadId = existing ? verifyThreadId(existing, secret) : null;
  if (!threadId && !url.searchParams.get('thread_id')) {
    return new Response(JSON.stringify({ messages: [] }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  }

  try {
    const checkpointer = createD1Checkpointer(db);
    const tools = createAgentTools(db);
    const models = createStubModels({});
    const graph = buildAgentGraph({ routerModel: models.router as any, answerModel: models.answer as any, checkpointer }, tools);
    const id = threadId ?? (url.searchParams.get('thread_id') as string);
    const snapshot = await graph.getState({ configurable: { thread_id: id } } as any);
    const messages = (((snapshot as any)?.values as typeof AgentState.State)?.messages ?? []).map((m: any) => ({
      role: m.getType?.() ?? m.role ?? 'user',
      content: typeof m.content === 'string' ? m.content : '',
    }));
    return new Response(JSON.stringify({ messages }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  } catch {
    return new Response(JSON.stringify({ messages: [] }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  }
};