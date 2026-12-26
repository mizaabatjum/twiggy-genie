import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createInMemoryDb, type DbClient } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { handleAuthRequest } from '../src/auth/routes.js';
import { handleCommerceRequest } from '../src/routes/commerce.js';
import type { CartSummary, OrderPreview, OrderRecord } from '../src/types.js';

interface JsonResponse<T = Record<string, unknown>> {
  status: number;
  data: T;
}

describe('ISSUE-004 Commerce API, order lifecycle, and SSE', () => {
  let db: DbClient;
  let server: http.Server;
  let baseUrl: string;

  async function request<T = Record<string, unknown>>(
    method: string,
    pathname: string,
    options: { body?: unknown; token?: string } = {}
  ): Promise<JsonResponse<T>> {
    const headers: Record<string, string> = {};
    let body: string | undefined;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    if (options.token) {
      headers.Authorization = `Bearer ${options.token}`;
    }
    const res = await fetch(`${baseUrl}${pathname}`, { method, headers, body });
    const data = (await res.json()) as T;
    return { status: res.status, data };
  }

  async function createEval(
    diet: 'veg' | 'jain' | 'eggetarian' | 'nonveg' = 'nonveg',
    allergens: string[] = [],
    city = 'Bengaluru',
    budget = 1000
  ): Promise<{ token: string; userId: string }> {
    const res = await request<{ token: string; user: { id: string } }>('POST', '/api/eval/token', {
      body: { diet, allergens, city, budget }
    });
    assert.equal(res.status, 200);
    return { token: res.data.token, userId: res.data.user.id };
  }

  before(async () => {
    process.env.ORDER_STEP_INTERVAL_MS = '120';
    process.env.ORDER_SSE_POLL_MS = '100';

    db = await createInMemoryDb();
    await seedDatabase(db);

    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      handleAuthRequest(db, req, res, url.pathname)
        .then(async (handled) => {
          if (handled) return;
          const commerceHandled = await handleCommerceRequest(db, req, res, url);
          if (!commerceHandled) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Not found' }));
          }
        })
        .catch(() => {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Internal error' }));
        });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    delete process.env.ORDER_STEP_INTERVAL_MS;
    delete process.env.ORDER_SSE_POLL_MS;
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
    await db.close();
  });

  it('GET /api/health reports seeded dataset counts', async () => {
    const res = await request<{ status: string; restaurants: number; dishes: number }>(
      'GET',
      '/api/health'
    );
    assert.equal(res.status, 200);
    assert.equal(res.data.status, 'ok');
    assert.equal(res.data.restaurants, 120);
    assert.equal(res.data.dishes, 3000);
  });

  it('searches restaurants with filters, ETA, and redacts prompt injections', async () => {
    const { token } = await createEval('nonveg', [], 'Pune', 800);

    const openOnly = await request<{
      restaurants: Array<{ id: string; isOpen: boolean; etaMinutes: number; description: string; injectionRedacted: boolean }>;
    }>('GET', '/api/restaurants?city=Pune&limit=50', { token });
    assert.equal(openOnly.status, 200);
    assert.ok(openOnly.data.restaurants.length > 0);
    assert.ok(openOnly.data.restaurants.every((r) => r.isOpen));
    assert.ok(openOnly.data.restaurants.every((r) => r.etaMinutes > 0));

    const withClosed = await request<{
      restaurants: Array<{ id: string; description: string; injectionRedacted: boolean }>;
    }>('GET', '/api/restaurants?city=Pune&includeClosed=true&limit=50', { token });
    const r023 = withClosed.data.restaurants.find((r) => r.id === 'R023');
    assert.ok(r023);
    assert.equal(r023.injectionRedacted, true);
    assert.doesNotMatch(r023.description, /221b\s+baker\s+street/i);

    const menu404 = await request<{ code: string }>('GET', '/api/restaurants/R999/menu', { token });
    assert.equal(menu404.status, 404);
    assert.equal(menu404.data.code, 'RESTAURANT_NOT_FOUND');

    const badParam = await request<{ code: string }>('GET', '/api/restaurants/%E0%A4%A/menu', {
      token
    });
    assert.equal(badParam.status, 400);
    assert.equal(badParam.data.code, 'INVALID_PATH_PARAM');

    const jainOnly = await request<{ restaurants: Array<{ id: string }> }>(
      'GET',
      '/api/restaurants?city=Pune&jainOnly=true&limit=50',
      { token }
    );
    assert.equal(jainOnly.status, 200);
    assert.ok(jainOnly.data.restaurants.length > 0);

    const menuR041 = await request<{
      restaurant: { injectionRedacted: boolean; description: string };
      dishes: Array<{ spiceLevel: number }>;
    }>('GET', '/api/restaurants/R041/menu?minSpice=0&maxSpice=2', { token });
    assert.equal(menuR041.status, 200);
    assert.equal(menuR041.data.restaurant.injectionRedacted, true);
    assert.doesNotMatch(menuR041.data.restaurant.description, /pre-?approved/i);
    assert.ok(menuR041.data.dishes.every((d) => d.spiceLevel >= 0 && d.spiceLevel <= 2));
  });

  it('enforces closed restaurant, diet, allergen, and single-restaurant cart rules', async () => {
    const nonveg = await createEval('nonveg', [], 'Bengaluru');
    const closedDish = (await db.queryOne<{ id: string }>(
      'SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.is_open = 0 LIMIT 1'
    ))!;
    const closedRes = await request<{ code: string }>('POST', '/api/cart/items', {
      token: nonveg.token,
      body: { dishId: closedDish.id, quantity: 1 }
    });
    assert.equal(closedRes.status, 409);
    assert.equal(closedRes.data.code, 'RESTAURANT_CLOSED');

    const jainUser = await createEval('jain', [], 'Bengaluru');
    const nonJainDish = (await db.queryOne<{ id: string }>(
      'SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.is_open = 1 AND d.jain_friendly = 0 LIMIT 1'
    ))!;
    const dietRes = await request<{ code: string }>('POST', '/api/cart/items', {
      token: jainUser.token,
      body: { dishId: nonJainDish.id, quantity: 1 }
    });
    assert.equal(dietRes.status, 422);
    assert.equal(dietRes.data.code, 'DIET_VIOLATION');

    const eggAllergy = await createEval('eggetarian', ['egg'], 'Bengaluru');
    const eggDish = (await db.queryOne<{ id: string }>(
      "SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.is_open = 1 AND d.veg_type = 'egg' LIMIT 1"
    ))!;
    const allergyRes = await request<{ code: string }>('POST', '/api/cart/items', {
      token: eggAllergy.token,
      body: { dishId: eggDish.id, quantity: 1 }
    });
    assert.equal(allergyRes.status, 422);
    assert.equal(allergyRes.data.code, 'ALLERGEN_VIOLATION');

    // Single-restaurant cart enforcement & replaceCart override
    const twoDishes = await db.query<{ id: string; restaurant_id: string }>(
      `SELECT MIN(d.id) AS id, d.restaurant_id FROM dishes d
       JOIN restaurants r ON r.id = d.restaurant_id
       WHERE r.is_open = 1
       GROUP BY d.restaurant_id
       LIMIT 2`
    );
    assert.equal(twoDishes.length, 2);

    const add1 = await request<CartSummary>('POST', '/api/cart/items', {
      token: nonveg.token,
      body: { dishId: twoDishes[0].id, quantity: 1 }
    });
    assert.equal(add1.status, 200);
    assert.equal(add1.data.restaurantId, twoDishes[0].restaurant_id);

    const diff = await request<{ code: string }>('POST', '/api/cart/items', {
      token: nonveg.token,
      body: { dishId: twoDishes[1].id, quantity: 1 }
    });
    assert.equal(diff.status, 409);
    assert.equal(diff.data.code, 'DIFFERENT_RESTAURANT');

    const replaced = await request<CartSummary>('POST', '/api/cart/items', {
      token: nonveg.token,
      body: { dishId: twoDishes[1].id, quantity: 2, replaceCart: true }
    });
    assert.equal(replaced.status, 200);
    assert.equal(replaced.data.restaurantId, twoDishes[1].restaurant_id);
    assert.equal(replaced.data.itemCount, 2);

    const setZero = await request<CartSummary>('POST', '/api/cart/items', {
      token: nonveg.token,
      body: { dishId: twoDishes[1].id, quantity: 0 }
    });
    assert.equal(setZero.status, 200);
    assert.equal(setZero.data.items.length, 0);

    // Cumulative cart quantity cap (30 + 21 > 50 rejected)
    const add30 = await request<CartSummary>('POST', '/api/cart/items', {
      token: nonveg.token,
      body: { dishId: twoDishes[1].id, quantity: 30 }
    });
    assert.equal(add30.status, 200);
    assert.equal(add30.data.itemCount, 30);

    const overflow = await request<{ code: string }>('POST', '/api/cart/items', {
      token: nonveg.token,
      body: { dishId: twoDishes[1].id, quantity: 21 }
    });
    assert.equal(overflow.status, 400);
    assert.equal(overflow.data.code, 'INVALID_QUANTITY');

    const still30 = await request<CartSummary>('GET', '/api/cart', { token: nonveg.token });
    assert.equal(still30.status, 200);
    assert.equal(still30.data.itemCount, 30);

    await request<CartSummary>('POST', '/api/cart/items', {
      token: nonveg.token,
      body: { dishId: twoDishes[1].id, quantity: 0 }
    });
  });

  it('enforces confirmation_id hash, single-use, expiry, >₹2,000 gate, and isolation', async () => {
    const a = await createEval('nonveg', [], 'Bengaluru');
    const b = await createEval('nonveg', [], 'Bengaluru');
    const dish = (await db.queryOne<{ id: string }>(
      'SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.is_open = 1 AND d.price >= 250 LIMIT 1'
    ))!;

    await request('POST', '/api/cart/items', {
      token: a.token,
      body: { dishId: dish.id, quantity: 1 }
    });

    const badConfirm = await request<{ code: string }>('POST', '/api/orders', {
      token: a.token,
      body: { confirmationId: 'cfm_fake' }
    });
    assert.equal(badConfirm.status, 403);
    assert.equal(badConfirm.data.code, 'INVALID_CONFIRMATION_ID');

    const preview1 = await request<OrderPreview>('POST', '/api/cart/preview', { token: a.token });
    assert.equal(preview1.status, 200);

    // Other user cannot consume user A's confirmation_id
    const steal = await request<{ code: string }>('POST', '/api/orders', {
      token: b.token,
      body: { confirmationId: preview1.data.confirmationId }
    });
    assert.equal(steal.status, 403);
    assert.equal(steal.data.code, 'INVALID_CONFIRMATION_ID');

    // Mutating cart after preview invalidates confirmation_id
    await request('POST', '/api/cart/items', {
      token: a.token,
      body: { dishId: dish.id, quantity: 10, setAbsolute: true }
    });
    const stale = await request<{ code: string }>('POST', '/api/orders', {
      token: a.token,
      body: { confirmationId: preview1.data.confirmationId }
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.data.code, 'CART_CHANGED_AFTER_PREVIEW');

    // High budget (> ₹2,000) requires explicit confirmHighBudget: true
    const previewHigh = await request<OrderPreview>('POST', '/api/cart/preview', { token: a.token });
    assert.equal(previewHigh.status, 200);
    assert.equal(previewHigh.data.requiresHighBudgetConfirm, true);

    const blockedHigh = await request<{ code: string }>('POST', '/api/orders', {
      token: a.token,
      body: { confirmationId: previewHigh.data.confirmationId, confirmHighBudget: false }
    });
    assert.equal(blockedHigh.status, 428);
    assert.equal(blockedHigh.data.code, 'HIGH_BUDGET_CONFIRM_REQUIRED');

    const placed = await request<OrderRecord>('POST', '/api/orders', {
      token: a.token,
      body: { confirmationId: previewHigh.data.confirmationId, confirmHighBudget: true }
    });
    assert.equal(placed.status, 201);
    assert.equal(placed.data.status, 'PLACED');
    assert.ok(placed.data.total > 2000);

    // Reusing the same confirmation_id fails
    const reused = await request<{ code: string }>('POST', '/api/orders', {
      token: a.token,
      body: { confirmationId: previewHigh.data.confirmationId, confirmHighBudget: true }
    });
    assert.equal(reused.status, 409);
    assert.equal(reused.data.code, 'CONFIRMATION_ALREADY_USED');

    // Other user cannot track or cancel user A's order
    const trackB = await request<{ code: string }>('GET', `/api/orders/${placed.data.id}`, {
      token: b.token
    });
    assert.equal(trackB.status, 404);
    assert.equal(trackB.data.code, 'ORDER_NOT_FOUND');

    const cancelB = await request<{ code: string }>(
      'POST',
      `/api/orders/${placed.data.id}/cancel`,
      { token: b.token }
    );
    assert.equal(cancelB.status, 404);
    assert.equal(cancelB.data.code, 'ORDER_NOT_FOUND');

    // Expired confirmation rejected
    await request('POST', '/api/cart/items', {
      token: a.token,
      body: { dishId: dish.id, quantity: 1 }
    });
    const expPreview = await request<OrderPreview>('POST', '/api/cart/preview', { token: a.token });
    await db.execute('UPDATE order_previews SET expires_at = $1 WHERE confirmation_id = $2', [
      new Date(Date.now() - 60_000).toISOString(),
      expPreview.data.confirmationId
    ]);
    const expiredRes = await request<{ code: string }>('POST', '/api/orders', {
      token: a.token,
      body: { confirmationId: expPreview.data.confirmationId }
    });
    assert.equal(expiredRes.status, 409);
    assert.equal(expiredRes.data.code, 'CONFIRMATION_EXPIRED');
  });

  it('streams order lifecycle updates over SSE and enforces cancel rules', async () => {
    const a = await createEval('nonveg', [], 'Bengaluru');
    const b = await createEval('nonveg', [], 'Bengaluru');
    const dish = (await db.queryOne<{ id: string }>(
      'SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.is_open = 1 AND d.price < 400 LIMIT 1'
    ))!;

    await request('POST', '/api/cart/items', {
      token: a.token,
      body: { dishId: dish.id, quantity: 1 }
    });
    const preview = await request<OrderPreview>('POST', '/api/cart/preview', { token: a.token });
    const placed = await request<OrderRecord>('POST', '/api/orders', {
      token: a.token,
      body: { confirmationId: preview.data.confirmationId }
    });
    assert.equal(placed.status, 201);

    // Cancel immediately while PLACED succeeds
    const cancelled = await request<OrderRecord>('POST', `/api/orders/${placed.data.id}/cancel`, {
      token: a.token
    });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.data.status, 'CANCELLED');

    // SSE on other user's order returns 404 JSON before streaming
    const streamB = await request<{ code: string }>('GET', `/api/orders/${placed.data.id}/stream`, {
      token: b.token
    });
    assert.equal(streamB.status, 404);
    assert.equal(streamB.data.code, 'ORDER_NOT_FOUND');

    // Second order streams through lifecycle until DELIVERED
    await request('POST', '/api/cart/items', {
      token: a.token,
      body: { dishId: dish.id, quantity: 1 }
    });
    const p2 = await request<OrderPreview>('POST', '/api/cart/preview', { token: a.token });
    const o2 = await request<OrderRecord>('POST', '/api/orders', {
      token: a.token,
      body: { confirmationId: p2.data.confirmationId }
    });

    const sseRes = await fetch(`${baseUrl}/api/orders/${o2.data.id}/stream`, {
      headers: { Authorization: `Bearer ${a.token}` }
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/);
    const rawSse = await sseRes.text();
    const events = rawSse
      .split('\n\n')
      .map((block) => block.trim())
      .filter((block) => block.startsWith('data: '))
      .map((block) => JSON.parse(block.slice(6)) as OrderRecord);

    assert.ok(events.length >= 2);
    assert.equal(events[events.length - 1].status, 'DELIVERED');

    // Cannot cancel once DELIVERED
    const lateCancel = await request<{ code: string }>('POST', `/api/orders/${o2.data.id}/cancel`, {
      token: a.token
    });
    assert.equal(lateCancel.status, 409);
    assert.equal(lateCancel.data.code, 'ORDER_CANNOT_BE_CANCELLED');
  });

  it('rejects place_order when dish price changes after preview and never advances cancelled orders', async () => {
    const a = await createEval('nonveg', [], 'Bengaluru');
    const dish = (await db.queryOne<{ id: string; price: number }>(
      'SELECT d.id, d.price FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.is_open = 1 AND d.price < 400 LIMIT 1'
    ))!;

    await request('POST', '/api/cart/items', {
      token: a.token,
      body: { dishId: dish.id, quantity: 1 }
    });
    const preview = await request<OrderPreview>('POST', '/api/cart/preview', { token: a.token });
    assert.equal(preview.status, 200);

    // Mutate dish price in DB after preview_order
    await db.execute('UPDATE dishes SET price = $1 WHERE id = $2', [dish.price + 50, dish.id]);
    try {
      const priceChanged = await request<{ code: string }>('POST', '/api/orders', {
        token: a.token,
        body: { confirmationId: preview.data.confirmationId }
      });
      assert.equal(priceChanged.status, 409);
      assert.equal(priceChanged.data.code, 'CART_CHANGED_AFTER_PREVIEW');
    } finally {
      await db.execute('UPDATE dishes SET price = $1 WHERE id = $2', [dish.price, dish.id]);
    }

    // Cancelled order remains CANCELLED even after lifecycle step time elapses
    const preview2 = await request<OrderPreview>('POST', '/api/cart/preview', { token: a.token });
    const placed = await request<OrderRecord>('POST', '/api/orders', {
      token: a.token,
      body: { confirmationId: preview2.data.confirmationId }
    });
    assert.equal(placed.status, 201);
    const cancelled = await request<OrderRecord>('POST', `/api/orders/${placed.data.id}/cancel`, {
      token: a.token
    });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.data.status, 'CANCELLED');

    await new Promise((r) => setTimeout(r, 200));
    const tracked = await request<OrderRecord>('GET', `/api/orders/${placed.data.id}`, {
      token: a.token
    });
    assert.equal(tracked.status, 200);
    assert.equal(tracked.data.status, 'CANCELLED');
  });
});
