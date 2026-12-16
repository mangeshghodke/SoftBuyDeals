# LangGraph Product Agent Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a genuine LangGraph chatbot to softbuydeals.in that recommends real D1 products with affiliate links, powered by free Groq models, deployed inside the existing Cloudflare Worker.

**Architecture:** A LangGraph JS StateGraph with a router node (gpt-oss-20b classifies intent) that conditionally routes to recommend/compare/product_detail/smalltalk nodes, tools that query D1, and a streaming answer node (gpt-oss-120b); conversation state persisted via a custom D1 checkpointer; conversation memory is per signed-cookie thread.

**Tech Stack:** Astro on Cloudflare Workers, `@langchain/langgraph` + `@langchain/groq` (already installed), D1, Groq free-tier models (`openai/gpt-oss-120b`, `openai/gpt-oss-20b`), vitest (unit tests), Playwright (e2e, project convention).

**Spec:** `docs/superpowers/specs/2026-12-16-langgraph-product-agent-design.md`

## Global Constraints

- Runtime is Cloudflare workerd (`nodejs_compat` on). LangGraph JS in workerd validated by spike 2026-12-16.
- Models: router `openai/gpt-oss-20b` (re-validate tool-calling; if flaky use `openai/gpt-oss-120b` with `max_tokens: 200`); answer `openai/gpt-oss-120b`, temperature `0.4`, streaming.
- Prices never public: tools may use `price`/`originalPrice` internally; every public output strips them. Public fields: `{ id, title, category, rating, imageUrl, affiliateUrl, coupon }`.
- Never invent products: the answer node may only reference products present in graph state.
- Input cap 500 chars; no cookie → reject; budget exhausted → graceful message, site unaffected.
- Global Groq budget: D1 daily counter, cap 800/day, checked before any Groq call.
- Groq key comes from Worker secret `GROQ_API_TOKEN`→ **`GROQ_API_KEY`** (already in local `.env`).
- Thread cookie `agent_thread`: HMAC-signed (via `SESSION_SECRET`), httpOnly, created by `/ask/` on first load.
- Per-session throttle: 10 messages/minute via the existing `rate_limits` D1 table pattern (`src/lib/rate-limit.ts`).
- API: `POST /api/agent/` (`{message, thread_id?}` → SSE: token deltas then final `{products}`), `GET /api/agent/?thread_id=` (history).
- Page: `/ask/` (public, linked from navbar).

## Review Focus

1. **Groq daily quota exhausted mid-conversation** — each turn costs 2 calls; budget must be checked before *both* calls; exhausted turns stream the graceful resting message instead of erroring (owned by Tasks 5–6, tested in Task 5).
2. **LLM hallucinates a product or link** — final `products` payload must come from state, not LLM text; test asserts a stub LLM citing an unknown product yields no cards for it (Task 4).
3. **Concurrent requests racing the last budget slot** — D1 increment must be atomic (`UPDATE ... WHERE count < cap`); test with two interleaved calls at cap-1 (Task 5).
4. **Price leak** — unit test asserts `getPublicProduct` strips `price`/`originalPrice`; e2e asserts streamed payload contains no `₹` (Tasks 1, 7).
5. **Tampered/absent thread cookie** — unsigned/forged `agent_thread` rejected 401; missing cookie rejected before any Groq call (Task 6).

---

### Task 1: Unit test scaffolding + public product shape + signed thread cookie

**Files:**
- Create: `vitest.config.ts`
- Create: `src/lib/agent/public.ts`
- Create: `src/lib/agent/thread-cookie.ts`
- Test: `tests/unit/agent/public.test.ts`
- Test: `tests/unit/agent/thread-cookie.test.ts`
- Modify: `package.json` (add `test:unit` script + vitest devDependency)

**Interfaces:**
- Consumes: `Product` from `src/lib/db.ts`; `SITE_URL` from `src/config.ts`.
- Produces:
  - `getPublicProduct(p: Product): PublicProduct` — returns `{ id, title, category, rating, imageUrl, affiliateUrl, coupon }` only.
  - `export type PublicProduct = { id: string; title: string; category: string; rating: string; imageUrl: string; affiliateUrl: string; coupon: string }`
  - `signThreadId(id: string, secret: string): string` — HMAC-SHA256 of `id`, returns `id.signatureHex`.
  - `verifyThreadId(signed: string, secret: string): string | null` — returns `id` if valid, else `null`.

