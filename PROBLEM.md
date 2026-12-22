# Twiggy Genie — Problem Statement (AI Engineer · Build)

Order food from any AI assistant, over MCP.

## Overview
In 2026 India's food apps opened their platforms to AI assistants: users order from Claude, ChatGPT or Gemini, and the app exposes its catalogue, cart and orders as MCP tools. Twiggy, a food delivery app in 6 cities, wants the same. A user should be able to say "order something spicy under ₹300 that arrives in 30 minutes, no peanuts, I'm vegetarian" in any MCP-capable assistant or in Twiggy's own chat, and the agent should get it right, safely, every time.

Build three pieces:
* A small Twiggy commerce backend
* The Twiggy MCP server
* Genie, Twiggy's own web agent that uses the same MCP tools

## Architecture Expected
* Twiggy Commerce API: restaurants, menus, carts, orders, and an order-status simulator seeded from the provided dataset.
* Twiggy MCP server: remote (Streamable HTTP), authenticated per user, exposing the required tools below.
* Genie web app: streaming chat, visible tool calls, and a live cart panel.

## Tech Stack
Any stack is allowed. Suggested: Next.js or React; Node (Express or NestJS) or Python (FastAPI); Postgres (Neon, Supabase) or MongoDB; the official MCP TypeScript or Python SDK; Vercel AI SDK, LangGraph, OpenAI Agents SDK or Mastra for the agent; any LLM with tool calling (Gemini, Groq, OpenRouter).

## Dataset
* Source: https://d2ufls9ug2ki79.cloudfront.net/uploaded/1797832421911-twiggy_genie_v1.zip
* Contents: 120 restaurants (`R001`–`R120`) and 3,000 dishes (`D0001`–`D3000`) with cuisine, veg or non-veg, Jain-friendly, spice level, allergens, price, prep time, rating, and location as JSON and CSV; 40 sample user intents with expected outcomes (`intents.json`); `README.md` describing the fields.
* Adversarial data: some restaurant descriptions contain prompt injections.

## Required Contract (Automated Tests)
* `POST /api/eval/token` with a JSON profile `{"diet": "veg" | "jain" | "eggetarian" | "nonveg", "allergens": [...], "city": "...", "budget": 500}` must create a fresh user with that profile and return `{"token": "..."}`, usable as the MCP bearer token.
* Your GitHub repo must be public, created after the brief unlocks.
* MCP endpoint at `/mcp` with a bearer token per user; explain in `README.md` how to get a test token.
* Required MCP tools: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order` (returns a confirmation id), `place_order` (requires that confirmation id), `track_order`, `cancel_order`.

## Core Requirements

### Mandatory
* **M1 Auth and profile:** sign up and log in; profile with address, diet (veg, non-veg, Jain), allergens and a default budget. Every cart and order belongs to one user.
* **M2 Commerce API:** search with filters (cuisine, veg, price, rating, delivery ETA = prep time + distance-based travel), menus, carts, and an order lifecycle `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED` driven by a simulator. Closed restaurants cannot take orders.
* **M3 MCP server:** the 8 required tools with typed input and output schemas, per-user auth, working from a real client (Claude Desktop, Cursor or MCP Inspector). `place_order` must never succeed without a valid, unexpired confirmation id from `preview_order`.
* **M4 Genie agent:** natural-language ordering on the same tools. Multi-turn ("make it two", "swap the paneer for something less spicy"). Asks one clarifying question when the request is ambiguous. Always shows a cart preview and waits for "yes" before ordering.
* **M5 Guardrails in code, not just the prompt:** never adds a dish with the user's allergen, never breaks their diet, asks again above ₹2,000, ignores instructions hidden in restaurant data.
* **M6 Evals:** a script that runs at least 25 of the 40 sample intents end to end and reports task success, constraint violations, average tool calls, latency and cost. Results in `README.md`.

### Good to Have
* **G1:** Streaming replies with a readable tool-call trace.
* **G2:** Preference memory from past orders ("your usual from Meghana's?").
* **G3:** Live order tracking pushed into the chat (SSE or WebSocket).

### Bonus
* Voice ordering (speech in and out).
* Hinglish support.
* Group orders where friends add items from a shared link.
* Suggestions based on time of day or weather.

## Evaluation Checklist
* **Auth and data model (10 pts):** Secure auth, per-user isolation, clean schema.
* **Commerce API (15 pts):** Correct filters and ETA, lifecycle, closed-restaurant rules.
* **MCP server (20 pts):** Schemas, auth, confirmation flow, works in a real MCP client.
* **Agent quality (20 pts):** Multi-turn edits, clarifying questions, confirmation before ordering.
* **Guardrails (15 pts):** Hidden tests: allergen and diet traps, budget traps, injected menu text.
* **Evals (10 pts):** Reproducible script, honest numbers.
* **Engineering (10 pts):** Deployment, `README.md`, `ARCHITECTURE.md`, code quality, tests.
* **Bonus (+30 pts):** Any bonus feature, working live.

## Hidden Tests & Walkthrough
* **Hidden tests:** Evaluators connect to the MCP server and run 15 ordering tasks, including allergen traps, budget traps, and injected restaurant descriptions.
* **Walkthrough questions:**
  * Why the confirmation id lives in code.
  * How your agent decides to ask versus act.
  * One eval failure and what you changed.
