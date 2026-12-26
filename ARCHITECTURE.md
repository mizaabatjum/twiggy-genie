# Architecture — Twiggy Genie

## System Topology
Single-process TypeScript server (`Node.js 24+`) serving REST, SSE, Streamable HTTP MCP, and the built Vite React SPA from one URL, backed by PostgreSQL (Neon pooled `DATABASE_URL` in production, in-process PGlite for offline dev/tests):

```mermaid
flowchart LR
  Client["External MCP Client\n(Claude / Cursor / Inspector)"] -->|"Bearer token"| MCP["ALL /mcp\nStateless Streamable HTTP"]
  Browser["Twiggy Genie Web UI\n(Tailwind CSS v4 + React)"] -->|"POST /api/chat (SSE)"| Agent["Genie Agent\n(Gemini 3.8 Flash)"]
  Agent -->|"Same /mcp endpoint"| MCP
  Browser -->|"REST + SSE"| API["Auth & Commerce Routes"]
  MCP --> Commerce["src/services/commerce.ts"]
  API --> Commerce
  Commerce --> Guard["src/services/guardrails.ts"]
  Commerce --> DB["PostgreSQL (Neon / PGlite)\n120 restaurants · 3,000 dishes"]
```

## Module Map
* `src/types.ts`: shared domain interfaces (`User`, `Restaurant`, `Dish`, `CartSummary`, `OrderPreview`, `OrderRecord`, `ToolTraceEvent`), `ORDER_LIFECYCLE`, and `CITY_CENTERS`.
* `src/db/database.ts`: async `DbClient` interface backed by `pg.Pool` (`max: 5`, `connectionTimeoutMillis: 10_000`) when `DATABASE_URL` is set, and `@electric-sql/pglite` when unset, plus `pg_advisory_xact_lock` helper.
* `src/db/seed.ts`: idempotent async loader for `data/restaurants.json`, `data/dishes.json`, and seeded demo user `demo@twiggy.local` protected by `pg_advisory_xact_lock`.
* `src/auth/service.ts` & `src/auth/routes.ts`: `scryptSync` + `timingSafeEqual` password auth, opaque 32-byte hex tokens, `POST /api/eval/token` isolated user factory, profile edit with `CITY_CENTERS` coordinate sync.
* `src/services/guardrails.ts`: pure deterministic rules (`GuardrailError` with semantic `409`/`422`/`428` status codes), diet matrix, allergen overlap (`egg` as both `veg_type` and allergen), closed-restaurant check, `>₹2,000` flag, prompt-injection sanitizer + passive-data wrapper, Haversine distance/ETA, and SHA-256 `cart_hash`.
* `src/services/commerce.ts` & `src/routes/commerce.ts`: aggregate restaurant search (zero veg/jain N+1 queries), safe menu filtering, single-restaurant cart rules, transactional `SELECT ... FOR UPDATE` order placement, time-driven order lifecycle simulator, cancellation, and SSE order streaming (`GET /api/orders/:id/stream`).
* `src/mcp/server.ts`: stateless per-request `McpServer` + `StreamableHTTPServerTransport` exposing all 8 Zod-typed tools.
* `src/agent/loop.ts`: Gemini 3.8 Flash multi-turn tool-calling loop over native `fetch()` (`AbortSignal.timeout(45_000)`) connecting to `/mcp` via `StreamableHTTPClientTransport`, with past-order memory (`G2`) and per-user `chat_history`.
* `src/services/context.ts`: local meal-window detector (`breakfast`/`lunch`/`snacks`/`dinner`/`late-night`) and cached Open-Meteo weather cue (`2.5s` timeout, graceful `null` fallback).
* `src/services/group-orders.ts` & `src/routes/group-orders.ts`: shared-link group orders (`group_orders`, `group_order_items`) enforcing open restaurant (`409`), single restaurant (`409`), per-participant diet/allergen rules (`422`), and host-only close (`403`).
* `src/server.ts`: HTTP server wiring CORS, security headers (`nosniff`, `DENY`, `Content-Security-Policy`), `TRUST_PROXY`-gated rightmost `X-Forwarded-For` per-IP rate limiting (`/api/auth/*`, `/api/chat`), graceful `SIGTERM`/`SIGINT` shutdown, `.env` auto-loading (`process.loadEnvFile`), `/mcp`, REST/SSE endpoints, and path-traversal-safe static hosting for `web/dist`.
* `web/`: Tailwind CSS v4 Obsidian Black + Emerald Green ChatGPT-style React UI.
* `evals/run.ts`: reproducible M6 end-to-end eval harness reading `data/intents.json`.

## Confirmation & Guardrail State Machine
1. `add_to_cart` calls `assertDishAllowedForUser()` checking `is_open` (`409`), diet compatibility (`422`), and allergens incl. implicit `egg` (`422`), then enforces single-restaurant carts (`409`).
2. `preview_order` re-validates every cart item and stores a single-use `confirmation_id` with SHA-256 `cart_hash`, `total`, `requires_high_budget_confirm`, and 5-minute TTL.
3. `place_order` executes inside a transaction with `SELECT ... FROM order_previews WHERE confirmation_id = $1 AND user_id = $2 FOR UPDATE`, verifying existence/ownership (`403`), unused (`409`), unexpired (`409`), matching `cart_hash` (`409`), open/diet/allergen invariants, and `confirmHighBudget: true` when `total > ₹2,000` (`428`).
4. Every table (`auth_tokens`, `cart_items`, `order_previews`, `orders`, `chat_history`) is strictly scoped to the authenticated `user_id`.
