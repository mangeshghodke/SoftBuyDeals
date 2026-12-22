import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { AgentState, buildAgentGraph, createGroqModels } from '../../lib/agent/graph';
import { createStubModels } from '../../lib/agent/stub';
import { createAgentTools } from '../../lib/agent/tools';
import { createD1Checkpointer } from '../../lib/agent/checkpointer';
import { signThreadId, verifyThreadId, isLegacyThreadCookie, SESSION_TTL_MS } from '../../lib/agent/thread-cookie';
import { scrubPrices } from '../../lib/agent/sanitize';
import { createWorkersAIEmbedder, hashEmbed, type Embedder } from '../../lib/agent/rag';
import { buildSupervisorGraph } from '../../lib/agent/supervisor';
import {
  checkGroqBudget,
  consumeGroqBudget,
  releaseGroqBudget,
  checkSessionThrottle,
  checkSessionDaily,
  checkSessionCooldown,
  checkIpDaily,
  IP_DAILY_CAP,
  SESSION_DAILY_CAP,
  SESSION_COOLDOWN_MS,
} from '../../lib/agent/budget';

const MAX_MESSAGE_CHARS = 500;
const RESTING_MESSAGE =
  'Our assistant is resting today, it has answered a lot of queries! Browse the deals meanwhile and come back tomorrow.';

/** SSE event frame. */
function sseEvent(payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function restingResponse(cookieValue: string | null): Response {
  const headers: Record<string, string> = {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  };
  if (cookieValue) headers['Set-Cookie'] = cookieValue;
  return new Response(`data: ${JSON.stringify({ type: 'token', content: RESTING_MESSAGE })}\n\ndata: ${JSON.stringify({ type: 'done', products: [], resting: true, content: RESTING_MESSAGE })}\n\n`, {
    status: 200,
    headers,
  });
}

/**
 * Config reaches the worker through different doors per environment (wrangler
 * dev injects into env, astro dev only exposes import.meta.env). The built
 * worker has neither unless the var was deliberately set.
 */
function numCfg(key: string, fallback: number): number {
  const raw = (env as any)?.[key] ?? (import.meta.env as any)?.[key];
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function clientIp(request: Request, clientAddress?: string): string {
  return clientAddress || request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || 'unknown';
}

/**
 * POST /api/agent/, one shopping-assistant turn, streamed as SSE.
 *
 * Order matters: cookie gate -> length check -> per-IP quota (a cookie-less
 * client gets a fresh thread each request, so thread throttles alone can't
 * stop a shared-budget drain) -> thread throttle -> budget -> (llm).
 */
export const POST: APIRoute = async ({ request, cookies, clientAddress }) => {
  const db = env.DB;
  const secret = env.SESSION_SECRET as string;
  // Stub mode must resolve in every environment: wrangler dev injects the flag
  // into the worker env, astro dev only exposes it via process.env, and the
  // built worker has neither unless someone set the secret on purpose.
  // Stub flag reaches the code through different doors per environment:
  // wrangler dev injects it into the worker env, astro dev exposes it only on
  // import.meta.env, and the built worker has neither unless deliberately set.
  const stubFlag = String(
    (env as any).AGENT_STUB ?? (import.meta.env as any)?.AGENT_STUB ?? process.env?.AGENT_STUB ?? '',
  );
  const stubMode = stubFlag === '1' && !import.meta.env?.PROD;

  // 1. Thread identity: a missing OR EXPIRED cookie is bootstrapped into a brand
  // new conversation (every new session = empty history); only a forged
  // signature is rejected. The thread id is ALWAYS the bare uuid, the cookie
  // carries id + issue time + signature.
  const sessionTtlMs = numCfg('AGENT_SESSION_TTL_MS', SESSION_TTL_MS);
  let threadId: string;
  const existing = cookies.get('agent_thread')?.value;
  if (existing) {
    if (isLegacyThreadCookie(existing)) {
      // pre-TTL cookie: an expired session, migrate it to a fresh conversation
      threadId = crypto.randomUUID();
    } else {
      const verified = verifyThreadId(existing, secret, sessionTtlMs);
      if (!verified) {
        return new Response(JSON.stringify({ error: 'Invalid session. Please reload.' }), {
          status: 401, headers: { 'Content-Type': 'application/json' },
        });
      }
      threadId = verified.stale ? crypto.randomUUID() : verified.id;
    }
  } else {
    threadId = crypto.randomUUID();
  }
  const cookieValue = `agent_thread=${signThreadId(threadId, secret)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 24 * 30}`;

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

  // 3. Per-IP daily quota, the guard that actually stops a budget drain.
  const ip = clientIp(request, clientAddress);
  if (!(await checkIpDaily(db, ip, IP_DAILY_CAP))) {
    return new Response(JSON.stringify({ error: 'Daily chat limit reached for today. Come back tomorrow!' }), {
      status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '3600' },
    });
  }

  // 4. Per-session guards: a conversation is one thread, so a new visit starts
  // with a fresh allowance. Daily cap, then the cooldown delay that keeps the
  // shared free-tier quota survivable (0 in e2e via AGENT_SESSION_COOLDOWN_MS).
  if (!(await checkSessionDaily(db, threadId, SESSION_DAILY_CAP))) {
    return new Response(JSON.stringify({ error: 'This chat has reached today’s message limit. Start a new chat!' }), {
      status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '3600' },
    });
  }
  const cooldownMs = numCfg('AGENT_SESSION_COOLDOWN_MS', SESSION_COOLDOWN_MS);
  const wait = await checkSessionCooldown(db, threadId, cooldownMs);
  if (wait != null) {
    return new Response(JSON.stringify({ error: `Give me a few seconds, your next answer is ready in ~${wait}s.` }), {
      status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': String(wait) },
    });
  }
  if (await checkSessionThrottle(db, threadId)) {
    return new Response(JSON.stringify({ error: 'Slow down a sec, too many messages.' }), {
      status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '60' },
    });
  }

  // 5. Global Groq budget (2 calls per turn: router + answer). Stub mode never
  // calls Groq, so it must not consume the real quota, otherwise e2e runs eat
  // the production budget and the tests themselves trip the resting path.
  if (!stubMode) {
    const budget = await checkGroqBudget(db);
    const reservation = budget.allowed ? await consumeGroqBudget(db, 2) : { ok: false, exhausted: true };
    if (!reservation.ok) {
      return restingResponse(cookieValue);
    }
  }

  // 6. The graph.
  let graph;
  try {
    const embed: Embedder = stubMode
      ? hashEmbed
      : (env as any).AI
        ? createWorkersAIEmbedder((env as any).AI)
        : hashEmbed;
    const tools = createAgentTools(db, { embed, enableSemantic: true });
    const checkpointer = createD1Checkpointer(db);
    const models = stubMode
      ? createStubModels({
          // e2e can drive the graph through a scripted intent (default smalltalk)
          intent: String((env as any).AGENT_STUB_INTENT ?? (import.meta.env as any)?.AGENT_STUB_INTENT ?? ''),
        })
      : createGroqModels(env.GROQ_API_KEY as string);
    const deps = { routerModel: models.router as any, answerModel: models.answer as any, checkpointer };
    const supervisorFlag = String(
      (env as any).AGENT_SUPERVISOR ?? (import.meta.env as any)?.AGENT_SUPERVISOR ?? '',
    );
    graph = supervisorFlag === '1'
      ? buildSupervisorGraph(deps, tools)
      : buildAgentGraph(deps, tools);
  } catch (err) {
    console.error('agent graph build failed:', err);
    await releaseGroqBudget(db, 2); // nothing was spent, give the slots back
    return new Response(JSON.stringify({ error: 'Assistant unavailable. Try again later.' }), {
      status: 500, headers: { 'Content-Type': 'application/json' },
    });
  }

  const config = { configurable: { thread_id: threadId } };
  const encoder = new TextEncoder();

  // 7. Stream tokens from the answer node (prices scrubbed server-side), then
  // one done event with the products found (from state, never from LLM text).
  let aborted = false;
  const body = new ReadableStream({
    async start(controller) {
      const enqueue = (payload: Record<string, unknown>) => {
        if (!aborted) controller.enqueue(encoder.encode(sseEvent(payload)));
      };
      try {
        const stream = await graph.stream(
          { messages: [{ role: 'user', content: trimmed }] },
          { ...config, streamMode: 'messages' as const },
        );
        for await (const chunk of stream) {
          if (aborted) break;
          const [message, meta] = chunk as [any, any];
          if (meta?.langgraph_node !== 'answer') continue;
          const text = typeof message?.content === 'string' ? message.content : '';
          if (text) enqueue({ type: 'token', content: scrubPrices(text) });
        }
        if (!aborted) {
          const snapshot = await graph.getState(config as any);
          const state = (snapshot as any)?.values as typeof AgentState.State;
          enqueue({ type: 'done', products: state?.products ?? [], docs: state?.docs ?? [] });
        }
      } catch (err) {
        console.error('agent stream failed:', err);
        await releaseGroqBudget(db, 2);
        enqueue({ type: 'error', content: 'Assistant hiccuped. Try again.' });
      }
      if (!aborted) {
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      }
    },
    cancel() {
      // visitor left: stop enqueueing and release the unused budget slots
      aborted = true;
    },
  });

  const res = new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'Set-Cookie': cookieValue,
    },
  });
  return res;
};

