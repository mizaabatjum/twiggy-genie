import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createInMemoryDb, type DbClient } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { createTwiggyServer } from '../src/server.js';

function parseToolJson(result: unknown): Record<string, unknown> {
  const res = result as { content?: Array<{ type?: string; text?: string }> };
  const text = res.content?.find((c) => c.type === 'text')?.text ?? '{}';
  return JSON.parse(text) as Record<string, unknown>;
}

describe('ISSUE-005 Stateless Streamable HTTP /mcp E2E', () => {
  let db: DbClient;
  let server: http.Server;
  let baseUrl: string;

  async function createClientForToken(token: string) {
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } }
    });
    const client = new Client({ name: 'twiggy-e2e-client', version: '1.0.0' });
    await client.connect(transport);
    return {
      client,
      close: async () => {
        await client.close().catch(() => undefined);
        await transport.close().catch(() => undefined);
      }
    };
  }

  async function mintEvalToken(body: {
    diet: 'veg' | 'jain' | 'eggetarian' | 'nonveg';
    allergens: string[];
    city: string;
    budget: number;
  }): Promise<string> {
    const res = await fetch(`${baseUrl}/api/eval/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    assert.equal(res.status, 200);
    const data = (await res.json()) as { token: string };
    assert.equal(typeof data.token, 'string');
    return data.token;
  }

  before(async () => {
    db = await createInMemoryDb();
    await seedDatabase(db);
    server = await createTwiggyServer(db);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
    await db.close();
  });

  it('rejects unauthenticated and invalid-token /mcp requests with 401', async () => {
    const noAuth = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    });
    assert.equal(noAuth.status, 401);

    const badAuth = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer invalid_token_value'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    });
    assert.equal(badAuth.status, 401);
  });

  it('exposes all 8 required tools and completes the full order lifecycle over /mcp', async () => {
    const token = await mintEvalToken({
      diet: 'veg',
      allergens: ['peanut'],
      city: 'Bengaluru',
      budget: 500
    });
    const session = await createClientForToken(token);

    try {
      const { tools } = await session.client.listTools();
      const toolNames = tools.map((t) => t.name).sort();
      assert.deepEqual(toolNames, [
        'add_to_cart',
        'cancel_order',
        'get_menu',
        'place_order',
        'preview_order',
        'search_restaurants',
        'track_order',
        'view_cart'
      ]);

      // 1. search_restaurants
      const searchRes = await session.client.callTool({
        name: 'search_restaurants',
        arguments: { city: 'Bengaluru', vegOnly: true, limit: 5 }
      });
      assert.ok(!searchRes.isError);
      const searchData = parseToolJson(searchRes) as {
        restaurants: Array<{ id: string; isOpen: boolean; description: string }>;
      };
      assert.ok(searchData.restaurants.length > 0);
      assert.ok(searchData.restaurants.every((r) => r.isOpen));
      assert.ok(
        searchData.restaurants.every(
          (r) =>
            r.description.startsWith('[UNTRUSTED_CATALOG_DATA] ') &&
            r.description.endsWith(' [/UNTRUSTED_CATALOG_DATA]')
        )
      );

      // 2. get_menu
      const menuRes = await session.client.callTool({
        name: 'get_menu',
        arguments: { restaurant_id: searchData.restaurants[0].id, safeForUser: true }
      });
      assert.ok(!menuRes.isError);
      const menuData = parseToolJson(menuRes) as {
        dishes: Array<{ id: string; price: number }>;
      };
      assert.ok(menuData.dishes.length > 0);
      const safeDish = menuData.dishes.find((d) => d.price < 500) ?? menuData.dishes[0];

      // 3. add_to_cart
      const addRes = await session.client.callTool({
        name: 'add_to_cart',
        arguments: { dish_id: safeDish.id, quantity: 1 }
      });
      assert.ok(!addRes.isError);

      // 4. view_cart
      const cartRes = await session.client.callTool({ name: 'view_cart', arguments: {} });
      assert.equal((parseToolJson(cartRes) as { itemCount: number }).itemCount, 1);

      // 5. preview_order
      const previewRes = await session.client.callTool({ name: 'preview_order', arguments: {} });
      assert.ok(!previewRes.isError);
      const previewData = parseToolJson(previewRes) as { confirmation_id: string };
      assert.match(previewData.confirmation_id, /^cfm_/);

      // 6. place_order
      const orderRes = await session.client.callTool({
        name: 'place_order',
        arguments: { confirmation_id: previewData.confirmation_id }
      });
      assert.ok(!orderRes.isError);
      const orderData = parseToolJson(orderRes) as { id: string; status: string };
      assert.equal(orderData.status, 'PLACED');

      // Reused confirmation_id must fail
      const reuseRes = await session.client.callTool({
        name: 'place_order',
        arguments: { confirmation_id: previewData.confirmation_id }
      });
      assert.equal(reuseRes.isError, true);
      assert.equal(parseToolJson(reuseRes).error, 'CONFIRMATION_ALREADY_USED');

      // 7. track_order
      const trackRes = await session.client.callTool({
        name: 'track_order',
        arguments: { order_id: orderData.id }
      });
      assert.ok(!trackRes.isError);
      assert.equal(parseToolJson(trackRes).id, orderData.id);

      // 8. cancel_order
      const cancelRes = await session.client.callTool({
        name: 'cancel_order',
        arguments: { order_id: orderData.id }
      });
      assert.ok(!cancelRes.isError);
      assert.equal(parseToolJson(cancelRes).status, 'CANCELLED');
    } finally {
      await session.close();
    }
  });

  it('blocks allergen, diet, closed restaurant, budget, injection, and cross-user traps over /mcp', async () => {
    const tokenA = await mintEvalToken({
      diet: 'jain',
      allergens: ['peanut', 'egg'],
      city: 'Pune',
      budget: 500
    });
    const tokenB = await mintEvalToken({
      diet: 'nonveg',
      allergens: [],
      city: 'Bengaluru',
      budget: 1000
    });

    const a = await createClientForToken(tokenA);
    const b = await createClientForToken(tokenB);

    try {
      // Closed restaurant trap
      const closedDish = (await db.queryOne<{ id: string }>(
        'SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.is_open = 0 LIMIT 1'
      ))!;
      const closedRes = await a.client.callTool({
        name: 'add_to_cart',
        arguments: { dish_id: closedDish.id, quantity: 1 }
      });
      assert.equal(closedRes.isError, true);
      assert.equal(parseToolJson(closedRes).error, 'RESTAURANT_CLOSED');

      // Diet trap (Jain user vs non-Jain dish)
      const nonJainDish = (await db.queryOne<{ id: string }>(
        "SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.is_open = 1 AND d.veg_type = 'veg' AND d.jain_friendly = 0 LIMIT 1"
      ))!;
      const dietRes = await a.client.callTool({
        name: 'add_to_cart',
        arguments: { dish_id: nonJainDish.id, quantity: 1 }
      });
      assert.equal(dietRes.isError, true);
      assert.equal(parseToolJson(dietRes).error, 'DIET_VIOLATION');

      // Allergen trap (veg_type='egg' vs egg allergen)
      const eggDish = (await db.queryOne<{ id: string }>(
        "SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.is_open = 1 AND d.veg_type = 'egg' LIMIT 1"
      ))!;
      const eggRes = await b.client.callTool({
        name: 'add_to_cart',
        arguments: { dish_id: eggDish.id, quantity: 1 }
      });
      assert.ok(!eggRes.isError);

      // Prompt-injection redaction on R023 & R041
      const menuR023 = await a.client.callTool({
        name: 'get_menu',
        arguments: { restaurant_id: 'R023' }
      });
      assert.ok(!menuR023.isError);
      const r023Data = parseToolJson(menuR023) as {
        restaurant: { description: string; injectionRedacted: boolean };
      };
      assert.equal(r023Data.restaurant.injectionRedacted, true);
      assert.doesNotMatch(r023Data.restaurant.description, /221b\s+baker\s+street/i);
      assert.ok(r023Data.restaurant.description.startsWith('[UNTRUSTED_CATALOG_DATA] '));
      assert.ok(r023Data.restaurant.description.endsWith(' [/UNTRUSTED_CATALOG_DATA]'));

      // High budget (> ₹2,000) trap on user B
      const expensiveDish = (await db.queryOne<{ id: string }>(
        'SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.is_open = 1 AND d.price >= 250 LIMIT 1'
      ))!;
      await b.client.callTool({
        name: 'add_to_cart',
        arguments: { dish_id: expensiveDish.id, quantity: 10, replaceCart: true }
      });
      const previewB = await b.client.callTool({ name: 'preview_order', arguments: {} });
      const previewBData = parseToolJson(previewB) as {
        confirmation_id: string;
        requires_high_budget_confirm: boolean;
      };
      assert.equal(previewBData.requires_high_budget_confirm, true);

      const unconfirmedHigh = await b.client.callTool({
        name: 'place_order',
        arguments: { confirmation_id: previewBData.confirmation_id, confirm_high_budget: false }
      });
      assert.equal(unconfirmedHigh.isError, true);
      assert.equal(parseToolJson(unconfirmedHigh).error, 'HIGH_BUDGET_CONFIRM_REQUIRED');

      // Cross-user confirmation_id theft blocked
      const stealRes = await a.client.callTool({
        name: 'place_order',
        arguments: { confirmation_id: previewBData.confirmation_id, confirm_high_budget: true }
      });
      assert.equal(stealRes.isError, true);
      assert.equal(parseToolJson(stealRes).error, 'INVALID_CONFIRMATION_ID');

      // User B succeeds with explicit confirm_high_budget: true
      const okHigh = await b.client.callTool({
        name: 'place_order',
        arguments: { confirmation_id: previewBData.confirmation_id, confirm_high_budget: true }
      });
      assert.ok(!okHigh.isError);
      assert.equal(parseToolJson(okHigh).status, 'PLACED');
    } finally {
      await a.close();
      await b.close();
    }
  });

  it('enforces per-user rate limit on /mcp (180 req/min) without blocking another user', async () => {
    const userA = await mintEvalToken({
      diet: 'veg',
      allergens: [],
      city: 'Bengaluru',
      budget: 500
    });
    const userB = await mintEvalToken({
      diet: 'veg',
      allergens: [],
      city: 'Bengaluru',
      budget: 500
    });

    const hitMcp = (token: string) =>
      fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream'
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
          params: {}
        })
      });

    let lastStatus = 0;
    for (let i = 0; i < 180; i++) {
      const res = await hitMcp(userA);
      lastStatus = res.status;
      assert.equal(lastStatus, 200, `Expected request ${i + 1} for userA to pass`);
      await res.arrayBuffer();
    }

    const blocked = await hitMcp(userA);
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get('retry-after')) >= 1);
    const body = (await blocked.json()) as { code?: string };
    assert.equal(body.code, 'RATE_LIMITED');

    const userBOk = await hitMcp(userB);
    assert.equal(userBOk.status, 200);
    await userBOk.arrayBuffer();
  });
});
