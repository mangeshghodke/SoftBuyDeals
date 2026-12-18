# SoftBuyDeals, Production Site (Astro + Cloudflare Workers)

Amazon Associates deals site. Live at https://softbuydeals.in. SSR via Cloudflare Workers + D1 (every request reads from DB; no rebuild needed for new products).

## Style rules (permanent, non-negotiable)
- **Never use emdash (—) anywhere**: not in code, comments, strings, UI text, or replies. Use a plain hyphen (`-`), a comma, or a colon instead.
- Example: "StateGraph router node (no image)" not "StateGraph router node — no image".

## Repo / backup
- GitHub: https://github.com/mangeshghodke/SoftBuyDeals.git (origin, branch `main`)
- Every push to `main` auto-deploys via `.github/workflows/deploy.yml` (wrangler deploy)
- Pushing to `main` IS the deployment. `gh` CLI is NOT installed; repo creation must be done via UI or API, not `gh`.

## Build / deploy commands
- **Secrets live in `.env.production` (gitignored), NOT committed.** Keys: `ADMIN_EMAIL`, `ADMIN_PASSWORD_HASH` (scrypt), `SESSION_SECRET`, `CLOUDFLARE_API_TOKEN`, `THREADS_ACCESS_TOKEN`, `THREADS_USER_ID`, optional `MCP_TOKEN` (MCP bearer auth) and `AGENT_SUPERVISOR=1` (multi-agent layout). Load them with `export $(grep -E '^[A-Z_]+=' .env.production)`.
- `CLOUDFLARE_API_TOKEN` = user's API token (full Workers + D1 + AI perms, NO DNS perms; account `3af8394cb765e3dee53628b27a334257`, zone softbuydeals.in `d2819ee3ce34803b9c192e420f95e961`). Verified working end-to-end (reads + `wrangler deploy`).
- `THREADS_ACCESS_TOKEN` also stored in D1 `settings` table (key `threads_access_token`, w/ `threads_token_updated`); the worker's `resolveToken()` prefers the D1 copy and auto-refreshes it when >30 days old. Worker secrets (Telegram/Resend/CRON) are write-only via Cloudflare API, values NOT retrievable, keep them in 1Password.
- D1 rapid-fire access via `curl` with `CLOUDFLARE_API_TOKEN` (DB id `d202ba02-c82a-4acb-b412-1cb39382d8b9`), e.g. `POST /accounts/$ACC/d1/database/$DBID/query` with `{"sql":"..."}`. Useful for inspecting/clearing `rate_limits` (login lockouts) and `settings`.
- `export NVM_DIR="$HOME/.var/app/com.vscodium.codium/config/nvm" && . "$NVM_DIR/nvm.sh" && nvm use 22`
- Build check: `npm run build`
- Deploy: `git add ... && git commit -m "..." && git push origin main` (Workers deploy takes ~50-70s to fully propagate; edge responses can be stale briefly after a push)

## URLs & SEO
- Product pages: `/products/{id}/` (canonical). `/p/{id}/` is a 301 redirect.
- Guides: `/guides/{dash-slug}/` (e.g. `/guides/home-kitchen/`). Old `%20`-format guide URLs (e.g. `/guides/home%20%26%20kitchen/`) 301 → dash slug. Unknown categories render a GENERIC_GUIDE page (no redirect). Astro decodes params with `decodeURI` (keeps `%26` literal), `guides/[category].astro` decodes again with `decodeURIComponent` before matching.
- Sitemap: `sitemap.xml.ts` (static + all guide slugs + product URLs). Guides list built from `CATEGORY_GUIDES` + product categories (deduped).
- 8 original guide categories have keyword-targeted `seoMeta`; the other 24+ use generic `${displayName} Buying Guide` fallback.
- Any new product category automatically gets: a guide page (GENERIC_GUIDE fallback), sitemap entry, product-page guide link.
- Google Search Console: DNS-TXT verified, sitemap submitted and valid. Site NOT yet indexed as of Aug 2026, request indexing for homepage + key guides.

