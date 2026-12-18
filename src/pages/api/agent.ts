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

const MAX_MESSAGE_CHARS = 500;

/** SSE event frame. */
function sseEvent(payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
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

/**
 * POST /api/agent/, one shopping-assistant turn, streamed as SSE.
 */
export const POST: APIRoute = async ({ request, cookies }) => {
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

  // Rate limiting temporarily removed for testing (per-IP daily, per-session
  // daily/cooldown/throttle, global Groq budget). Re-add before production
  // launch - see AGENTS.md "Rate limiting (temporarily removed)".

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
      // visitor left: stop enqueueing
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