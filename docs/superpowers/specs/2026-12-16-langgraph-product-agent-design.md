# Design: LangGraph Product Recommendation Agent

Date: 2026-12-16
Status: Draft — awaiting approval

## Intent

Add an AI chatbot to softbuydeals.in that visitors can ask for product recommendations
in plain language ("best wireless headphones under 2k for gym"), and get back real
curated products from our D1 catalog with affiliate links.

**The why matters for how this gets built:** this is a portfolio/resume project for the
owner. So the implementation must be *genuinely* LangGraph — real nodes, conditional
routing, shared state, checkpointed conversations — not a single LLM call dressed up as
an agent. Being "a LangGraph project" is a success criterion, not an implementation detail.

## Goals

- Chat endpoint in the existing Cloudflare Worker (no new host), built on `@langchain/langgraph` (JS).
- A graph with: a router node that classifies intent, tool nodes that query D1, an answer
  node that writes the final reply with product cards, and conditional edges between them.
- Conversation memory across messages via a D1-backed LangGraph checkpointer (thread_id
  per visitor session), so a follow-up like "cheaper ones?" works.
- Streaming responses (SSE) so the reply feels alive; product recommendations arrive as
  structured cards (title, image, category, rating, affiliate link) that the frontend renders.
- Free Groq LLMs only (`openai/gpt-oss-120b` for the brain, `openai/gpt-oss-20b` for the
  cheap router step). No paid model calls.
- Zero new infrastructure, zero new cloud accounts.

## Non-goals

- Any features beyond the chatbot itself (guided quiz, wishlist, compare-later, deals
  alerts, guide questions) — explicitly deferred, owner will spec them later.
- Admin-side AI changes (the existing `generate-description`/`generate-review` Cloudflare
  AI endpoints stay as they are).
- Multilingual support; the agent answers in English only.
- Voice, images, or file uploads.
- Simulating "prices shown" — prices stay publicly hidden.

## Anti-goals (would count as failure even if it "works")

- Any response that leaks product prices to a public visitor (prices are admin/Telegram/Threads only).
- A fake graph (one node calling an LLM once with everything inlined).
- A second deployable service to babysit.
- Free-tier Groq quota getting burned by unauthenticated spam (needs rate limiting).
- Raw LLM internal reasoning ("reasoning" field from gpt-oss models) leaking into the UI.

## Constraints

- **Runtime:** Cloudflare Workers workerd, Node compat via `nodejs_compat` (already on).
  *Validated by spike on 2026-12-16:* `@langchain/langgraph` StateGraph + MessagesAnnotation
  runs in workerd (2-node graph executed in 661ms via local `wrangler dev`). Spike route
  deleted afterwards.
- **Models available on the owner's Groq free account** (listed via API): `openai/gpt-oss-120b`
  (131k ctx), `openai/gpt-oss-20b` (131k ctx), `qwen/qwen3.8-27b`. Tool-calling verified on
  `openai/gpt-oss-120b` (spike API test returned a `tool_calls` response correctly).
  NOTE: the older `llama-3.3-70b-versatile` is NOT available on this account.
- **Groq free tier is rate-limited** (order of ~30 req/min, ~1k requests/day) — the endpoint
  must rate limit before hitting the API.
- **Prices hidden publicly** — tools may use price internally for ranking/filtering, but the
  answer node must strip them from anything the user sees.
- **gpt-oss models emit a `reasoning` field** alongside content; only `content` may reach the UI.
- **D1 is the only datastore** — checkpoints and conversation history must live there
  (writes are cheap enough: D1 free tier is 100k writes/day; a chat turn is 1–2 writes).
- Bundle size grows (LangChain + LangGraph JS); acceptable for an SSR page but will be
  measured during implementation.

## Approaches considered

| Approach | What it is | Trade-offs |
|---|---|---|
| **A. LangGraph JS inside the Worker (CHOSEN)** | `@langchain/langgraph` + `@langchain/groq` in an Astro API route; graph nodes call Groq + D1 tools | Spike-validated on workerd; one deploy; free; real LangGraph showcase. Cost: JS LangGraph is less battle-tested than Python; Worker CPU limits cap graph depth (fine at our scale) |
| B. Python service elsewhere | FastAPI + Python LangGraph + Groq on Railway/Fly/VPS; Worker proxies | Full LangGraph power, but a second host to pay for, secure, and keep alive. Violates "zero new infrastructure" |
| C. Hand-rolled tool loop | Groq function-calling loop, no LangGraph | Smallest/fastest, but deliberately rejected: owner wants a real LangGraph project to show |

## Design

### Graph (the centerpiece)

```
START
  │
  ▼
router ── classifies intent via Groq tool call ──▶ conditional edges:
  │
  ├─▶ recommend       ┐
  ├─▶ compare         ├─▶ answer (streams reply + product cards) ──▶ END
  ├─▶ product_detail  │
  └─▶ smalltalk  ─────┘ (smalltalk answers directly, no tools)
```

- **router node** — `openai/gpt-oss-20b`, cheap/fast, bound to a `route` tool with enum
  `recommend | compare | product_detail | smalltalk` (+ optional extracted params:
  category, budget, comparison ids). Output: routing decision written to graph state.