## Key files
- `src/lib/categories.ts`: CATEGORY_GUIDES (32 entries), GENERIC_GUIDE, `getGuideSlug()`, `getCategoryKey()`, `getCategoryGuide()`, CATEGORY_ICONS, DEFAULT_CATEGORY_ICON
- `src/pages/guides/[category].astro`: guide page, 301-canonicalization, seoMeta
- `src/pages/products/[id].astro`: canonical product page (Product schema, review, coupon, related)
- `src/pages/api/products.ts`: full JSON API, GET (all/single via `?id=`), POST (create or update-if-`id` present), PUT (update), DELETE (`?id=` + `x-csrf-token` header). Returns JSON when `Accept: application/json`. Writes fire Telegram + Threads via `ctx.waitUntil`.
- `src/pages/api/login.ts`: login with JSON mode (`Accept: application/json` → JSON response + Set-Cookie), plus HTML redirect mode for forms. Hardened: dummy-hash equal-timing for unknown emails, only real admin email tracked for lockout.
- `src/lib/rate-limit.ts`: rate_limits D1 table (IP + account lockout keys), threshold-based lockout
- `src/lib/threads.ts`: `postThread()`, TEXT-only builds caption, resolves/refreshes token from D1
- **AI shopping assistant (LangGraph, public chat):**
  - `src/lib/agent/graph.ts`, StateGraph: router (gpt-oss-20b, classifies via forced `route` tool) → conditional edges → recommend/compare/productDetail/smalltalk nodes → streaming answer node (gpt-oss-120b); `createGroqModels()` builds both; deps injected (models + tools + checkpointer) so tests use stubs
  - `src/lib/agent/tools.ts`, D1 tools (search/details/compare) returning the PRICE-STRIPPED public shape via `getPublicProduct` (`src/lib/agent/public.ts`); hard budget filter (prices never shown publicly, so over-budget picks are meaningless; thin buckets fill toward 4 from the same category within budget, else relax) plus invented-category fallback
  - `src/lib/agent/checkpointer.ts`, D1 checkpointer (`langgraph_checkpoints`/`langgraph_writes`/`langgraph_threads` tables): retains the newest 3 checkpoints per thread, sweeps threads quiet >7 days (1% of puts), ns-scoped selects, serde off MemorySaver
  - `src/lib/agent/budget.ts`, layered quotas: global daily Groq cap 150 (free RPD ≈100/model; atomic `UPDATE ... WHERE count < cap`, D1 reports changes at `meta.changes`), per-IP daily quota 25, per-session daily cap 20, 10 msg/min per-thread, and a 10s per-session cooldown (the delay that protects the free tier; `AGENT_SESSION_COOLDOWN_MS` overrides, 0 in e2e); `releaseGroqBudget` refunds unused slots on failure; **RATE LIMITING TEMPORARILY REMOVED in `src/pages/api/agent.ts` for testing - re-add before production launch** (see "Rate limiting (temporarily removed)" below); `src/lib/agent/sanitize.ts` scrubs ₹/Rs/INR amounts from the token stream (server-side, prompt-independent)
  - `src/lib/agent/thread-cookie.ts`, HMAC-signed `agent_thread` cookie (SESSION_SECRET) carrying id + issue time; thread id is ALWAYS the bare uuid; SESSION_TTL_MS = 2h, an authentic-but-stale cookie starts a FRESH conversation (a forged signature is still 401)
  - `src/pages/api/agent.ts`, POST streams SSE (`token` deltas + final `done{products}` from STATE, never LLM text); GET returns clean history (roles mapped, no tool internals); cookie gate (bootstrap on missing/expired/legacy-2-part, 401 only on forged 3-part signatures); welcome bubble on empty chat; **rate limiting (per-IP quota, session daily/cooldown/throttle, global Groq budget) temporarily removed for testing**; stub mode lookup works in wrangler dev (env), astro dev (`import.meta.env`), is `!PROD`-guarded, and consumes no real quota; `AGENT_STUB_INTENT` scripts the stub router for e2e
  - `src/lib/agent/rag.ts`: D1 `rag_documents` table, Workers AI embeddings (hash embedder offline), guide + product documents, price-scrubbed semantic search
  - `tests/eval/`: golden-case evaluation harness (`npm run test:eval`, included in `npm run test:unit`); stub mode, no Groq quota
  - `src/lib/agent/tools.ts`: `searchDocuments` + `hybridSearch` (keyword + semantic merge, hard budget filter, deterministic rerank)
  - `src/pages/api/admin/bulk.ts` + `src/pages/admin/bulk.astro` + `src/lib/admin/bulk.ts`: CSV bulk preview/confirm for catalog changes, reindexes RAG docs
  - `src/pages/api/mcp.ts` + `src/lib/mcp.ts`: stateless JSON-RPC MCP tools, auth via `MCP_TOKEN` or admin session
  - `src/lib/agent/supervisor.ts`: opt-in multi-agent layout via `AGENT_SUPERVISOR=1`
  - `src/components/AgentChat.astro`, floating popup chat mounted in `src/layouts/BaseLayout.astro` on EVERY page (corner launcher; also opened from the navbar "Ask AI" button via the `agent-chat:open` event; Escape closes; history loads lazily on first open). No `/ask/` route, removed from pages and `sitemap.xml.ts`. One thread per session: closing the popup clears the panel + expires the thread (welcome bubble greets the next open), so every reopen starts EMPTY; the 2h server-side TTL backstops browser-session restores (a stale cookie starts fresh)
  - `scripts/seed-local-db.mjs`, seeds the LOCAL dev D1 (`node scripts/seed-local-db.mjs`) via the vite plugin's own wrangler (version-matched; using npx wrangler instead corrupts local state with `_cf_ALARM` SQLite errors)
  - Tests: 54 unit (vitest, `npm run test:unit`) + 24 agent contract e2e (`npm run test:e2e`, needs `AGENT_STUB=1` + `CLOUDFLARE_API_TOKEN` exported, both wired in `playwright.config.ts`); browser-based UI specs need chromium (not installable on Ubuntu 26.04)
