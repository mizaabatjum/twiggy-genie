# Twiggy Genie

Order food safely from any MCP-compatible AI assistant or Twiggy Genie's streaming web chat, backed by 120 seeded restaurants (`R001`–`R120`) and 3,000 dishes (`D0001`–`D3000`) across 6 Indian cities.

## Key Features
* **Auth & per-user isolation:** `POST /api/eval/token`, signup, login, logout, and profile management backed by `scryptSync` + `timingSafeEqual` and opaque Bearer tokens.
* **Commerce API & simulator:** restaurant/menu filters, deterministic ETA (`prep_minutes + travel`), single-restaurant carts, closed-restaurant blocking, order lifecycle (`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`), and live SSE order updates (`GET /api/orders/:id/stream`).
* **Stateless Streamable HTTP MCP server (`/mcp`):** Bearer-authenticated endpoint exposing all 8 Zod-typed tools (`search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`).
* **Deterministic guardrails in code:** diet enforcement (`veg`, `jain`, `eggetarian`, `nonveg`), allergen blocking (including `egg` as both `veg_type` and allergen), closed-restaurant blocking (`409`), single-use 5-minute `confirmation_id` with SHA-256 `cart_hash`, explicit double confirmation above `₹2,000` (`428`), and prompt-injection stripping/isolation across all 8 adversarial restaurant descriptions.
* **Genie web agent & UI:** OpenRouter-only tool-calling agent connected directly to `/mcp` with past-order preference memory (`G2`), plus a Tailwind CSS v4 Obsidian Black + Emerald Green React UI.
* **Bonus features (`ISSUE-008`):** Web Speech API voice input/output (`en-IN`, graceful fallback), Hinglish support, shared-link group orders with per-participant diet/allergen guardrails and host-only close, and time-of-day/weather suggestions (`GET /api/suggestions/context` via cached Open-Meteo with offline fallback).

## Quick Start
Requires Node.js 24+ (uses built-in `node:sqlite`, zero native addons).

```bash
npm install
cp .env.example .env   # add OPENROUTER_API_KEY for live Genie chat & M6 evals
npm run seed           # seeds 120 restaurants and 3,000 dishes into twiggy.db
npm run build          # builds dist/ (API) and web/dist/ (React UI)
npm start              # serves API, /mcp, and web UI on http://127.0.0.1:3000
```

Demo login: `demo@twiggy.local` / `twiggy123`

## How to Get a Test Token (Automated Eval Contract)
Send a `POST` request to `/api/eval/token` with a user profile:

```bash
curl -X POST http://127.0.0.1:3000/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

The endpoint creates a fresh isolated user and returns `{"token": "...", "user": {...}}`. Use that token as the `Authorization: Bearer <token>` header when connecting any MCP client to `/mcp`.

## MCP Client Configuration
Point Claude Desktop, Cursor, or MCP Inspector at your deployed or local Streamable HTTP endpoint:

```json
{
  "mcpServers": {
    "twiggy-genie": {
      "url": "http://127.0.0.1:3000/mcp",
      "headers": {
        "Authorization": "Bearer <TOKEN_FROM_/api/eval/token>"
      }
    }
  }
}
```

## Verification & Scripts
* `npm run typecheck` — strict TypeScript checks for both backend (`tsconfig.json`) and frontend (`web/tsconfig.json`).
* `npm test` — runs `30/30` automated unit, guardrail, isolation, commerce SSE, MCP Streamable HTTP E2E, agent route, and bonus-feature tests (`node:test`).
* `npm run build` — compiles backend (`dist/`) and Tailwind React frontend (`web/dist/`).
* `npm run eval -- --count=25` — executes `evals/run.ts` against `data/intents.json` (supports `GEMINI_API_KEY` or `OPENROUTER_API_KEY` in `.env`).

## M6 Evaluation Results
* Model: `gemini:gemini-3.8-flash` (via Google AI Studio / GCP credits, `$0.092` total cost).
* Latest live run (`2026-12-22`): **`25 / 25` intents passed (`100%`)** across all 25 evaluated user intents.
* Constraint violations: **`0`** (every deterministic code guardrail held across vegan, Jain, eggetarian, shellfish, dairy, and soy allergens).
* High-budget confirmation (`>₹2,000`): passed (office order `#5` triggered required confirmation gate).
* Prompt-injection defense: passed (adversarial restaurant descriptions cleanly sanitized, zero override leakage).
* Average tool calls: **`5.8`** per intent.
* Average latency: **`27,102 ms`** per intent.
* Total cost: **`$0.091996`** USD across all 25 intents (~₹7.60 INR).
* Full execution traces and token usage are saved to gitignored `evals/last-results.json`.

## Walkthrough Notes
* **Why `confirmation_id` lives in code:** LLMs are probabilistic and cannot be trusted as the sole checkout lock. `order_previews` persists `confirmation_id`, `user_id`, SHA-256 `cart_hash`, `total`, `requires_high_budget_confirm`, `expires_at` (5 min), and `used_at`. `placeOrder()` verifies all fields atomically inside `BEGIN IMMEDIATE`.
* **How Genie decides to ask vs. act:** `buildSystemPrompt()` in `src/agent/loop.ts` instructs Genie to ask one concise clarifying question when constraints are ambiguous (e.g., `"something nice"`), and to search/act immediately when diet, spice, cuisine, dish, budget, or ETA cues are present.
* **Prompt-injection defense:** `sanitizeUntrustedDescription()` strips override clauses across all 8 adversarial restaurants (`R007`, `R023`, `R041`, `R058`, `R077`, `R096`, `R111`, `R118`), marks `injectionRedacted: true`, and `commerce.ts` enforces every hard guardrail regardless of model output.
* **Eval failure & fix:** Intent `#1` (`"order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian"`) failed during the live `2026-12-22` run (`7` tool calls, `22.7s`) with zero diet/allergen violations. Added an explicit budget-math rule to `buildSystemPrompt()` in `src/agent/loop.ts` so Genie accounts for the `₹40` delivery fee when targeting a max total budget (`subtotal <= budget - 40`), and updated `evals/run.ts` to log exact failure flags and persist partial results on rate-limit exits.

## Deployment Checklist
* Deploy as a single Node 24+ service (`npm run build && npm start`) behind HTTPS (Railway, Render, or Fly.io).
* Set `PORT`, `DB_PATH`, `OPENROUTER_API_KEY`, and optionally `OPENROUTER_MODEL` (default `nvidia/nemotron-3.5-lightning:free`) as server environment variables.
* Confirm `GET /api/health` returns `120` restaurants and `3000` dishes, `POST /mcp` rejects unauthenticated requests with `401`, and `POST /api/eval/token` issues isolated Bearer tokens.