/** GET /api/agent/, prior messages for reload rehydration (real turns only). */
export const GET: APIRoute = async ({ cookies }) => {
  const db = env.DB;
  const secret = env.SESSION_SECRET as string;
  const existing = cookies.get('agent_thread')?.value;
  // A stale cookie's history is never served, the fresh session starts empty.
  const verified = existing ? verifyThreadId(existing, secret, numCfg('AGENT_SESSION_TTL_MS', SESSION_TTL_MS)) : null;
  const threadId = verified && !verified.stale ? verified.id : null;

  if (!threadId) {
    return new Response(JSON.stringify({ messages: [] }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  }

  try {
    const checkpointer = createD1Checkpointer(db);
    const tuple = await checkpointer.getTuple({ configurable: { thread_id: threadId } });
    // Deserialized messages may be class instances (getType) or plain objects
    // (role/_getType) depending on the serde roundtrip, accept all shapes.
    const raw = (tuple?.checkpoint as any)?.channel_values?.messages ?? [];
    const messages = raw
      .map((m: any) => {
        const type = String(m?.getType?.() ?? m?._getType?.() ?? m?.role ?? '');
        return { role: type === 'human' || type === 'user' ? 'user' : 'assistant', content: typeof m?.content === 'string' ? m.content : '' };
      })
      .filter((m: any) => m.content);
    return new Response(JSON.stringify({ messages }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  } catch {
    return new Response(JSON.stringify({ messages: [] }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  }
};