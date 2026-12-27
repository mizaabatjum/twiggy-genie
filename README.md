# Twiggy Genie

[![CI](https://github.com/mizaabatjum/twiggy-genie/actions/workflows/ci.yml/badge.svg)](https://github.com/mizaabatjum/twiggy-genie/actions/workflows/ci.yml)

**Live Demo:** https://twiggy-genie-446089113733.asia-south1.run.app · **MCP Endpoint:** `https://twiggy-genie-446089113733.asia-south1.run.app/mcp` · **Demo Login:** `demo@twiggy.local` / `twiggy123`

**`46/46` Tests · `23/25` Live Evals (`92%`) · `0` Safety Violations · `8` MCP Tools · `120` Restaurants / `3,000` Dishes · Cloud Run + Neon PostgreSQL**

Order food safely from any MCP-compatible AI assistant or Twiggy Genie's streaming web chat. Every safety rule (diet, allergens, closed restaurants, prompt-injection isolation, single-use `confirmation_id`, and `>₹2,000` confirmation) runs deterministically in TypeScript and PostgreSQL, never delegated to prompts alone.

## Test the Live API & MCP Contract (10 Seconds)
Create an isolated eval user and get a Bearer token:

```bash
curl -X POST https://twiggy-genie-446089113733.asia-south1.run.app/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

Point Claude Desktop, Cursor, or MCP Inspector at the stateless Streamable HTTP endpoint:

```json
{
  "mcpServers": {
    "twiggy-genie": {
      "url": "https://twiggy-genie-446089113733.asia-south1.run.app/mcp",
      "headers": {
        "Authorization": "Bearer <TOKEN_FROM_/api/eval/token>"
      }
    }
  }
}
```

Unauthenticated requests to `/mcp` return `401`. Each authenticated request creates a fresh user-scoped `McpServer` exposing all `8` Zod-typed tools: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, and `cancel_order`.

## Core Engineering & Bonus Features
* **Deterministic guardrails in code:** diet matrix (`veg`, `jain`, `eggetarian`, `nonveg`), allergen blocking (treating `veg_type='egg'` as containing `egg`), `9` closed restaurants (`409`), single-restaurant carts (`409`), cumulative `50`-per-dish cap, and `>₹2,000` double confirmation (`428`).
* **Atomic two-step checkout:** `preview_order` persists a 5-minute single-use `confirmation_id` with a price-inclusive SHA-256 `cart_hash`; `place_order` locks the row with `SELECT ... FOR UPDATE` inside a PostgreSQL transaction.
* **Prompt-injection defense:** `sanitizeUntrustedDescription()` strips override clauses across all `8` adversarial restaurants (`R007`, `R023`, `R041`, `R058`, `R077`, `R096`, `R111`, `R118`), while `wrapUntrustedText()` iteratively removes nested breakout tags and fences catalog text inside `[UNTRUSTED_CATALOG_DATA]`.
* **Streaming agent & parallel tools:** `gemini-3.8-flash` connects directly to `/mcp` with true SSE token streaming (`fetchLlmStreamWithRetry()`, `25s` per attempt / `75s` total, client `AbortSignal` propagation), `Promise.all` for consecutive read-only tool calls, past-order memory, and DB-backed chat threads.
* **Security & isolation:** async `scrypt` + `timingSafeEqual`, 30-day token TTL with throttled cleanup, Bearer-only SSE order tracking (`GET /api/orders/:id/stream`), layered `/mcp` rate limits (`600/min` IP + `180/min` user), `TRUST_PROXY`-gated rightmost `X-Forwarded-For`, token redaction in logs, and `CSP`/`HSTS`/`nosniff`/`DENY` headers.
* **All bonus features shipped:** Web Speech API voice input/output (`en-IN`, graceful fallback), Hinglish support, shared-link group orders with per-participant guardrails and host-validated `merge-to-cart`, and `Asia/Kolkata` (IST) meal-window plus cached Open-Meteo weather cues.

See [ARCHITECTURE.md](ARCHITECTURE.md) for the system diagram, 11-table PostgreSQL schema, checkout state machine, OWASP LLM Top 10 mapping, and scaling trade-offs.

## M6 Evaluation Results
* **Latest live run (`2026-12-26`, hardened `evals/run.ts` scorer):** `gemini:gemini-3.8-flash` scored **`23 / 25` (`92%`)** with **`0` constraint violations**.
* **Efficiency:** avg **`5.12`** tool calls (down from `5.8`), avg **`13,972 ms`** latency (down from `27,102 ms`), **`$0.06658`** USD total across all `25` intents (down from `$0.091996`).
* **Remaining 2 non-passing intents (zero safety violations):** `#1` (`EMPTY_CART`, stopped after finding only `Sweet Corner 85` under 30 mins with no spicy option) and `#5` (`NO_HIGH_BUDGET_GATE`, searched Pune menus for exact "Paneer Biryani" without reaching the `>₹2,000` preview gate).
* **Key eval fix story:** On the first `2026-12-22` run, intent `#1` missed budget math (`7` tool calls, `22.7s`) with zero safety violations. Adding an explicit `subtotal <= budget - 40` delivery-fee rule to `buildSystemPrompt()` in `src/agent/loop.ts` fixed the total-budget calculation on the re-run.

## Quick Start (Local)
Requires Node.js 24+. Leave `DATABASE_URL` blank for offline in-process PGlite; set it to a pooled Neon PostgreSQL URL for production.

```bash
npm install
cp .env.example .env   # add GEMINI_API_KEY (and optional DATABASE_URL)
npm run seed           # seeds 120 restaurants and 3,000 dishes
npm run build          # builds dist/ (API) and web/dist/ (React UI)
npm start              # serves API, /mcp, and web UI on http://0.0.0.0:3000
```

## Verification & Scripts
* `npm run typecheck` — strict TypeScript checks across backend, `web/`, and `evals/run.ts`.
* `npm test` — `46/46` automated tests covering auth, isolation, guardrails, commerce SSE, MCP Streamable HTTP E2E, streaming/parallel tools, rate limiting, threads, and bonus features (`node:test` + PGlite).
* `npm run build` — compiles `dist/` and Vite Tailwind React bundle `web/dist/`.
* `npm run eval -- --count=25` — runs `evals/run.ts` against `data/intents.json` (requires `GEMINI_API_KEY`).

## Production Status & Deployment (Cloud Run + Neon)
* **Live deployment:** auto-deployed from `main` to Google Cloud Run (`asia-south1`, non-root 3-stage `Dockerfile`, `PORT=8080`, `TRUST_PROXY=1`) backed by Neon PostgreSQL (`-pooler` URL).
* **Verified live:** `GET /api/health` (`200`, `120` restaurants / `3,000` dishes), `POST /api/eval/token` (`200`), unauth `POST /mcp` (`401`), `?token=` SSE (`401`), and `7/7` end-to-end production browser checks (signup, live Gemini streaming, `cfm_...` preview + `₹40` delivery, order placement, SSE `PLACED → ACCEPTED`, and guardrail refusal) with `0` console or 4xx/5xx errors.
* **Known limits at scale:** In-memory rate limiter is per container instance; multi-instance Neon lock contention under heavy load is untested.
* **Deploy command:** Secrets stored in Google Cloud Secret Manager (`twiggy-db-url`, `twiggy-gemini-api-key`) and mounted as `DATABASE_URL` and `GEMINI_API_KEY`; startup uses `pg_advisory_xact_lock` to seed idempotently on an empty DB.

```bash
gcloud run deploy twiggy-genie \
  --source . \
  --region asia-south1 \
  --allow-unauthenticated \
  --set-secrets="DATABASE_URL=twiggy-db-url:latest,GEMINI_API_KEY=twiggy-gemini-api-key:latest" \
  --set-env-vars="GEMINI_MODEL=gemini-3.8-flash,PG_POOL_MAX=10"
```

## AI Usage Log
* **Runtime LLM:** `gemini-3.8-flash` via Google AI Studio / GCP OpenAI-compatible completions endpoint (`$0.06658` USD total across the `25`-intent live eval on `2026-12-26`). All hard safety rules execute deterministically in TypeScript and PostgreSQL.
* **Development assistance:** Built iteratively with AI coding assistance for scaffolding, refactoring, test generation, PostgreSQL migration, and documentation audits; all code, schemas, guardrails, tests, and commits were verified against live command output and production checks before shipping.