- **recommend node** — calls `search_products` tool (D1 query by category/keyword/budget),
  writes matched products (with prices, for internal ranking) into state.
- **compare node** — when the user references multiple known products (by title or ids),
  calls `get_product_details` for each.
- **product_detail node** — single product Q&A ("is this any good?", "who is it for?"),
  calls `get_product_details`.
- **smalltalk node** — greetings/off-topic; answers directly, nudges back to shopping.
- **answer node** — `openai/gpt-oss-120b` with the tool results in context; streams the
  final natural-language reply AND emits the structured product list. Prices stripped here.
- **State** — LangGraph `MessagesAnnotation`-style state extended with
  `{ intent, products: [...], budget, category, thread_id }`.
- **Checkpointer** — a custom D1 checkpointer (`langgraph_checkpoints` table keyed by
  thread_id) so `graph.invoke(input, { configurable: { thread_id } })` resumes history.

### API

- `POST /api/agent/` — body `{ message, thread_id? }`. JSON accept → SSE stream:
  token deltas for the text, then a final `{ products: [...] }` event for card rendering.
  New visitors (no thread_id) get one generated and returned in the response + a
  **signed httpOnly `agent_thread` cookie** (HMAC via `SESSION_SECRET`, same infra
  pattern as the session cookie in `src/lib/session.ts`). **Chatting requires a valid
  signed cookie** — requests without one are rejected (the page creates it on first load).
- `GET /api/agent/?thread_id=...` — optional: returns prior messages for page reload
  (chat history rehydration).
- **Global Groq budget (DECIDED):** each chat turn costs 2 Groq calls (router + answer),
  and the free account's limits (~30 req/min, ~1k/day) are shared across all visitors, so
  per-IP limits alone cannot protect them. A **global daily counter in D1
  (`agent_groq_daily` table: date key + count, cap ~800/day)** is checked *before any
  Groq call*. When exhausted: `POST /api/agent/` returns a graceful message
  ("our assistant is resting today — browse the deals meanwhile"); the rest of the site is
  unaffected. A lightweight per-session throttle (e.g. 10 msg/min via the existing
  `rate_limits` D1 pattern) prevents single-visitor runaway usage on top.
- **Security** — no admin auth needed (public chat), but: input length cap (~500 chars),
  no prompt-injection path to admin data (tools only read the public product shape),
  Groq key as a Worker secret `GROQ_API_KEY` (already in local `.env` for dev).

### Frontend

- New page `/ask/` (public, linked from navbar) with a chat UI: message list, composer,
  product cards rendered from the final structured event.
- Streaming via `fetch` + `ReadableStream` reader (no extra deps; Astro page JS).
- Visual style matches existing site components (Button/Badge/ProductCard patterns).

### Data access (tools)

New `src/lib/agent/tools.ts` with tool implementations reading D1 via existing
`src/lib/db.ts` helpers:
- `search_products(query?, category?, max_budget?)` — LIKE/keyword match on title +
  description, category exact-ish match, price filter internally. Returns a bounded list
  (e.g. 6) with title/category/rating/image/affiliateUrl/price (price for internal use;
  answer node drops it).
- `get_product_details(id)` — full public product shape.
- `compare_products(ids[])` — details for 2–4 known products.
Tools exposed to the LLM as Zod-schema function definitions; internal execution stays
server-side.

### Models & prompts

- Router: `openai/gpt-oss-20b`, temperature 0, forced `route` tool call.
- Answer: `openai/gpt-oss-120b`, temperature ~0.4, streaming.
- System prompt establishes: enthusiastic deals-assistant persona, must only recommend
  products returned by tools (never invent products/links), never state prices, always
  include affiliate link with product mentions, keep replies short (2–4 sentences).
- Only `content` (not `reasoning`) is streamed or rendered.

### Files touched (new)

- `src/lib/agent/graph.ts` — the StateGraph definition + D1 checkpointer.
- `src/lib/agent/tools.ts` — D1 tool implementations.
- `src/lib/agent/prompts.ts` — system prompts.
- `src/pages/api/agent.ts` — POST/GET endpoint, rate limiting, SSE wiring.
- `src/pages/ask.astro` — chat UI page.
- `src/components/AgentChat.tsx` (or inline Astro island) — chat client.
- `wrangler.toml` — `GROQ_API_KEY` secret (set via `wrangler secret put`, not committed).
- `docs` updates in AGENTS.md.

## Left to the builder

- Exact prompt wording and few-shot examples for router/answer.
- Whether the router needs the query-arg extraction at all vs. letting the recommend node
  parse args from the raw user message (choose during implementation; prefer router args
  if it tests cleanly).
- Checkpointer table schema + retention/cleanup of old threads (daily cron or lazy expiry).
- UI details: card layout, empty states, error toasts.
- Bundle-size check after adding LangChain deps; if the route chunk exceeds ~1 MB, split
  the chat page into a lazy island so product pages stay untouched.
- Router model must be re-validated for tool-calling on `openai/gpt-oss-20b` (spike
  verified only the 120b model); if 20b tool-calling is flaky, route via 120b with a
  cheaper max_tokens instead.