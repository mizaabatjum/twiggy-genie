import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { initSchema } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { createTwiggyServer } from '../src/server.js';
import {
  buildContextCuePrompt,
  getMealWindow,
  getWeatherCue
} from '../src/services/context.js';
import type { GroupOrderView } from '../src/services/group-orders.js';

describe('ISSUE-008 Bonus features (context, weather fallback, group orders)', () => {
  let db: DatabaseSync;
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

    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    initSchema(db);
    seedDatabase(db);
    server = createTwiggyServer(db);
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
    db.close();
  });

  it('computes all 5 meal windows deterministically and degrades weather gracefully', async () => {
    assert.equal(getMealWindow(new Date('2026-12-22T08:00:00')).window, 'breakfast');
    assert.equal(getMealWindow(new Date('2026-12-22T13:00:00')).window, 'lunch');
    assert.equal(getMealWindow(new Date('2026-12-22T17:00:00')).window, 'snacks');
    assert.equal(getMealWindow(new Date('2026-12-22T20:30:00')).window, 'dinner');
    assert.equal(getMealWindow(new Date('2026-12-22T01:30:00')).window, 'late-night');

    const weather = await getWeatherCue('Bengaluru', 12.97, 77.59, { fetchWeather: false });
    assert.equal(weather, null);

    const cue = buildContextCuePrompt({
      mealWindow: getMealWindow(new Date('2026-12-22T20:30:00')),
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
    const closedRest = db
      .prepare('SELECT id FROM restaurants WHERE is_open = 0 LIMIT 1')
      .get() as { id: string };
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
    const openRest = db
      .prepare(
        `SELECT r.id FROM restaurants r
         WHERE r.is_open = 1
           AND EXISTS (SELECT 1 FROM dishes d WHERE d.restaurant_id = r.id AND d.veg_type = 'veg' AND d.jain_friendly = 1 AND d.allergens_json NOT LIKE '%peanut%')
           AND EXISTS (SELECT 1 FROM dishes d WHERE d.restaurant_id = r.id AND d.jain_friendly = 0)
         LIMIT 1`
      )
      .get() as { id: string };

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

    const safeJainDish = db
      .prepare(
        `SELECT id FROM dishes
         WHERE restaurant_id = ? AND veg_type = 'veg' AND jain_friendly = 1 AND allergens_json NOT LIKE '%peanut%'
         LIMIT 1`
      )
      .get(openRest.id) as { id: string };
    const nonJainDish = db
      .prepare('SELECT id FROM dishes WHERE restaurant_id = ? AND jain_friendly = 0 LIMIT 1')
      .get(openRest.id) as { id: string };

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
    const otherDish = db
      .prepare(
        'SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.is_open = 1 AND d.restaurant_id != ? LIMIT 1'
      )
      .get(openRest.id) as { id: string };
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
  });
});
