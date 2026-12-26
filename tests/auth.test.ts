import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createInMemoryDb, resolvePgPoolMax, type DbClient } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { handleAuthRequest } from '../src/auth/routes.js';
import {
  AuthError,
  changeUserEmail,
  cleanupExpiredAuthAndEvalData,
  hashPassword,
  signupUser,
  verifyPassword
} from '../src/auth/service.js';
import { CITY_CENTERS, type User } from '../src/types.js';

interface JsonResponse<T = Record<string, unknown>> {
  status: number;
  data: T;
}

describe('ISSUE-002 Auth and per-user isolation', () => {
  let db: DbClient;
  let server: http.Server;
  let baseUrl: string;

  async function request<T = Record<string, unknown>>(
    method: string,
    pathname: string,
    options: { body?: unknown; rawBody?: string; token?: string } = {}
  ): Promise<JsonResponse<T>> {
    const headers: Record<string, string> = {};
    let body: string | undefined;

    if (options.rawBody !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = options.rawBody;
    } else if (options.body !== undefined) {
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

  before(async () => {
    db = await createInMemoryDb();
    await seedDatabase(db);

    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      handleAuthRequest(db, req, res, url.pathname)
        .then((handled) => {
          if (!handled) {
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
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
    await db.close();
  });

  it('POST /api/eval/token creates an isolated eval user with exact diet, allergens, city, and budget', async () => {
    const res = await request<{ token: string; user: User }>('POST', '/api/eval/token', {
      body: {
        diet: 'jain',
        allergens: ['Peanut', 'egg', 'peanut', '  dairy '],
        city: 'Mumbai',
        budget: 450
      }
    });

    assert.equal(res.status, 200);
    assert.equal(typeof res.data.token, 'string');
    assert.ok(res.data.token.length >= 32);
    assert.equal(res.data.user.isEval, true);
    assert.equal(res.data.user.diet, 'jain');
    assert.deepEqual(res.data.user.allergens, ['peanut', 'egg', 'dairy']);
    assert.equal(res.data.user.city, 'Mumbai');
    assert.equal(res.data.user.lat, CITY_CENTERS.Mumbai.lat);
    assert.equal(res.data.user.lng, CITY_CENTERS.Mumbai.lng);
    assert.equal(res.data.user.budget, 450);
    assert.equal('password_hash' in (res.data.user as unknown as Record<string, unknown>), false);
  });

  it('POST /api/eval/token rejects invalid diet and non-positive budget', async () => {
    const badDiet = await request<{ error: string; code: string }>('POST', '/api/eval/token', {
      body: { diet: 'keto', allergens: [], city: 'Pune', budget: 500 }
    });
    assert.equal(badDiet.status, 400);
    assert.equal(badDiet.data.code, 'INVALID_DIET');

    const badBudget = await request<{ error: string; code: string }>('POST', '/api/eval/token', {
      body: { diet: 'veg', allergens: [], city: 'Pune', budget: -100 }
    });
    assert.equal(badBudget.status, 400);
    assert.equal(badBudget.data.code, 'INVALID_BUDGET');
  });

  it('two eval tokens are completely isolated users', async () => {
    const a = await request<{ token: string; user: User }>('POST', '/api/eval/token', {
      body: { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 }
    });
    const b = await request<{ token: string; user: User }>('POST', '/api/eval/token', {
      body: { diet: 'nonveg', allergens: [], city: 'Delhi', budget: 1200 }
    });

    assert.notEqual(a.data.token, b.data.token);
    assert.notEqual(a.data.user.id, b.data.user.id);

    const patchA = await request<{ user: User }>('PATCH', '/api/profile', {
      token: a.data.token,
      body: { diet: 'eggetarian', city: 'Pune', allergens: ['soy'], budget: 800 }
    });
    assert.equal(patchA.status, 200);
    assert.equal(patchA.data.user.diet, 'eggetarian');
    assert.equal(patchA.data.user.city, 'Pune');
    assert.equal(patchA.data.user.lat, CITY_CENTERS.Pune.lat);
    assert.equal(patchA.data.user.lng, CITY_CENTERS.Pune.lng);
    assert.deepEqual(patchA.data.user.allergens, ['soy']);
    assert.equal(patchA.data.user.budget, 800);

    // User B must remain completely untouched
    const meB = await request<{ user: User }>('GET', '/api/profile', { token: b.data.token });
    assert.equal(meB.status, 200);
    assert.equal(meB.data.user.diet, 'nonveg');
    assert.equal(meB.data.user.city, 'Delhi');
    assert.deepEqual(meB.data.user.allergens, []);
    assert.equal(meB.data.user.budget, 1200);
  });

  it('signup creates a user, blocks duplicate emails, and never leaks password hashes', async () => {
    const created = await request<{ token: string; user: User }>('POST', '/api/auth/signup', {
      body: {
        email: 'Alice@Example.com',
        password: 'password123',
        name: 'Alice',
        city: 'Hyderabad',
        diet: 'eggetarian',
        allergens: ['gluten'],
        budget: 650
      }
    });

    assert.equal(created.status, 201);
    assert.equal(created.data.user.email, 'alice@example.com');
    assert.equal(created.data.user.isEval, false);
    assert.equal(created.data.user.city, 'Hyderabad');
    assert.equal(created.data.user.diet, 'eggetarian');
    assert.deepEqual(created.data.user.allergens, ['gluten']);
    assert.equal('password_hash' in (created.data.user as unknown as Record<string, unknown>), false);

    const dup = await request<{ code: string }>('POST', '/api/auth/signup', {
      body: { email: 'alice@example.com', password: 'password456' }
    });
    assert.equal(dup.status, 409);
    assert.equal(dup.data.code, 'EMAIL_EXISTS');
  });

  it('login works for seeded demo user and rejects bad credentials', async () => {
    const ok = await request<{ token: string; user: User }>('POST', '/api/auth/login', {
      body: { email: 'demo@twiggy.local', password: 'twiggy123' }
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.data.user.id, 'user_demo');
    assert.equal(ok.data.user.diet, 'veg');

    const wrongPwd = await request<{ code: string }>('POST', '/api/auth/login', {
      body: { email: 'demo@twiggy.local', password: 'wrong' }
    });
    assert.equal(wrongPwd.status, 401);
    assert.equal(wrongPwd.data.code, 'INVALID_CREDENTIALS');

    const unknown = await request<{ code: string }>('POST', '/api/auth/login', {
      body: { email: 'nobody@twiggy.local', password: 'password123' }
    });
    assert.equal(unknown.status, 401);
    assert.equal(unknown.data.code, 'INVALID_CREDENTIALS');
  });

  it('logout revokes only the presented token while other sessions remain active', async () => {
    const session1 = await request<{ token: string }>('POST', '/api/auth/login', {
      body: { email: 'demo@twiggy.local', password: 'twiggy123' }
    });
    const session2 = await request<{ token: string }>('POST', '/api/auth/login', {
      body: { email: 'demo@twiggy.local', password: 'twiggy123' }
    });

    const out = await request<{ ok: boolean }>('POST', '/api/auth/logout', {
      token: session1.data.token
    });
    assert.equal(out.status, 200);
    assert.equal(out.data.ok, true);

    const me1 = await request('GET', '/api/auth/me', { token: session1.data.token });
    assert.equal(me1.status, 401);

    const me2 = await request<{ user: User }>('GET', '/api/auth/me', { token: session2.data.token });
    assert.equal(me2.status, 200);
    assert.equal(me2.data.user.id, 'user_demo');
  });

  it('profile edit ignores immutable fields and enforces Bearer auth', async () => {
    const noAuth = await request('GET', '/api/profile');
    assert.equal(noAuth.status, 401);

    const evalUser = await request<{ token: string; user: User }>('POST', '/api/eval/token', {
      body: { diet: 'veg', allergens: [], city: 'Chennai', budget: 500 }
    });
    const patched = await request<{ user: User }>('PUT', '/api/profile', {
      token: evalUser.data.token,
      body: {
        id: 'user_demo',
        email: 'hacked@twiggy.local',
        isEval: false,
        name: 'Updated Name',
        address: 'T. Nagar, Chennai'
      }
    });

    assert.equal(patched.status, 200);
    assert.equal(patched.data.user.id, evalUser.data.user.id);
    assert.equal(patched.data.user.email, evalUser.data.user.email);
    assert.equal(patched.data.user.isEval, true);
    assert.equal(patched.data.user.name, 'Updated Name');
    assert.equal(patched.data.user.address, 'T. Nagar, Chennai');
  });

  it('rejects malformed JSON bodies cleanly with 400', async () => {
    const res = await request<{ code: string }>('POST', '/api/eval/token', {
      rawBody: '{bad json'
    });
    assert.equal(res.status, 400);
    assert.equal(res.data.code, 'INVALID_JSON');
  });

  it('isolates cart_items, orders, and chat_history per authenticated user', async () => {
    const a = await request<{ token: string; user: User }>('POST', '/api/eval/token', {
      body: { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 }
    });
    const b = await request<{ token: string; user: User }>('POST', '/api/eval/token', {
      body: { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 }
    });
    const now = new Date().toISOString();

    await db.execute(
      'INSERT INTO cart_items (user_id, dish_id, quantity, updated_at) VALUES ($1, $2, $3, $4)',
      [a.data.user.id, 'D0001', 2, now]
    );
    await db.execute(
      `INSERT INTO orders (id, user_id, restaurant_id, restaurant_name, items_json, subtotal, delivery_fee, total, status, eta_minutes, delivery_address, created_at, updated_at)
       VALUES ($1, $2, 'R001', 'Test Resto', '[]', 200, 40, 240, 'PLACED', 30, 'Addr A', $3, $4)`,
      ['ORD_ISO_A', a.data.user.id, now, now]
    );
    await db.execute(
      `INSERT INTO chat_history (id, user_id, role, content, traces_json, created_at)
       VALUES ($1, $2, 'user', 'private message', '[]', $3)`,
      ['CHAT_ISO_A', a.data.user.id, now]
    );

    const cartB = await db.query('SELECT * FROM cart_items WHERE user_id = $1', [b.data.user.id]);
    const ordersB = await db.query('SELECT * FROM orders WHERE user_id = $1', [b.data.user.id]);
    const chatB = await db.query('SELECT * FROM chat_history WHERE user_id = $1', [b.data.user.id]);

    assert.equal(cartB.length, 0);
    assert.equal(ordersB.length, 0);
    assert.equal(chatB.length, 0);

    const cartA = await db.query('SELECT * FROM cart_items WHERE user_id = $1', [a.data.user.id]);
    assert.equal(cartA.length, 1);
  });

  it('supports password-verified email change, password change (revoking other sessions), and account deletion', async () => {
    const signup = await request<{ token: string; user: User }>('POST', '/api/auth/signup', {
      body: {
        email: 'acct-mgr@twiggy.local',
        password: 'password123',
        name: 'Acct Tester',
        city: 'Pune',
        diet: 'veg',
        allergens: [],
        budget: 600
      }
    });
    assert.equal(signup.status, 201);
    const token1 = signup.data.token;

    const login2 = await request<{ token: string; user: User }>('POST', '/api/auth/login', {
      body: { email: 'acct-mgr@twiggy.local', password: 'password123' }
    });
    assert.equal(login2.status, 200);
    const token2 = login2.data.token;

    // Wrong password rejected for email change
    const badEmail = await request<{ code: string }>('PATCH', '/api/auth/email', {
      token: token1,
      body: { currentPassword: 'wrong', newEmail: 'acct-new@twiggy.local' }
    });
    assert.equal(badEmail.status, 401);

    // Valid email change succeeds
    const goodEmail = await request<{ user: User }>('PATCH', '/api/auth/email', {
      token: token1,
      body: { currentPassword: 'password123', newEmail: 'acct-new@twiggy.local' }
    });
    assert.equal(goodEmail.status, 200);
    assert.equal(goodEmail.data.user.email, 'acct-new@twiggy.local');

    // Duplicate email rejected with 409
    const dupEmail = await request<{ code: string }>('PATCH', '/api/auth/email', {
      token: token1,
      body: { currentPassword: 'password123', newEmail: 'demo@twiggy.local' }
    });
    assert.equal(dupEmail.status, 409);
    assert.equal(dupEmail.data.code, 'EMAIL_TAKEN');

    // Too-short password rejected
    const shortPw = await request<{ code: string }>('POST', '/api/auth/password', {
      token: token1,
      body: { currentPassword: 'password123', newPassword: '123' }
    });
    assert.equal(shortPw.status, 400);

    // Valid password change keeps current token and revokes other token
    const goodPw = await request<{ ok: boolean }>('POST', '/api/auth/password', {
      token: token1,
      body: { currentPassword: 'password123', newPassword: 'newpassword456' }
    });
    assert.equal(goodPw.status, 200);
    assert.equal(goodPw.data.ok, true);

    const oldTokenCheck = await request('GET', '/api/profile', { token: token2 });
    assert.equal(oldTokenCheck.status, 401);

    const currentTokenCheck = await request('GET', '/api/profile', { token: token1 });
    assert.equal(currentTokenCheck.status, 200);

    // Delete account rejects wrong password, then succeeds and revokes token
    const badDel = await request<{ code: string }>('DELETE', '/api/auth/account', {
      token: token1,
      body: { currentPassword: 'password123' }
    });
    assert.equal(badDel.status, 401);

    const goodDel = await request<{ ok: boolean }>('DELETE', '/api/auth/account', {
      token: token1,
      body: { currentPassword: 'newpassword456' }
    });
    assert.equal(goodDel.status, 200);
    assert.equal(goodDel.data.ok, true);

    const afterDel = await request('GET', '/api/profile', { token: token1 });
    assert.equal(afterDel.status, 401);
  });

  it('uses async scrypt hashing, enforces token expiry, prunes stale auth/eval data, clamps PG_POOL_MAX, and maps 23505 races to 409', async () => {
    const hash = await hashPassword('secret-pass-123');
    assert.equal(await verifyPassword('secret-pass-123', hash), true);
    assert.equal(await verifyPassword('wrong-pass', hash), false);
    assert.equal(await verifyPassword('secret-pass-123', 'malformed'), false);

    assert.equal(resolvePgPoolMax(undefined), 10);
    assert.equal(resolvePgPoolMax(''), 10);
    assert.equal(resolvePgPoolMax('abc'), 10);
    assert.equal(resolvePgPoolMax('0'), 1);
    assert.equal(resolvePgPoolMax('-5'), 1);
    assert.equal(resolvePgPoolMax('25'), 25);
    assert.equal(resolvePgPoolMax('999'), 50);

    // Expired token is rejected with 401
    const evalRes = await request<{ token: string; user: User }>('POST', '/api/eval/token', {
      body: { diet: 'veg', city: 'Bengaluru' }
    });
    assert.equal(evalRes.status, 200);
    const expiredIso = new Date(Date.now() - 60_000).toISOString();
    await db.execute('UPDATE auth_tokens SET expires_at = $1 WHERE token = $2', [
      expiredIso,
      evalRes.data.token
    ]);
    const expiredProfile = await request('GET', '/api/profile', { token: evalRes.data.token });
    assert.equal(expiredProfile.status, 401);

    // Stale eval user (>24h) and expired preview are pruned; fresh eval user and non-eval user survive
    const staleEval = await request<{ token: string; user: User }>('POST', '/api/eval/token', {
      body: { diet: 'veg', city: 'Pune' }
    });
    const freshEval = await request<{ token: string; user: User }>('POST', '/api/eval/token', {
      body: { diet: 'veg', city: 'Delhi' }
    });
    const oldEvalIso = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    await db.execute('UPDATE users SET created_at = $1 WHERE id = $2', [
      oldEvalIso,
      staleEval.data.user.id
    ]);
    await db.execute(
      `INSERT INTO order_previews (confirmation_id, user_id, cart_hash, total, requires_high_budget_confirm, expires_at, used_at, created_at)
       VALUES ('cfm_expired_cleanup', $1, 'hash1234', 250, 0, $2, NULL, $2)`,
      [freshEval.data.user.id, expiredIso]
    );

    const ran = await cleanupExpiredAuthAndEvalData(db, { force: true });
    assert.equal(ran, true);

    const staleTokenRow = await db.queryOne('SELECT token FROM auth_tokens WHERE token = $1', [
      evalRes.data.token
    ]);
    assert.equal(staleTokenRow, null);
    const staleUserRow = await db.queryOne('SELECT id FROM users WHERE id = $1', [
      staleEval.data.user.id
    ]);
    assert.equal(staleUserRow, null);
    const expiredPreviewRow = await db.queryOne(
      "SELECT confirmation_id FROM order_previews WHERE confirmation_id = 'cfm_expired_cleanup'"
    );
    assert.equal(expiredPreviewRow, null);
    const freshUserRow = await db.queryOne('SELECT id FROM users WHERE id = $1', [
      freshEval.data.user.id
    ]);
    assert.ok(freshUserRow);
    const demoUserRow = await db.queryOne("SELECT id FROM users WHERE id = 'user_demo'");
    assert.ok(demoUserRow);

    // Concurrent 23505 unique violation race maps to AuthError(409, 'EMAIL_EXISTS')
    const raceDb: DbClient = {
      ...db,
      async queryOne<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
        if (sql.includes('SELECT id FROM users WHERE LOWER(email)')) {
          return null;
        }
        return db.queryOne<T>(sql, params);
      },
      async execute(sql: string, params?: readonly unknown[]) {
        if (sql.startsWith('INSERT INTO users') || sql.startsWith('UPDATE users SET email')) {
          const err = Object.assign(new Error('duplicate key value violates unique constraint'), {
            code: '23505'
          });
          throw err;
        }
        return db.execute(sql, params);
      }
    };

    await assert.rejects(
      () => signupUser(raceDb, { email: 'race@example.com', password: 'password123' }),
      (err: unknown) => err instanceof AuthError && err.status === 409 && err.code === 'EMAIL_EXISTS'
    );
    await assert.rejects(
      () =>
        changeUserEmail(raceDb, 'user_demo', {
          currentPassword: 'twiggy123',
          newEmail: 'race2@example.com'
        }),
      (err: unknown) => err instanceof AuthError && err.status === 409 && err.code === 'EMAIL_EXISTS'
    );
  });
});
