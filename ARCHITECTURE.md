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
* `src/db/database.ts`: async `DbClient` interface backed by `pg.Pool` (`max` defaults to `10`, configurable via `PG_POOL_MAX` clamped `1–50`, `connectionTimeoutMillis: 10_000`) when `DATABASE_URL` is set, and dynamically imported `@electric-sql/pglite` when unset, plus `pg_advisory_xact_lock` helper.
* `src/db/seed.ts`: idempotent async loader for `data/restaurants.json`, `data/dishes.json`, and seeded demo user `demo@twiggy.local` protected by `pg_advisory_xact_lock`.
* `src/auth/service.ts` & `src/auth/routes.ts`: async `crypto.scrypt` (`promisify`) + `timingSafeEqual` password auth, opaque 32-byte hex tokens with 30-day TTL and throttled stale-data cleanup, `POST /api/eval/token` isolated user factory, profile edit with `CITY_CENTERS` coordinate sync, and password-verified email/password/account-deletion flows.
* `src/services/guardrails.ts`: pure deterministic rules (`GuardrailError` with semantic `409`/`422`/`428` status codes), diet matrix, allergen overlap (`egg` as both `veg_type` and allergen), closed-restaurant check, `>₹2,000` flag, prompt-injection sanitizer + nested delimiter-breakout stripping in `wrapUntrustedText()`, Haversine distance/ETA, and price-inclusive SHA-256 `cart_hash`.
* `src/services/commerce.ts` & `src/routes/commerce.ts`: aggregate restaurant search (zero veg/jain N+1 queries), safe menu filtering, single-restaurant cart rules with cumulative 50-per-dish cap, transactional `SELECT ... FOR UPDATE` order placement, time-driven order lifecycle simulator, cancellation, and Bearer-authenticated SSE order streaming (`GET /api/orders/:id/stream`).
* `src/mcp/server.ts`: stateless per-request `McpServer` + `StreamableHTTPServerTransport` exposing all 8 Zod-typed tools.
* `src/agent/loop.ts`: Gemini 3.8 Flash multi-turn tool-calling loop with true SSE token streaming (`fetchLlmStreamWithRetry()`, `25s` per attempt / `75s` total budget, `2` retries, client `AbortSignal` propagation), parallel read-only tool calls (`Promise.all`), connecting to `/mcp` via `StreamableHTTPClientTransport`, with past-order memory (`G2`) and DB-backed `chat_threads`/`chat_history`.
* `src/services/context.ts`: `Asia/Kolkata` (IST) meal-window detector (`breakfast`/`lunch`/`snacks`/`dinner`/`late-night`, safe on UTC Cloud Run) and cached Open-Meteo weather cue (`2.5s` timeout, graceful `null` fallback).
* `src/services/group-orders.ts` & `src/routes/group-orders.ts`: shared-link group orders (`group_orders`, `group_order_items`) enforcing open restaurant (`409`), single restaurant (`409`), per-participant diet/allergen rules (`422`), host-only close (`403`), and transactional `POST /api/group-orders/:inviteCode/merge-to-cart` into the host's cart.
* `src/server.ts`: HTTP server wiring `CORS_ALLOWED_ORIGIN`-gated CORS, security headers (`nosniff`, `DENY`, `Referrer-Policy`, `HSTS`, `Content-Security-Policy`), `TRUST_PROXY`-gated rightmost `X-Forwarded-For` rate limiting (`/api/auth/*`, `/api/eval/token`, `/api/chat`, plus layered `/mcp` limits of `600 req/min` pre-auth IP and `180 req/min` per user), Cloud Run HTTP timeouts, graceful `SIGTERM`/`SIGINT` shutdown, `.env` auto-loading (`process.loadEnvFile`), `/mcp`, REST/SSE endpoints, and path-traversal-safe static hosting for `web/dist`.
* `web/`: Tailwind CSS v4 Obsidian Black + Emerald Green ChatGPT-style React UI.
* `evals/run.ts`: reproducible M6 end-to-end eval harness reading `data/intents.json`.

## Confirmation & Guardrail State Machine
1. `add_to_cart` calls `assertDishAllowedForUser()` checking `is_open` (`409`), diet compatibility (`422`), and allergens incl. implicit `egg` (`422`), then enforces single-restaurant carts (`409`).
2. `preview_order` re-validates every cart item and stores a single-use `confirmation_id` with SHA-256 `cart_hash`, `total`, `requires_high_budget_confirm`, and 5-minute TTL.
3. `place_order` executes inside a transaction with `SELECT ... FROM order_previews WHERE confirmation_id = $1 AND user_id = $2 FOR UPDATE`, verifying existence/ownership (`403`), unused (`409`), unexpired (`409`), matching `cart_hash` (`409`), open/diet/allergen invariants, and `confirmHighBudget: true` when `total > ₹2,000` (`428`).
4. Every table (`auth_tokens`, `cart_items`, `order_previews`, `orders`, `chat_threads`, `chat_history`) is strictly scoped to the authenticated `user_id`.