- `src/pages/api/csrf.ts`: GET endpoint returning `{csrfToken}` (session-guarded), used by the mobile app
- `src/pages/api/generate-description.ts`, `generate-review.ts`: AI copy generation (session + CSRF guarded)
- `src/lib/session.ts`: session cookie (HMAC, 24h TTL) + CSRF tokens
- `src/middleware.ts`: www→apex 301, admin auth guard, security headers/CSP
- `src/pages/admin/products/add.astro` + `edit/[id].astro`: admin forms with `normalizePrice()` (₹ auto-prepend)

## Admin
- Session cookie auth (24h), CSRF token required on all writes (`_csrf` form field or `x-csrf-token` header)
- Admin fields: title (required), price (₹), originalPrice (₹), coupon, rating (0-5), category (text), imageUrl/imageUrl2/imageUrl3 (up to 3 URLs), amazonUrl, affiliateUrl, description, review
- Login: email/password (`ADMIN_EMAIL`/`ADMIN_PASSWORD_HASH` scrypt), rate-limited (5/15min per IP, 10-strike 30min account lockout). Hardened: only the real admin email is tracked for lockout (bogus emails get a dummy scrypt hash, equal-timing, no email enumeration via timing/DB rows). Lockout triggers ONLY at 10 failures, not on a single failed attempt.

## External integrations
- Telegram notify on product create (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHANNEL_ID`)
- Threads post on create (`THREADS_ACCESS_TOKEN`, `THREADS_USER_ID`), deliberately TEXT-only (no image; the affiliate link auto-previews in the app), caption capped at 500 chars by truncating the title line. The caption link uses the **affiliate URL** (`affiliateUrl`, falls back to `amazonUrl`, then the site product page) so clicks go to the affiliate link, not softbuydeals.in
- Contact form via Resend from support@softbuydeals.in
- AI: `@cf/zai-org/glm-4.7-flash` model (admin copy generation)
- **Agent LLMs via Groq free tier** (`GROQ_API_KEY` worker secret): router `openai/gpt-oss-20b`, answer `openai/gpt-oss-120b` (llama models are NOT available on this account)

## Constraints / blockers
- Cloudflare API token CANNOT modify DNS (user does DNS in Cloudflare dashboard)
- Amazon blocks automated ASIN lookup/server-side scraping, capture is done client-side in the mobile app's WebView instead
- Prices are hidden publicly (admin/Telegram/Threads only)
- **Rate limiting (temporarily removed):** per-IP daily quota, per-session daily cap/cooldown/throttle, and global Groq budget are stripped out of `src/pages/api/agent.ts` for testing. The `budget.ts` module still exists but is unused until re-added before production launch.

## Mobile app (companion project)
- Built separately in `../app/` (Expo/React Native, own git repo), see `../app/AGENTS.md`
- Consumes the same JSON API over HTTPS. Backend is ready for app write flows:
  1. JSON mode on `POST /api/login` (200 + Set-Cookie when `Accept: application/json`), DONE
  2. `GET /api/csrf/` endpoint (session-guarded) returning `{csrfToken}`, DONE
  - Products API also accepts JSON bodies (not just form-data)
- App testing uses the LIVE API, test products are real and must be deleted after testing (or add TEST_MODE to point at a dev API)
