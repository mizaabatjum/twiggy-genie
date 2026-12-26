import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createDatabase, createInMemoryDb, type DbClient } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { createTwiggyServer, maskSensitiveTokens, resolveClientIp } from '../src/server.js';
import {
  GEMINI_DEFAULT_MODEL,
  estimateLlmCostUsd,
  resolveLlmConfig
} from '../src/agent/loop.js';

describe('ISSUE-006 Genie agent routes and chat isolation', () => {
  let db: DbClient;
  let server: http.Server;
  let baseUrl: string;
  let savedGeminiKey: string | undefined;

  async function mintEvalToken(): Promise<{ token: string; userId: string }> {
    const res = await fetch(`${baseUrl}/api/eval/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 })
    });
    const data = (await res.json()) as { token: string; user: { id: string } };
    return { token: data.token, userId: data.user.id };
  }

  before(async () => {
    savedGeminiKey = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;

    db = await createInMemoryDb();
    await seedDatabase(db);
    server = await createTwiggyServer(db);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    if (savedGeminiKey !== undefined) process.env.GEMINI_API_KEY = savedGeminiKey;
    else delete process.env.GEMINI_API_KEY;
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
    await db.close();
  });

  it('uses allowed Gemini default model and configures provider cleanly', () => {
    assert.equal(GEMINI_DEFAULT_MODEL, 'gemini-3.8-flash');
    assert.doesNotMatch(GEMINI_DEFAULT_MODEL, /gemini-2\.5-flash|gemini-4-helium/i);
    assert.equal(estimateLlmCostUsd(0, 0), 0);
    assert.ok(estimateLlmCostUsd(1000, 500) > 0);

    process.env.GEMINI_API_KEY = 'test-gemini-placeholder';
    const resolvedGemini = resolveLlmConfig();
    assert.equal(resolvedGemini?.provider, 'gemini');
    assert.equal(resolvedGemini?.model, 'gemini-3.8-flash');
    assert.equal(resolvedGemini?.apiKey, 'test-gemini-placeholder');

    delete process.env.GEMINI_API_KEY;
    assert.equal(resolveLlmConfig(), null);
  });

  it('enforces Bearer auth and per-user isolation on chat history', async () => {
    const noAuth = await fetch(`${baseUrl}/api/chat/history`);
    assert.equal(noAuth.status, 401);

    const a = await mintEvalToken();
    const b = await mintEvalToken();
    const now = new Date().toISOString();
    await db.execute(
      'INSERT INTO chat_history (id, user_id, role, content, traces_json, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      ['msg_a1', a.userId, 'user', 'private veg request', '[]', now]
    );

    const histA = (await (
      await fetch(`${baseUrl}/api/chat/history`, {
        headers: { Authorization: `Bearer ${a.token}` }
      })
    ).json()) as { messages: Array<{ content: string }> };
    assert.equal(histA.messages.length, 1);
    assert.equal(histA.messages[0].content, 'private veg request');

    const histB = (await (
      await fetch(`${baseUrl}/api/chat/history`, {
        headers: { Authorization: `Bearer ${b.token}` }
      })
    ).json()) as { messages: Array<{ content: string }> };
    assert.equal(histB.messages.length, 0);

    // Deleting B's history leaves A's history intact
    await fetch(`${baseUrl}/api/chat/history`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${b.token}` }
    });
    const histAAfter = (await (
      await fetch(`${baseUrl}/api/chat/history`, {
        headers: { Authorization: `Bearer ${a.token}` }
      })
    ).json()) as { messages: Array<{ content: string }> };
    assert.equal(histAAfter.messages.length, 1);
  });

  it('validates /api/chat input and returns 503 when GEMINI_API_KEY is missing', async () => {
    const a = await mintEvalToken();

    const emptyMsg = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${a.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ message: '   ' })
    });
    assert.equal(emptyMsg.status, 400);

    const missingKey = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${a.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ message: 'Order something spicy' })
    });
    assert.equal(missingKey.status, 503);
    const body = (await missingKey.json()) as { code: string };
    assert.equal(body.code, 'LLM_NOT_CONFIGURED');
  });

  it('sets Content-Security-Policy header and enforces /api/chat rate limiting', async () => {
    const health = await fetch(`${baseUrl}/api/health`);
    const csp = health.headers.get('content-security-policy');
    assert.ok(csp && csp.includes("default-src 'self'"), 'Expected CSP header');
    assert.equal(health.headers.get('x-frame-options'), 'DENY');
    assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(health.headers.get('referrer-policy'), 'no-referrer');

    const a = await mintEvalToken();
    let hitRateLimit = false;
    for (let i = 0; i < 35; i += 1) {
      const res = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${a.token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ message: 'hi' })
      });
      if (res.status === 429) {
        hitRateLimit = true;
        assert.ok(res.headers.get('retry-after'), 'Expected Retry-After header');
        const errBody = (await res.json()) as { code: string };
        assert.equal(errBody.code, 'RATE_LIMITED');
        break;
      }
    }
    assert.equal(hitRateLimit, true, 'Expected /api/chat rate limit after 30 requests');
  });

  it('uses rightmost X-Forwarded-For IP only when TRUST_PROXY is enabled', () => {
    const spoofedReq = {
      headers: { 'x-forwarded-for': '203.0.113.99, 198.51.100.42' },
      socket: { remoteAddress: '10.0.0.5' }
    } as unknown as http.IncomingMessage;

    assert.equal(resolveClientIp(spoofedReq, false), '10.0.0.5');
    assert.equal(resolveClientIp(spoofedReq, true), '198.51.100.42');

    const noHeaderReq = {
      headers: {},
      socket: { remoteAddress: '10.0.0.7' }
    } as unknown as http.IncomingMessage;
    assert.equal(resolveClientIp(noHeaderReq, true), '10.0.0.7');
  });

  it('initializes PGlite via dynamic import and respects onlyIfEmpty seeding', async () => {
    const tempDb = await createDatabase();
    try {
      const first = await seedDatabase(tempDb, undefined, { onlyIfEmpty: true });
      assert.equal(first.restaurants, 120);
      assert.equal(first.dishes, 3000);

      // Mutate one restaurant name and confirm onlyIfEmpty skips overwriting it
      await tempDb.execute("UPDATE restaurants SET name = 'KEEP_CUSTOM' WHERE id = 'R001'");
      await seedDatabase(tempDb, undefined, { onlyIfEmpty: true });
      const row = await tempDb.queryOne<{ name: string }>(
        "SELECT name FROM restaurants WHERE id = 'R001'"
      );
      assert.equal(row?.name, 'KEEP_CUSTOM');
    } finally {
      await tempDb.close();
    }
  });

  it('masks sensitive tokens and database credentials in log output', () => {
    const raw =
      'Auth Bearer secret.tok-123 failed on postgresql://admin:SuperSecretPass@ep-cool.neon.tech/neondb';
    const masked = maskSensitiveTokens(raw);
    assert.doesNotMatch(masked, /secret\.tok-123/);
    assert.doesNotMatch(masked, /SuperSecretPass/);
    assert.match(masked, /\[REDACTED\]/);
  });

  it('serves index.html with Cache-Control no-cache and returns 404 for missing assets', async () => {
    const res = await fetch(`${baseUrl}/`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-cache');

    const missingAsset = await fetch(`${baseUrl}/assets/does-not-exist-123.js`);
    assert.equal(missingAsset.status, 404);
  });

  it('returns 400 INVALID_PATH_PARAM on malformed thread ID encoding', async () => {
    const tokenRes = await fetch(`${baseUrl}/api/eval/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ diet: 'veg', city: 'Bengaluru' })
    });
    const { token } = (await tokenRes.json()) as { token: string };

    const res = await fetch(`${baseUrl}/api/chat/threads/%E0%A4%A`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ title: 'Test' })
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { code: string };
    assert.equal(body.code, 'INVALID_PATH_PARAM');
  });
});