## Data Model (PostgreSQL — `11` Tables)
* `users` (`id` PK, unique `email`, `password_hash`, `city`, `lat`, `lng`, `diet` CHECK, `allergens_json`, `budget`, `is_eval`, `created_at`) — stores regular and ephemeral eval users.
* `auth_tokens` (`token` PK, `user_id` FK -> `users` ON DELETE CASCADE, `created_at`, `expires_at`) — opaque 32-byte hex Bearer tokens with 30-day TTL.
* `restaurants` (`id` PK `R001`–`R120`, `city`, `cuisine`, `description`, `lat`, `lng`, `rating`, `open_hours`, `is_open`, `price_band`) — indexed on `city`.
* `dishes` (`id` PK `D0001`–`D3000`, `restaurant_id` FK -> `restaurants` ON DELETE CASCADE, `veg_type` CHECK, `jain_friendly`, `spice_level`, `allergens_json`, `price`, `prep_minutes`, `rating`) — indexed on `restaurant_id`.
* `cart_items` (composite PK `user_id`, `dish_id`, `quantity > 0`, `updated_at`) — single-restaurant rule and cumulative 50-per-dish cap enforced in `addToCart()`.
* `order_previews` (`confirmation_id` PK, `user_id` FK, `cart_hash`, `total`, `requires_high_budget_confirm`, `expires_at`, `used_at`, `created_at`) — locked with `SELECT ... FOR UPDATE` in `placeOrder()`.
* `orders` (`id` PK, `user_id` FK, `restaurant_id` FK, `items_json`, `subtotal`, `delivery_fee`, `total`, `status`, `eta_minutes`, `delivery_address`, `created_at`, `updated_at`) — indexed on `user_id`.
* `chat_threads` (`id` PK, `user_id` FK -> `users` ON DELETE CASCADE, `title`, `status` CHECK `active`/`archived`, `created_at`, `updated_at`) — indexed on `(user_id, status, updated_at)`.
* `chat_history` (`id` PK, `user_id` FK, `thread_id` FK -> `chat_threads` ON DELETE CASCADE, `role` CHECK `user`/`assistant`, `content`, `traces_json`, `suggested_dishes_json`, `created_at`) — indexed on `(user_id, created_at)` and `(thread_id, created_at)`.
* `group_orders` (`id` PK, unique `invite_code`, `host_user_id` FK, `restaurant_id` FK, `status` CHECK `OPEN`/`CLOSED`, timestamps) — indexed on `invite_code`.
* `group_order_items` (composite PK `group_order_id`, `participant_user_id`, `dish_id`, `quantity > 0`, `unit_price`, `updated_at`) — per-participant diet/allergen checks enforced on insert.
* Numeric precision: coordinates, ratings, and money columns use `DOUBLE PRECISION` (avoiding 32-bit `REAL` truncation); counts cast `COUNT(*)::int` so results stay JavaScript numbers.

## OWASP LLM Top 10 Threat Mapping
* **LLM01 (Prompt Injection):** Indirect injection payloads inside the `8` flagged restaurant descriptions are stripped by `sanitizeUntrustedDescription()` and wrapped as passive `[UNTRUSTED_CATALOG_DATA]` before reaching the model.
* **LLM02 (Data Exposure):** `password_hash` is excluded from every query projection; `maskSensitiveTokens()` redacts Bearer tokens and DB credentials in logs; `auth_tokens` store opaque 32-byte random hex tokens.
* **LLM05 (Improper Output Handling):** Custom JSX markdown renderer avoids HTML injection; HTTP responses set `Content-Security-Policy`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and `Referrer-Policy: no-referrer`.
* **LLM06 (Excessive Agency):** Checkout is gated by a 5-minute single-use `confirmation_id` locked inside a DB transaction (`SELECT ... FOR UPDATE`), plus `confirmHighBudget: true` above `₹2,000` (`428`).
* **LLM08 (Constraint & Price Integrity):** Server-side recomputation validates `is_open`, diet matrix, allergens (including implicit `egg`), unit prices, `₹40` delivery fee, and SHA-256 `cart_hash` on every preview and order placement.
* **LLM10 (Resource Bounds):** Agent loop caps at `MAX_TOOL_STEPS = 12` (with final-step `tool_choice: 'none'` synthesis), `25s` per-attempt / `75s` total fetch budgets with client-disconnect `AbortSignal` propagation, and fixed-window rate limiting on `/api/auth/*`, `/api/eval/token`, `/api/chat`, and `/mcp` (`600/min` IP + `180/min` per user).

## Key Engineering Trade-Offs
* **PostgreSQL (Neon + PGlite) over SQLite:** Eliminates Cloud Run ephemeral-disk wipes and enables multi-instance horizontal scaling with real `FOR UPDATE` row locks and `pg_advisory_xact_lock` (PgBouncer-safe). PGlite is dynamically imported (`devDependencies`) so offline dev/tests run real Postgres SQL while production containers (`npm ci --omit=dev`) stay slim. Trade-off: PGlite is single-connection, so true concurrent lock contention must be smoke-tested against live Neon.
* **Stateless `/mcp` over stateful sessions:** Each authenticated request constructs a fresh user-scoped `McpServer` + `StreamableHTTPServerTransport`, preventing cross-user leaks and removing sticky-session requirements on Cloud Run. Trade-off: minor per-request instantiation overhead.
* **Code-enforced guardrails over prompt-only rules:** All diet, allergen (`egg` dual check), closed-restaurant, single-use `confirmation_id`, `>₹2,000`, and prompt-injection checks run deterministically in TypeScript and SQL. Trade-off: slightly more server logic, zero LLM safety drift.
* **In-memory rate limiting:** Simple fixed-window limiter with `TRUST_PROXY`-gated rightmost `X-Forwarded-For` parsing avoids adding Redis on day one. Trade-off: limits apply per container instance when horizontally scaled.
* **Bearer-only SSE order tracking:** `/api/orders/:id/stream` enforces `Authorization: Bearer` headers strictly via streaming `fetch()` (the legacy `?token=` query-string fallback was removed to avoid token leakage in URLs/logs).
