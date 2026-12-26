import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createInMemoryDb, type DbClient } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { createTwiggyServer } from '../src/server.js';
import {
  buildContextCuePrompt,
  getMealWindow,
  getWeatherCue
} from '../src/services/context.js';
import type { GroupOrderView } from '../src/services/group-orders.js';

describe('ISSUE-008 Bonus features (context, weather fallback, group orders)', () => {
  let db: DbClient;
  let server: http.Server;
  let baseUrl: string;
  let savedWeatherFlag: string | undefined;

  async function createEval(
    diet: 'veg' | 'jain' | 'eggetarian' | 'nonveg' = 'nonveg',
    allergens: string[] = [],
    name = 'User'
  ): Promise<{ token: string; userId: string }> {
    const res = await fetch(`${baseUrl}/api/eval/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ diet, allergens, city: 'Bengaluru', budget: 500, name })
    });
    const data = (await res.json()) as { token: string; user: { id: string } };
    return { token: data.token, userId: data.user.id };
  }

  before(async () => {
    savedWeatherFlag = process.env.ENABLE_WEATHER_FETCH;
    process.env.ENABLE_WEATHER_FETCH = 'false';

    db = await createInMemoryDb();
    await seedDatabase(db);
    server = await createTwiggyServer(db);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    if (savedWeatherFlag !== undefined) {
      process.env.ENABLE_WEATHER_FETCH = savedWeatherFlag;
    } else {
      delete process.env.ENABLE_WEATHER_FETCH;
    }
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
    await db.close();
  });

  it('computes all 5 meal windows deterministically in Asia/Kolkata (IST) regardless of host TZ', async () => {
    // 02:30 UTC = 08:00 IST (breakfast)
    assert.equal(getMealWindow(new Date('2026-12-22T02:30:00Z')).window, 'breakfast');
    // 07:30 UTC = 13:00 IST (lunch)
    assert.equal(getMealWindow(new Date('2026-12-22T07:30:00Z')).window, 'lunch');
    // 11:30 UTC = 17:00 IST (snacks)
    assert.equal(getMealWindow(new Date('2026-12-22T11:30:00Z')).window, 'snacks');
    // 15:00 UTC = 20:30 IST (dinner)
    assert.equal(getMealWindow(new Date('2026-12-22T15:00:00Z')).window, 'dinner');
    // 18:30 UTC = 00:00 IST (late-night; verifies hour 24 % 24 -> 0)
    const midnightIst = getMealWindow(new Date('2026-12-22T18:30:00Z'));
    assert.equal(midnightIst.window, 'late-night');
    assert.equal(midnightIst.hour, 0);
    // 20:00 UTC = 01:30 IST (late-night)
    assert.equal(getMealWindow(new Date('2026-12-22T20:00:00Z')).window, 'late-night');

    const weather = await getWeatherCue('Bengaluru', 12.97, 77.59, { fetchWeather: false });
    assert.equal(weather, null);

    const cue = buildContextCuePrompt({
      mealWindow: getMealWindow(new Date('2026-12-22T15:00:00Z')),
      weather: {
        city: 'Bengaluru',
        temperatureC: 22,
        condition: 'rainy',
        suggestion: 'Hot soups fit rainy weather.'
      }
    });
    assert.match(cue, /Dinner/i);
    assert.match(cue, /22°C, rainy/i);
  });

  it('serves GET /api/suggestions/context with Bearer auth', async () => {
    const noAuth = await fetch(`${baseUrl}/api/suggestions/context`);
    assert.equal(noAuth.status, 401);

    const host = await createEval('veg', [], 'Host');
    const res = await fetch(`${baseUrl}/api/suggestions/context`, {
      headers: { Authorization: `Bearer ${host.token}` }
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { mealWindow: { window: string }; weather: unknown };
    assert.ok(['breakfast', 'lunch', 'snacks', 'dinner', 'late-night'].includes(body.mealWindow.window));
    assert.equal(body.weather, null);
  });

  it('supports shared-link group orders with per-participant guardrails and host-only close', async () => {
    const host = await createEval('nonveg', [], 'Asha');
    const jainFriend = await createEval('jain', ['peanut'], 'Ravi');
    const outsider = await createEval('veg', [], 'Outsider');

    // Closed restaurant cannot start a group order
    const closedRest = (await db.queryOne<{ id: string }>(
      'SELECT id FROM restaurants WHERE is_open = 0 LIMIT 1'
    ))!;
    const closedRes = await fetch(`${baseUrl}/api/group-orders`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${host.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ restaurantId: closedRest.id })
    });
    assert.equal(closedRes.status, 409);

    // Find an open restaurant with at least 1 non-Jain dish and 1 Jain dish (no peanut)
    const openRest = (await db.queryOne<{ id: string }>(
      `SELECT r.id FROM restaurants r
       WHERE r.is_open = 1
         AND EXISTS (SELECT 1 FROM dishes d WHERE d.restaurant_id = r.id AND d.veg_type = 'veg' AND d.jain_friendly = 1 AND d.allergens_json NOT LIKE '%peanut%')
         AND EXISTS (SELECT 1 FROM dishes d WHERE d.restaurant_id = r.id AND d.jain_friendly = 0)
       LIMIT 1`
    ))!;

    const createRes = await fetch(`${baseUrl}/api/group-orders`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${host.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ restaurantId: openRest.id })
    });
    assert.equal(createRes.status, 201);
    const group = (await createRes.json()) as GroupOrderView;
    assert.match(group.inviteCode, /^grp_/);
    assert.equal(group.status, 'OPEN');

    const safeJainDish = (await db.queryOne<{ id: string }>(
      `SELECT id FROM dishes
       WHERE restaurant_id = $1 AND veg_type = 'veg' AND jain_friendly = 1 AND allergens_json NOT LIKE '%peanut%'
       LIMIT 1`,
      [openRest.id]
    ))!;
    const nonJainDish = (await db.queryOne<{ id: string }>(
      'SELECT id FROM dishes WHERE restaurant_id = $1 AND jain_friendly = 0 LIMIT 1',
      [openRest.id]
    ))!;

    // Host can add non-Jain dish
    const hostAdd = await fetch(`${baseUrl}/api/group-orders/${group.inviteCode}/items`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${host.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ dishId: nonJainDish.id, quantity: 1 })
    });
    assert.equal(hostAdd.status, 200);

    // Jain friend is blocked from adding non-Jain dish (422 DIET_VIOLATION)
    const badFriendAdd = await fetch(`${baseUrl}/api/group-orders/${group.inviteCode}/items`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${jainFriend.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ dishId: nonJainDish.id, quantity: 1 })
    });
    assert.equal(badFriendAdd.status, 422);

    // Jain friend can add a Jain-safe, peanut-free dish
    const okFriendAdd = await fetch(`${baseUrl}/api/group-orders/${group.inviteCode}/items`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${jainFriend.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ dishId: safeJainDish.id, quantity: 2 })
    });
    assert.equal(okFriendAdd.status, 200);
    const updated = (await okFriendAdd.json()) as GroupOrderView;
    assert.equal(updated.items.length, 2);
    assert.equal(updated.itemCount, 3);

    // Dish from a different restaurant is blocked (409)
    const otherDish = (await db.queryOne<{ id: string }>(
      'SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.is_open = 1 AND d.restaurant_id != $1 LIMIT 1',
      [openRest.id]
    ))!;
    const crossRest = await fetch(`${baseUrl}/api/group-orders/${group.inviteCode}/items`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${host.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ dishId: otherDish.id, quantity: 1 })
    });
    assert.equal(crossRest.status, 409);

    // Outsider cannot see host's group order in list
    const outsiderList = (await (
      await fetch(`${baseUrl}/api/group-orders`, {
        headers: { Authorization: `Bearer ${outsider.token}` }
      })
    ).json()) as { groupOrders: GroupOrderView[] };
    assert.equal(outsiderList.groupOrders.length, 0);

    // Non-host cannot close group order (403)
    const badClose = await fetch(`${baseUrl}/api/group-orders/${group.inviteCode}/close`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${jainFriend.token}` }
    });
    assert.equal(badClose.status, 403);

    // Cannot merge while group order is still OPEN (409)
    const mergeOpen = await fetch(`${baseUrl}/api/group-orders/${group.inviteCode}/merge-to-cart`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${host.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({})
    });
    assert.equal(mergeOpen.status, 409);

    // Host closes group order; further additions are rejected (409)
    const hostClose = await fetch(`${baseUrl}/api/group-orders/${group.inviteCode}/close`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${host.token}` }
    });
    assert.equal(hostClose.status, 200);
    assert.equal(((await hostClose.json()) as GroupOrderView).status, 'CLOSED');

    const lateAdd = await fetch(`${baseUrl}/api/group-orders/${group.inviteCode}/items`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${host.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ dishId: safeJainDish.id, quantity: 1 })
    });
    assert.equal(lateAdd.status, 409);

    // Non-host cannot merge closed group order (403)
    const badMerge = await fetch(`${baseUrl}/api/group-orders/${group.inviteCode}/merge-to-cart`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${jainFriend.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({})
    });
    assert.equal(badMerge.status, 403);

    // Host merges closed group order into host cart (3 items total across 2 dishes)
    const mergedRes = await fetch(`${baseUrl}/api/group-orders/${group.inviteCode}/merge-to-cart`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${host.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ replaceCart: true })
    });
    assert.equal(mergedRes.status, 200);
    const mergedBody = (await mergedRes.json()) as {
      groupOrder: GroupOrderView;
      cart: { restaurantId: string | null; itemCount: number; items: Array<{ dishId: string; quantity: number }> };
    };
    assert.equal(mergedBody.cart.restaurantId, openRest.id);
    assert.equal(mergedBody.cart.itemCount, 3);
    assert.equal(mergedBody.cart.items.length, 2);

    // Overflow: host already has 2 of safeJainDish, add 48 more -> 50, then merging 2 more fails (400)
    const fillCart = await fetch(`${baseUrl}/api/cart/items`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${host.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ dishId: safeJainDish.id, quantity: 48 })
    });
    assert.equal(fillCart.status, 200);

    const overflowMerge = await fetch(`${baseUrl}/api/group-orders/${group.inviteCode}/merge-to-cart`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${host.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ replaceCart: false })
    });
    assert.equal(overflowMerge.status, 400);
    const overflowErr = (await overflowMerge.json()) as { code: string };
    assert.equal(overflowErr.code, 'INVALID_QUANTITY');

    // Mixed-diet host protection: Jain host cannot merge a non-Jain dish into their cart (422)
    const mixedCreate = await fetch(`${baseUrl}/api/group-orders`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${jainFriend.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ restaurantId: openRest.id })
    });
    assert.equal(mixedCreate.status, 201);
    const mixedGroup = (await mixedCreate.json()) as GroupOrderView;

    const addNonJain = await fetch(`${baseUrl}/api/group-orders/${mixedGroup.inviteCode}/items`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${host.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ dishId: nonJainDish.id, quantity: 1 })
    });
    assert.equal(addNonJain.status, 200);

    const closeMixed = await fetch(`${baseUrl}/api/group-orders/${mixedGroup.inviteCode}/close`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${jainFriend.token}` }
    });
    assert.equal(closeMixed.status, 200);

    const mixedMerge = await fetch(`${baseUrl}/api/group-orders/${mixedGroup.inviteCode}/merge-to-cart`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${jainFriend.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({})
    });
    assert.equal(mixedMerge.status, 422);

    const friendCart = (await (
      await fetch(`${baseUrl}/api/cart`, {
        headers: { Authorization: `Bearer ${jainFriend.token}` }
      })
    ).json()) as { items: unknown[] };
    assert.equal(friendCart.items.length, 0);
  });
});
