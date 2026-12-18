<div align="center">

# 🛍️ SoftBuyDeals

### Fast · SEO-Friendly · Amazon Affiliate Website

[![Astro](https://img.shields.io/badge/Astro-v6-FF5D01?style=for-the-badge&logo=astro&logoColor=white)](https://astro.build)
![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-v4-06B6D4?style=for-the-badge&logo=tailwindcss&logoColor=white)
![Cloudflare Workers](https://img.shields.io/badge/Cloudflare_Workers-F38020?style=for-the-badge&logo=cloudflare&logoColor=white)
![D1](https://img.shields.io/badge/D1-Database-3b82f6?style=for-the-badge&logo=cloudflare&logoColor=white)
![Amazon Associates](https://img.shields.io/badge/Amazon-Associates-FF9900?style=for-the-badge&logo=amazon)

</div>

---

## 📖 About

**SoftBuyDeals** is a modern Amazon affiliate website that curates the best deals on Amazon.in. Built with **Astro v6** (SSR) and **Tailwind CSS v4**, hosted on **Cloudflare Workers** with a **D1** serverless database.

The admin panel lets you add products, and product posts are automatically shared to **Telegram** and **Threads (Meta)**.

---

## ✨ Features

- 🚀 **Astro v6** with server-side rendering
- 🎨 **Tailwind CSS v4** styling
- 🔐 **Admin dashboard** with session-cookie auth (HMAC, 24h TTL), CSRF protection, scrypt password hashing
- 🛍️ **Amazon Associates deals** — curated deals with client-side Amazon capture (server-side scraping is blocked by Amazon)
- 🤖 **Auto-posting** to **Telegram channel** (photo + caption + inline keyboard)
- 📱 **Auto-posting** to **Threads (Meta)** (image + structured caption)
- 👁️ **Visitor counter** (D1-persisted)
- 📄 **Contact form** via Resend API
- 🔍 **SEO optimized** — JSON-LD schema, sitemap.xml, OG/Twitter cards
- ⚡ **No client-side framework** — vanilla JS only, minimal payload
- 📱 **Fully responsive**, dark-mode favicon
- 🚦 **Rate limiting** (D1-backed) on login & Amazon fetch endpoints
- 🔄 **CI/CD** via GitHub Actions → auto-deploys to Workers on push

---

## 🛠 Tech Stack

| Layer | Technology |
|---|---|
| Framework | [Astro v6](https://astro.build) (SSR, `output: 'server'`) |
| Styling | [Tailwind CSS v4](https://tailwindcss.com) via Vite plugin |
| Language | TypeScript / JavaScript (ES2022+) |
| Hosting | [Cloudflare Workers](https://workers.cloudflare.com) |
| Database | [Cloudflare D1](https://developers.cloudflare.com/d1/) (SQLite) |
| Email | [Resend](https://resend.com) API |
| Notifications | [Telegram Bot API](https://core.telegram.org/bots/api) |
| Social | [Threads (Meta) Graph API](https://developers.facebook.com/docs/threads) |
| CI/CD | GitHub Actions → `wrangler deploy` |
| Adapter | `@astrojs/cloudflare@^13.7.0` |

---

## 🚀 Getting Started

### Prerequisites

- Node.js ≥ 22.12.0
- [Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/) (`npm i -g wrangler`)
- Cloudflare account with D1 database created

### Setup

```bash
git clone https://github.com/mangeshghodke/SoftBuyDeals.git
cd SoftBuyDeals
npm install
```

### Configure Secrets

```bash
wrangler secret put ADMIN_EMAIL
wrangler secret put ADMIN_PASSWORD_HASH   # scrypt hash of your password
wrangler secret put SESSION_SECRET
wrangler secret put RESEND_API_KEY
wrangler secret put TELEGRAM_BOT_TOKEN
wrangler secret put TELEGRAM_CHANNEL_ID   # e.g. @softbuydeals
wrangler secret put THREADS_ACCESS_TOKEN  # Meta long-lived page token
wrangler secret put THREADS_USER_ID
```

### Seed Database

```bash
wrangler d1 execute softbuydeals --file=scripts/seed.sql
```

### Run Locally

```bash
npm run dev
```

### Build & Deploy

```bash
npm run build
npm run deploy
```

Or push to `main` → GitHub Actions deploys automatically.

---

## 📁 Project Structure

```
src/
├── components/      # Navbar, Footer, Features, etc.
├── layouts/         # BaseLayout.astro (SEO, preconnect, JSON-LD)
├── lib/
│   ├── db.ts        # D1 CRUD (async, products + visitor_counter)
│   ├── data.ts      # Re-exports from db.ts
│   ├── session.ts   # HMAC session cookie + CSRF helpers
│   ├── rate-limit.ts# D1-backed rate limiting
│   ├── telegram.ts   # notifyProduct() → Telegram channel
│   └── threads.ts    # postThread() → Meta Threads
├── pages/
│   ├── index.astro  # Home hero + category carousel
│   ├── products/    # Grid with pagination + category scroll
│   ├── admin/       # Dashboard (login, product CRUD)
│   ├── api/         # Products REST, contact, counter, login
│   └── sitemap.xml.ts
├── middleware.ts    # Auth guard + security headers
└── config.ts        # SITE_URL, SOCIAL_LINKS, NAV_LINKS
scripts/
├── seed.mjs         # Seed script
├── seed.sql         # Sample product data + CREATE TABLE
└── postbuild.mjs    # Strips unused bindings from wrangler.json
```

---

## 🧩 Key Integrations

### Telegram
`src/lib/telegram.ts` — Sends product photo + HTML caption (title, offer price, MRP strikethrough, savings %, inline keyboard button) to the configured Telegram channel on product creation.

### Threads (Meta)
`src/lib/threads.ts` — Posts product image → fallback to text with structured caption (✅ offer price, ❌ MRP, 🔥 savings, hashtags) to Threads via Meta Graph API v1.0. The caption uses the **affiliate URL** (falls back to the Amazon URL, then the site product page) so the Threads audience clicks straight through to the affiliate link.

### Background Notifications
Product creation triggers Telegram + Threads via `cfContext.waitUntil()` — the HTTP response returns instantly while notifications run in background.

---

## 🔐 Admin

| Route | Purpose |
|---|---|
| `/admin/login/` | Login with email + password |
| `/admin/dashboard/` | Product list, add/edit/delete |
| `/admin/add/` | Add product (or fetch from Amazon URL) |
| `/admin/edit/[id]/` | Edit existing product |

Auth: HMAC-signed session cookie (24h TTL) + CSRF token via meta tag.

---

## 🌐 Deployment

- **URL**: `https://softbuydeals.in/`
- **Build**: `npm run build` (Astro SSR build + postbuild.mjs)
- **Deploy**: `npm run deploy` (wrangler deploy with `dist/server/wrangler.json`)
- **CI**: GitHub Actions on push to `main` — `npm ci && npm run build && wrangler deploy`

---

## AI shopping assistant, RAG and protocol access

The "Ask AI" chat is a LangGraph agent. Recent additions:

- **Buying advice intent**: the router can send guide questions to a retrieval node that searches buying guides and product descriptions. Answers cite the guide URL; prices are never shown.
- **RAG over D1**: `src/lib/agent/rag.ts` stores embeddings for guide and product documents in a `rag_documents` D1 table. Real deployments use Workers AI (`@cf/baai/bge-base-en-v1.5`); tests use an offline hash embedder. No new hosting.
- **Hybrid search and reranking**: keyword product search and semantic document search are merged under the existing hard budget filter, then reranked by rating and keyword relevance.
- **Evaluation harness**: `tests/eval/cases.json` plus `tests/eval/eval.test.ts` pin the agent contract in stub mode without Groq quota. Run with `npm run test:eval` (also included in `npm run test:unit`).
- **Admin bulk actions**: `/admin/bulk/` previews CSV create/update/delete changes before confirming; writes also refresh RAG documents.
- **MCP endpoint**: `POST /api/mcp/` exposes `search_products`, `get_product_details`, `compare_products` and `search_guides` as stateless JSON-RPC tools. Auth via `MCP_TOKEN` bearer token or an admin session cookie.
- **Multi-agent supervisor (opt-in)**: set `AGENT_SUPERVISOR=1` to route through `src/lib/agent/supervisor.ts`, where a classifier delegates to product, guide and smalltalk sub-graphs. The default single-router graph remains unchanged.

All public tool results use the price-stripped shape; no price text crosses into the visitor UI.

## 📱 SoftBuyDeals Mobile App

The official **SoftBuyDeals Android admin app** lets you add and edit products right from your phone.

- **Package**: `in.softbuydeals.app` — built with **Expo SDK 57 / React Native 0.86** (new architecture)
- **ARM64-only** build (`arm64-v8a`) — smaller, ~35 MB release APK
- **Backend**: consumes the same site JSON API (`/api/products`) over HTTPS
  - JSON-mode login (`POST /api/login` with `Accept: application/json` → 200 + `Set-Cookie`)
  - CSRF-guarded writes via `GET /api/csrf` (session-guarded)
  - Accepts JSON bodies (not just form-data) on all write endpoints
- **Features**: session auth (24h HMAC cookie, auto-logout after 24h), product add/edit with price normalization (₹ auto-prepend, trailing `.00` stripped), image URL fields (up to 3), coupon, rating, category, AI description/review generation, product count badge, in-app Amazon browser that keeps all navigation inside the app
- **Splash**: website-themed (indigo `#4f46e5`) SBD rounded-square logo + "SoftBuyDeals"
- **Companion repo**: https://github.com/mangeshghodke/SoftBuyDeals-App

Build a standalone release APK locally:

```bash
cd app   # or clone the SoftBuyDeals-App repo
npx expo prebuild -p android --no-install
cd android && ./gradlew assembleRelease   # output: app/build/outputs/apk/release/app-release.apk
```

Requires Android SDK (arm64) + JDK 17+. The APK is signed with the debug keystore — generate a real keystore before publishing to the Play Store.

---

## 💰 Affiliate Disclaimer

SoftBuyDeals participates in the **Amazon Associates Program**. Product links contain affiliate tracking (`tag=softbuydeals01-21`), earning a commission from qualifying purchases at **no additional cost** to customers.
