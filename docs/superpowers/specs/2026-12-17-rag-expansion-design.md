# Design: RAG pipeline expansion (recommended order)

Date: 2026-12-17
Status: Draft - awaiting approval

## Intent

Extend the existing LangGraph shopping assistant on softbuydeals.in so it can answer over buying guides + product catalog with semantic retrieval, evaluated deterministically, with optional admin safety and protocol access. Follow the recommended order so each layer is protected by eval before the next layer adds complexity.

## Why this order

The current agent answers only product recommendations via keyword search over D1 products. Buying guides (8 keyword-targeted seoMeta + 24+ generic) are invisible to the agent. Adding retrieval without eval means we cannot tell if quality improves or regresses. Each item below builds on the previous and includes its own tests.

## Goals

- Eval harness that pins the HTTP contract and scores retrieval quality without burning Groq quota (stub mode).
- Vector store + RAG so guide content and product descriptions are semantically retrievable.
- Hybrid search + reranking so keyword and semantic results merge safely under the hard budget filter.
- Human-in-the-loop preview/confirm for admin bulk actions (CSV import, bulk category/price moves).
- Optional MCP server exposing search/compare tools to external MCP clients.
- Multi-agent supervisor only after RAG + eval are stable (last, largest structural change).

## Non-goals

- Any new host or cloud account (stays in Cloudflare Workers + D1).
- Showing prices publicly (prices stay admin/Telegram/Threads only).
- Multilingual support, voice, images, file uploads.
- MCP unless there is an external consumer that needs it.

## Anti-goals

- Price leakage to public visitors.
- A fake eval that never fails.
- A supervisor graph added before eval exists to measure it.

## Constraints

- Runtime: Cloudflare Workers workerd, Node compat (`nodejs_compat`).
- Datastore: D1 only (plus optional Cloudflare Vectorize, same account, no new host).
- Models: Groq free tier only (`openai/gpt-oss-20b` router, `openai/gpt-oss-120b` answer).
- Prices hidden publicly; tools use price internally but strip from all public output.
- No emdashes anywhere (code, comments, strings, UI, docs).
- Deploy via git push to main (auto-deploys).

## Approaches considered

| Approach | What it is | Trade-offs |
|---|---|---|
| Vectorize vs D1 brute-force | Cloudflare Vectorize (ANN index) vs storing embeddings as JSON in D1 and computing cosine in JS | Vectorize scales but is another service to manage; D1 brute-force is zero-new-infra and fine for catalogs under a few thousand products |
| Eval harness | vitest + Playwright stub-mode golden dataset vs LLM-as-judge only | Golden dataset is deterministic and free; LLM-judge costs Groq tokens and needs a flag |
| MCP server | New Worker route /mcp/ implementing @modelcontextprotocol/sdk vs none | Adds a secured surface; only worth it if an external MCP client exists |
| Supervisor | LangGraph multi-agent (supervisor routes to search/guide/admin sub-agents) vs keep single router | Supervisor is the largest structural change; deferred to last |

## Design

### Item 1: Evaluation harness (first - protects everything else)

New directory `tests/eval/`:
- `tests/eval/cases.json` - golden cases: visitor query -> expected intent, expected product IDs (subset OK), expected guide slugs (subset OK), budget filter must hold.
- `tests/eval/run.mjs` - vitest-compatible runner (or a vitest test file) that posts each case to `/api/agent/` with `AGENT_STUB=1`, asserts status 200, asserts `done.products` contains expected IDs, asserts budget never exceeded, asserts no price characters in streamed text.
- Run as part of CI (`npm run test:eval`) alongside unit + e2e.

Why first: once RAG changes retrieval, eval tells us if results got better or worse.

### Item 2: Vector database + RAG over guides + products

New D1 table `rag_documents(id, source_type, title, content, url, embedding_json)`. `source_type` is `guide` or `product`.

- Embedding: generate via Cloudflare Workers AI `@cf/baai/bge-base-en-v1.5` when a product is created/updated or a guide is published; store the vector JSON in D1.
- New tool `search_documents(query, k)` in `tools.ts`: embed the visitor message, query vectors, return top-k documents (stripped of price, projected to public shape).
- The `recommend` node merges product-tool results with document results into state; the answer node can cite guides ("see our headphones buying guide") alongside product cards.

Start with D1 brute-force cosine similarity (zero new infra). Migrate to Cloudflare Vectorize only if query latency or catalog size demands it.

### Item 3: Hybrid search + reranking

- Hybrid: `search_products` (keyword + category + budget) and `search_documents` (semantic) both run; results merged and deduped by product ID.
- Reranking: a `rerank(candidates, query)` step re-scores. Prefer the existing `rank()` (rating then price) first; optional LLM rerank only if quality needs it and budget allows.
- Hard budget filter stays final: nothing over budget reaches the client, regardless of retrieval source.

### Item 4: Human-in-the-loop for admin bulk actions

New admin page `admin/bulk/`:
1. Admin uploads CSV/JSON of proposed changes (create/update/delete products, bulk category move, bulk price change).
2. System previews a diff (what will change) without writing to D1.
3. Admin reviews, optionally edits, clicks Confirm - then writes fire (existing Telegram + Threads notifications for creates apply).

Protects against accidental catalog damage from one bad file.

### Item 5: MCP server (optional)

New Worker route `/mcp/` implementing Model Context Protocol over HTTP + SSE using `@modelcontextprotocol/sdk`. Exposes `search_products`, `get_product_details`, `compare_products`. Auth via existing session cookie or bearer token.

Only build if an external MCP client needs it; otherwise the JSON API is sufficient for the mobile app.

### Item 6: Multi-agent supervisor (last)

Refactor `graph.ts` from single router -> four branches into a supervisor that delegates to sub-graphs:
- Product search agent (current recommend/compare/detail flow).
- Guide QA agent (RAG over guide content).
- Admin agent (bulk-action proposals).
- Smalltalk agent.

Supervisor classifies intent and routes; each sub-graph returns state; a final answer node streams. Largest structural change; do after eval + RAG + reranking are stable.

## Files touched (new)

- `tests/eval/cases.json` - golden dataset.
- `tests/eval/eval.test.ts` - vitest runner (stub mode).
- `src/lib/agent/rag.ts` - embedding + vector search over D1.
- `src/lib/agent/tools.ts` - add `search_documents`, `rerank`; update `search_products` signature if needed.
- `src/pages/admin/bulk/` - preview + confirm UI.
- `src/pages/api/mcp.ts` - MCP route (only if item 5 is approved separately).
- `src/lib/agent/graph.ts` - supervisor refactor (only item 6, last).
- `AGENTS.md` - document new items, rate-limiting status.

## Left to the builder

- Exact embedding model and re-embed trigger points (on write vs. cron).
- D1 table migration SQL for `rag_documents`.
- CSV schema accepted by `admin/bulk/`.
- Whether MCP route gets its own auth or reuses session cookie.
- Prompt wording for guide-citing in the answer node.

---

**Approval requested:** Approve this design doc, then I will invoke the planning skill and implement in the recommended order, starting with Item 1 (evaluation harness). Corrections welcome before anything is built.