- [ ] **Step 1: Install vitest**
```bash
npm install -D vitest@^3
```
Add script `"test:unit": "vitest run"` to package.json.

- [ ] **Step 2: Write vitest.config.ts**

Include only `tests/unit/**/*.test.ts`, environment `node`.

- [ ] **Step 3: Write failing tests for `getPublicProduct`** (`tests/unit/agent/public.test.ts`)

Use a fake `Product` with every field populated including `price: '₹ 499'`, `originalPrice: '₹ 999'`, `review`, `description`, `amazonUrl`. Assert: result deep-equals exactly the 7 public fields; `Object.keys(result)` excludes `price`, `originalPrice`, `description`, `amazonUrl`.

- [ ] **Step 4: Write failing tests for `signThreadId`/`verifyThreadId`** (`tests/unit/agent/thread-cookie.test.ts`)

Assert: `verifyThreadId(signThreadId('abc', 's'), 's') === 'abc'`; tampering the signature half returns `null`; wrong secret returns `null`; missing `.` separator returns `null`; a cookie of form `id.signature-of-different-id` returns `null`.

- [ ] **Step 5: Run tests, expect FAIL**
Run: `npm run test:unit`
Expected: FAIL — `Cannot find module '../src/lib/agent/public'` (modules don't exist yet).

- [ ] **Step 6: Implement `src/lib/agent/public.ts`**

`getPublicProduct` picks exactly the 7 public fields off the product. No other logic.

- [ ] **Step 7: Implement `src/lib/agent/thread-cookie.ts`**

Use `node:crypto` `createHmac('sha256', secret).update(id).digest('hex')`. `signThreadId` returns `${id}.${sig}`. `verifyThreadId` splits on the LAST `.` (thread ids are alphanumeric, signatures are hex, so split on first `.` is fine — note ids contain no dots), recomputes, compares with `timingSafeEqual` on equal-length buffers.

- [ ] **Step 8: Run tests, expect PASS**
Run: `npm run test:unit`
Expected: PASS (all 2 files).

- [ ] **Step 9: Commit**
```bash
git add vitest.config.ts src/lib/agent/ package.json package-lock.json tests/unit/
git commit -m "feat(agent): test scaffolding, public product shape, signed thread cookie"
```

### Task 2: Agent D1 tools (search / details / compare)

**Files:**
- Create: `src/lib/agent/tools.ts`
- Test: `tests/unit/agent/tools.test.ts`

**Interfaces:**
- Consumes: `getProducts, getProductById` from `src/lib/db.ts`; `getPublicProduct` (Task 1).
- Produces:
  - `createAgentTools(db: D1Like): AgentToolImpls`
  - `export type D1Like = { prepare(sql: string): { bind(...args: unknown[]): { first(): Promise<any>; all(): Promise<{ results: any[] }>; run(): Promise<any> } } }`
  - `export type AgentToolImpls = { searchProducts(args: { query?: string; category?: string; maxBudget?: number }): Promise<PublicProduct[]>; getProductDetails(id: string): Promise<PublicProduct | null>; compareProducts(ids: string[]): Promise<PublicProduct[]> }`

- [ ] **Step 1: Write failing tests** (`tests/unit/agent/tools.test.ts`)

Fake db: an in-memory array of ~8 products (mix: 2 Electronics with prices ₹1500/₹2500, 1 Electronics ₹4500, 1 "Home & Kitchen", 1 with trailing-space category `"Shoes "`, 1 with no image, 1 no affiliateUrl). Implement fake `prepare` translating exactly these queries: `SELECT * FROM products ORDER BY createdAt DESC` (return all), `SELECT * FROM products WHERE id = ?` (return one or null). Assert:
  - `searchProducts({ query: 'headphones-ish match on title' })` returns only title matches, `length <= 6`
  - `searchProducts({ category: 'electronics', maxBudget: 2500 })` returns the 2 in-budget electronics (case/space-insensitive category match)
  - `getProductDetails(missingId)` resolves `null`
  - `compareProducts([id1, id2])` returns 2 public products in requested order
  - every returned product passes `'price' in p === false` (via Task 1's `getPublicProduct`)

- [ ] **Step 2: Run test, expect FAIL**
Run: `npm run test:unit -- tools`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement `createAgentTools(db)` in `src/lib/agent/tools.ts`**

`searchProducts`: load all products via `getProducts(db)`; score by title keyword overlap (`query` lowercased, split on spaces, ≥1 token match), filter by category (case/insensitive, trimmed), filter by `maxBudget` using `parsePrice` on `price`; sort by rating desc then price asc; map through `getPublicProduct`; cap 6. `getProductDetails`: `getProductById` then `getPublicProduct` or `null`. `compareProducts`: `getProductById` each id, dedupe, cap 4, public shape. No price may appear in returned objects.

- [ ] **Step 4: Run test, expect PASS** — `npm run test:unit -- tools`

- [ ] **Step 5: Commit**
```bash
git add src/lib/agent/tools.ts tests/unit/agent/tools.test.ts
git commit -m "feat(agent): D1-backed product tools (search/details/compare)"
```

### Task 3: D1 checkpointer for LangGraph conversations

**Files:**
- Create: `src/lib/agent/checkpointer.ts`
- Test: `tests/unit/agent/checkpointer.test.ts`

**Interfaces:**
- Consumes: `BaseCheckpointSaver`, `JsonPlusSerializer` (verify exact export names from `@langchain/langgraph` in Step 1) ; `D1Like` (Task 2).
- Produces:
  - `createD1Checkpointer(db: D1Like): BaseCheckpointSaver` — persists checkpoints to D1 table `langgraph_checkpoints(thread_id TEXT, checkpoint_id TEXT, checkpoint_json TEXT, metadata_json TEXT, PRIMARY KEY(thread_id, checkpoint_id))` and pending writes to `langgraph_writes(thread_id TEXT, checkpoint_id TEXT, task_id TEXT, idx INTEGER, channel TEXT, value_json TEXT, PRIMARY KEY(thread_id, checkpoint_id, task_id, idx))`.

- [ ] **Step 1: Verify LangGraph JS exports in the installed version**
Run: `node -e "import('@langchain/langgraph').then(m=>console.log(Object.keys(m).filter(k=>/Checkpoint|Serializer|Saver/.test(k)).join('\n')))"`
Note which names exist. If `JsonPlusSerializer` doesn't exist, use the package's default serializer export. Record the choice in a comment in the file.

- [ ] **Step 2: Write failing test** (`tests/unit/agent/checkpointer.test.ts`)

Fake D1: TWO different in-memory maps (simulating two isolates/requests) sharing the same rows object — copy-on-read semantics not needed, just shared storage. Test: build a 2-node graph (same `draft`/`finalize` shape as the spike), compile with the D1 checkpointer, `invoke({messages:[user]}, {configurable:{thread_id:'t1'}})` via db-A; then `invoke({messages:[user2]}, {configurable:{thread_id:'t1'}})` via a fresh graph+db-B; assert the second run's final message count grows (history present, ≥3 messages) proving the checkpoint resumed from D1. Also assert `getTuple` returns a checkpoint whose serialized channels round-trip (no `undefined` channels).

- [ ] **Step 3: Run test, expect FAIL** — module not found.

- [ ] **Step 4: Implement `createD1Checkpointer(db)`**

Extend `BaseCheckpointSaver`; methods:
- `put(config, checkpoint, metadata)`: serialize checkpoint with the serializer's `dumpsTyped` (string form) → insert row `(thread_id, checkpoint_id, checkpoint_json, metadata_json)`.
- `putWrites(config, writes, taskId)`: insert each write.
- `getTuple(config)`: select newest row by thread_id (max rowid), return `{ config: {...config, configurable: {...config.configurable, checkpoint_ns, checkpoint_id}}, checkpoint: parsed, metadata: parsed, pendingWrites: [...] }`.
- `list` (if abstract): yield saved tuples for the thread.

Use `createHmac`-free plain JSON storage. All SQL through the same fake-friendly `db.prepare` interface.

- [ ] **Step 5: Run test, expect PASS** — `npm run test:unit -- checkpointer`

- [ ] **Step 6: Commit**
```bash
git add src/lib/agent/checkpointer.ts tests/unit/agent/checkpointer.test.ts
git commit -m "feat(agent): D1-backed LangGraph checkpointer"
```

### Task 4: The agent graph (router → tool nodes → answer node)

**Files:**
- Create: `src/lib/agent/graph.ts`
- Create: `src/lib/agent/prompts.ts`
- Create: `src/lib/agent/stub.ts`
- Test: `tests/unit/agent/graph.test.ts`

**Interfaces:**
- Consumes: `createAgentTools`/`AgentToolImpls` (Task 2); `getPublicProduct` (Task 1); LangGraph primitives (`StateGraph`, `START`, `END`, `MessagesAnnotation`, `tool`-style node helpers as available); `@langchain/core` base chat model types.
- Produces:
  - `export type AgentGraphDeps = { routerModel: BaseChatModel; answerModel: BaseChatModel; checkpointer?: BaseCheckpointSaver }`
  - `buildAgentGraph(deps: AgentGraphDeps, tools: AgentToolImpls): CompiledGraph` — pure construction, no env/db access inside.
  - `createGroqModels(apiKey: string): { router: ChatGroq; answer: ChatGroq }` — router `openai/gpt-oss-20b` (temp 0), answer `openai/gpt-oss-120b` (temp 0.4, `streaming: true`).
  - `createStubModels(): { router, answer }` (in `stub.ts`) — scripted fakes for e2e/tests; router forces a configured intent, answer streams a fixed reply and records received tool context.

- [ ] **Step 1: Write failing tests** (`tests/unit/agent/graph.test.ts`)

Fake models: router stub returns a `route` tool call with `intent` per a `stubIntent` variable; answer stub returns fixed content + captures the final message list. Assert:
  - `intent=recommend` → `searchProducts` called; graph result `products` in state are `PublicProduct`s and contain no price field
  - `intent=compare` (router also emits `ids`) → `getProductDetails`/compare called for those ids
  - `intent=product_detail` (router emits one id) → single product in state
  - `intent=smalltalk` → no tool invoked, answer produced directly
  - **hallucination guard:** answer stub cites "PRODUCT-XYZ" not in tool results; assert the graph's structured `products` output still contains ONLY state products (the structured payload is derived from state, never from answer text)

- [ ] **Step 2: Run test, expect FAIL** — module not found.

- [ ] **Step 3: Implement `src/lib/agent/prompts.ts`**

Exports: `ROUTER_SYSTEM_PROMPT` (tool description with the 4-intent enum: `recommend | compare | product_detail | smalltalk`), `ANSWER_SYSTEM_PROMPT` (persona: enthusiastic deals assistant; must ONLY mention products present in the provided tool context; never state prices; always attach the product's affiliate link when mentioning it; replies 2–4 sentences plain text). Both plain string constants.

- [ ] **Step 4: Implement `src/lib/agent/graph.ts`**

- `AgentState = typeof MessagesAnnotation.State & { intent?: string; budget?: string; products: PublicProduct[] }`
- Nodes: `router` (bind routerModel to the `route` tool, force tool call, write `intent` + extracted args to state), `recommend` (call `tools.searchProducts`, append a tool message, set `products`), `compare` (call `tools.compareProducts(ids)`), `productDetail` (call `tools.getProductDetails(id)`), `smalltalk` (no-op passthrough), `answer` (invoke answerModel with system prompt + messages + tool context, write assistant message; `products` in state already set — final payload derived from state).
- Edges: `START→router`; router conditional by `state.intent` to the four nodes; all four → `answer` → `END`. (Smalltalk reaches `answer` directly.)
- `buildAgentGraph` wires it all, compiles with `deps.checkpointer` when provided. All Groq/env access stays in `createGroqModels` — `buildAgentGraph` takes models as params only.

- [ ] **Step 5: Implement `src/lib/agent/stub.ts`**

`createStubModels(scripted: { intent?: string; args?: Record<string, unknown>; answer?: string })` returns fake chat models whose `invoke`/`stream` satisfy LangChain's interface for tests (tool call for router; `stream` yields `{message:{content}}` chunks + `on_chat_model_stream` events for the answer). Keep it ~40 lines; workerd-safe, no Node-only imports.

- [ ] **Step 6: Validate router model tool-calling on Groq (spec risk check)**
Run a throwaway node script calling `openai/gpt-oss-20b` with the `route` tool via `@langchain/groq` and the local `GROQ_API_KEY` from `.env`. If tool calls fail, switch `createGroqModels`'s router to `openai/gpt-oss-120b` with `max_tokens: 200` and note the swap in the commit. Delete the script after.

- [ ] **Step 7: Run test, expect PASS** — `npm run test:unit -- graph`

- [ ] **Step 8: Commit**
```bash
git add src/lib/agent/graph.ts src/lib/agent/prompts.ts src/lib/agent/stub.ts tests/unit/agent/graph.test.ts
git commit -m "feat(agent): LangGraph router/tool/answer graph with stub models"
```

### Task 5: Global Groq budget + session throttle

**Files:**
- Create: `src/lib/agent/budget.ts`
- Test: `tests/unit/agent/budget.test.ts`

**Interfaces:**
- Consumes: `D1Like` (Task 2).
- Produces:
  - `checkGroqBudget(db: D1Like): Promise<{ allowed: boolean; remaining: number }>` — reads today's count; does NOT write.
  - `consumeGroqBudget(db: D1Like, n = 1): Promise<{ ok: boolean; exhausted: boolean }>` — atomic increment capped at `GROQ_DAILY_CAP = 800`; returns `{ok:false, exhausted:true}` when already at cap.
  - `export const GROQ_DAILY_CAP = 800`
  - `checkSessionThrottle(db: D1Like, threadId: string): Promise<boolean>` — `true` when over 10 msg/min; key `agent:throttle:{threadId}`, window 60_000, max 10 (reuses `checkRateLimit` from `src/lib/rate-limit.ts` — reuse that function, write no new SQL if avoidable; may add a thin wrapper).

- [ ] **Step 1: Write failing tests** (`tests/unit/agent/budget.test.ts`)

Fake D1 table `agent_groq_daily(day TEXT PRIMARY KEY, count INTEGER)`. Fake supports the two SQL statements used (`SELECT ... WHERE day=?`; `UPDATE agent_groq_daily SET count = count + 1 WHERE day = ? AND count < 800`, then re-SELECT; and INSERT OR IGNORE). Assert:
  - fresh day → `checkGroqBudget` allowed, remaining 800
  - after `consumeGroqBudget` ×5 → remaining 795
  - at cap: set count=800 → `consumeGroqBudget` returns `{ok:false, exhausted:true}` and count stays 800
  - **race test:** simulate the UPDATE matching 0 rows (count at cap) → returns exhausted even though check passed moments before
  - new day key (`YYYY-MM-DD` UTC) starts fresh after yesterday's count=800
  - throttle: 11th call within a minute returns `true` (throttled)

- [ ] **Step 2: Run test, expect FAIL** — module not found.

- [ ] **Step 3: Implement `src/lib/agent/budget.ts`**

Day key: `new Date().toISOString().slice(0,10)`. `consumeGroqBudget`: ensure row (`INSERT OR IGNORE ... (day, 0)`), atomic `UPDATE ... WHERE day=? AND count<?` capped, re-SELECT; `ok = changes > 0`. On exhausted, no further increments. `checkGroqBudget` selects count. Throttle wraps `checkRateLimit(db, 'agent:throttle:'+threadId, 10, 60_000)`; returns `true` when it reports limited.

- [ ] **Step 4: Run test, expect PASS** — `npm run test:unit -- budget`

- [ ] **Step 5: Commit**
```bash
git add src/lib/agent/budget.ts tests/unit/agent/budget.test.ts
git commit -m "feat(agent): atomic global Groq daily budget + session throttle"
```

### Task 6: `/api/agent/` endpoint (POST SSE + GET history)

**Files:**
- Create: `src/pages/api/agent.ts`
- Modify: `src/pages/ask.astro` (cookie set on load — minimal placeholder page OK until Task 7)

**Interfaces:**
- Consumes: `buildAgentGraph`, `createGroqModels`, `createStubModels` (Task 4); `createAgentTools` (Task 2); `createD1Checkpointer` (Task 3); `checkGroqBudget`, `consumeGroqBudget`, `checkSessionThrottle` (Task 5); `signThreadId`, `verifyThreadId` (Task 1); `getSetting`/list of prior messages via checkpointer `getTuple`.
- Produces:
  - `POST /api/agent/`: accepts JSON `{message, thread_id?}`. Streams `text/event-stream`: `data: {"type":"token","content":"..."}` deltas, then `data: {"type":"done","products":PublicProduct[]}`.
  - `GET /api/agent/?thread_id=`: `{ messages: [...] }` history rows.
  - Cookie `agent_thread` set (signed) when absent; unverifiable cookies rejected `401 {"error":"invalid session"}` before any Groq call.
  - Message over 500 chars → `400`.
  - Throttled (10/min) → `429`.
  - Budget exhausted → stream graceful message: `{"type":"token","content":"Our assistant is resting today…"}` then done with empty products — NOT an error.
  - `AGENT_STUB=1` env → uses `createStubModels()` instead of Groq models (e2e deterministic; never set in production).

- [ ] **Step 1: Implement the endpoint** (`src/pages/api/agent.ts`)

Order inside POST: (1) read+verify `agent_thread` cookie → 401 if bad/missing (sign a new one if absent); (2) parse+length-check message; (3) `checkSessionThrottle` → 429; (4) `checkGroqBudget` → if exhausted, stream resting message; (5) `consumeGroqBudget(db, 2)` → if exhausted on the atomic step, stream resting message; (6) create tools + checkpointer, `createStubModels()` when `env.AGENT_STUB`, else `createGroqModels(env.GROQ_API_KEY)`; (7) `graph.stream(...)` writing SSE deltas; (8) final `done` event with `getPublicProduct`-mapped products from final state.

GET: resolve thread from cookie/query, read checkpointer `getTuple` for the thread, return messages as `{role, content}` array.

- [ ] **Step 2: Manual smoke test with the stub**
Extend the Task-4-style spike: run `npm run build && wrangler dev` with `AGENT_STUB=1`, `GROQ_API_KEY` unset, and `curl -N -X POST localhost:8788/api/agent/ -H 'Content-Type: application/json' -d '{"message":"headphones"}'` (cookie auto-set by... verify: endpoint itself should set cookie if missing — assert `Set-Cookie: agent_thread` present, tokens stream, events end with `done`). Kill the server after. Note: cookie verification for a MISSING cookie — decide: create-and-allow (cookie bootstrap) — record the decision in the file comment; tampered cookie → 401.

- [ ] **Step 3: e2e test (stubbed) of the whole HTTP contract** (`tests/e2e/agent-api.spec.ts`)

Playwright `request` against `AGENT_STUB=1` dev server: POST without cookie → 200 + Set-Cookie; repeat POST with cookie → streams `token` then `done`; POST with `agent_thread=xyz.tampered` → 401; POST 501-char message → 400; 11 rapid POSTs → 429. Delete any scratch spike files first.

- [ ] **Step 4: Run e2e**
Run: `npm run test:e2e -- agent-api` (dev server with `AGENT_STUB=1` — set it in the test's `webServer` env by extending `playwright.config.ts`'s webServer command to `AGENT_STUB=1 npm run dev ...`; guard: leave default command unchanged, add an `env` entry only when a local `.env.e2e` is absent — simplest: set `AGENT_STUB=1` unconditionally for `npm run test:e2e` runs, documented in package.json as a separate script `"test:e2e": "AGENT_STUB=1 playwright test"`).
Expected: PASS.

- [ ] **Step 5: Commit**
```bash
git add src/pages/api/agent.ts tests/e2e/agent-api.spec.ts package.json playwright.config.ts
git commit -m "feat(agent): /api/agent SSE endpoint with budget guard, throttle, stub mode"
```

### Task 7: `/ask/` chat UI + navbar link

**Files:**
- Create: `src/pages/ask.astro`
- Modify: `src/components/Navbar.astro` (add `/ask/` link)
- Test: `tests/e2e/agent-ui.spec.ts`

**Interfaces:**
- Consumes: `POST /api/agent/` + `GET /api/agent/` contract (Task 6); existing components (`Button`, `ProductCard` patterns, `BaseLayout`).
- Produces: page `/ask/` with: message list, composer (`input` + send `Button`), streaming bubble, product cards (title/image/category/rating/affiliate link — no price), budget-resting banner when `done` has empty products and the resting text; navbar entry labeled **"Ask AI"**.

- [ ] **Step 1: Bundle-size check before writing UI**
Run: `npm run build` then inspect the server bundle for the `/api/agent` chunk size (`ls -la dist/server/`). If the agent chunk (LangGraph+LangChain) exceeds ~1 MB, the chat page must be a lazy client island (`client:load` island importing the agent script only) so product pages don't pay for it. Record the number in the commit message.

- [ ] **Step 2: Write failing e2e** (`tests/e2e/agent-ui.spec.ts`)

Stub-mode e2e: goto `/ask/` → assert composer visible, navbar link labeled "Ask AI" exists; type "wireless headphones" → send → assert a streamed bubble appears (poll), product cards render (stub script returns ≥1 product), and **no `₹` appears anywhere in the page text**; assert budget-resting banner is absent in normal flow.

- [ ] **Step 3: Run e2e, expect FAIL** — page doesn't exist.

- [ ] **Step 4: Implement `src/pages/ask.astro`**

Chat UI as plain DOM + a `<script>` (matching the project's existing vanilla-TS pattern in components like `CommandPalette.astro`): `fetch('/api/agent/', ...)` reading the SSE body via `ReadableStream` reader; append token chunks to a bubble; on `done`, render product cards with `getPublicProduct`-equivalent fields from the payload; on 401, reload once to bootstrap the cookie; on 429, show "slow down a sec" toast; resting message renders as a friendly banner. Reuse existing CSS variable conventions; prices never rendered even if present.

- [ ] **Step 5: Add navbar link** in `src/components/Navbar.astro` (label "Ask AI", href `/ask/`).

- [ ] **Step 6: Run e2e, expect PASS** — `npm run test:e2e -- agent-ui`

- [ ] **Step 7: Commit**
```bash
git add src/pages/ask.astro src/components/Navbar.astro tests/e2e/agent-ui.spec.ts
git commit -m "feat(agent): /ask chat UI with streaming + product cards, Ask AI nav link"
```

### Task 8: Ship — secret, docs, live smoke

**Files:**
- Modify: `AGENTS.md`

- [ ] **Step 1: Set the production secret**
```bash
npx wrangler secret put GROQ_API_KEY --config dist/server/wrangler.json
```
(paste the key from `.env`). Confirm it exists via the secrets list endpoint (name only).

- [ ] **Step 2: Deploy** — push to `main` (GitHub Actions deploys).

- [ ] **Step 3: Live smoke (owner-verified — burns real Groq quota, keep to ≤3 messages each)**
Visit `https://softbuydeals.in/ask/`, ask "recommend wireless headphones", then "cheaper ones" (memory check), then "compare" flow with two known product names. Confirm: affiliate links in cards, no prices, follow-up works.

- [ ] **Step 4: Update AGENTS.md** — agent files (`src/lib/agent/*`, `/api/agent/`, `/ask/`), `GROQ_API_KEY` secret, `AGENT_STUB=1` e2e convention, budget cap 800/day, thread-cookie auth, price-stripping rule.

- [ ] **Step 5: Commit + push**
```bash
git add AGENTS.md
git commit -m "docs: agent endpoint, stub e2e, budget guard; ship LangGraph agent"
git push origin main
```