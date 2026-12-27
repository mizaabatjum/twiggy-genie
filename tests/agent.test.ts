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
  resolveLlmConfig,
  runGenieAgent
} from '../src/agent/loop.js';

function isGeminiHost(urlStr: string): boolean {
  try {
    return new URL(urlStr).hostname === 'generativelanguage.googleapis.com';
  } catch {
    return false;
  }
}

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

  it('sets Cloud Run HTTP timeouts, gates CORS via CORS_ALLOWED_ORIGIN, and rate-limits account mutation routes', async () => {
    assert.equal(server.keepAliveTimeout, 65_000);
    assert.equal(server.headersTimeout, 66_000);

    const savedCors = process.env.CORS_ALLOWED_ORIGIN;
    delete process.env.CORS_ALLOWED_ORIGIN;
    try {
      const apiRes = await fetch(`${baseUrl}/api/health`);
      assert.equal(apiRes.headers.get('access-control-allow-origin'), null);

      const mcpOpt = await fetch(`${baseUrl}/mcp`, { method: 'OPTIONS' });
      assert.equal(mcpOpt.status, 204);
      assert.equal(mcpOpt.headers.get('access-control-allow-origin'), '*');

      process.env.CORS_ALLOWED_ORIGIN = 'https://twiggy.example.com';
      const apiCors = await fetch(`${baseUrl}/api/health`);
      assert.equal(apiCors.headers.get('access-control-allow-origin'), 'https://twiggy.example.com');
      const mcpCors = await fetch(`${baseUrl}/mcp`, { method: 'OPTIONS' });
      assert.equal(mcpCors.headers.get('access-control-allow-origin'), 'https://twiggy.example.com');
    } finally {
      if (savedCors !== undefined) process.env.CORS_ALLOWED_ORIGIN = savedCors;
      else delete process.env.CORS_ALLOWED_ORIGIN;
    }

    // Dedicated server instance for clean auth rate-limit bucket covering PATCH/POST/DELETE account routes
    const rlServer = await createTwiggyServer(db);
    await new Promise<void>((resolve) => rlServer.listen(0, '127.0.0.1', () => resolve()));
    const rlPort = (rlServer.address() as AddressInfo).port;
    const rlBase = `http://127.0.0.1:${rlPort}`;
    try {
      let hit429 = false;
      for (let i = 0; i < 65; i += 1) {
        const mod = i % 3;
        const [method, pathname] =
          mod === 0
            ? ['PATCH', '/api/auth/email']
            : mod === 1
              ? ['POST', '/api/auth/password']
              : ['DELETE', '/api/auth/account'];
        const r = await fetch(`${rlBase}${pathname}`, { method });
        if (r.status === 429) {
          hit429 = true;
          break;
        }
      }
      assert.equal(hit429, true, 'Expected auth rate limit across email/password/account routes');
    } finally {
      await new Promise<void>((resolve, reject) =>
        rlServer.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });

  it('aborts runGenieAgent immediately when AbortSignal is already aborted', async () => {
    const { token, userId } = await mintEvalToken();
    const userRes = await fetch(`${baseUrl}/api/profile`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    const { user } = (await userRes.json()) as { user: import('../src/types.js').User };
    assert.equal(user.id, userId);

    const ac = new AbortController();
    ac.abort(new Error('client disconnected'));

    process.env.GEMINI_API_KEY = 'test-abort-key';
    try {
      await assert.rejects(
        () =>
          runGenieAgent({
            db,
            user,
            bearerToken: token,
            mcpUrl: `${baseUrl}/mcp`,
            message: 'hi',
            persistHistory: false,
            signal: ac.signal
          }),
        /client disconnected|aborted/i
      );
    } finally {
      delete process.env.GEMINI_API_KEY;
    }
  });

  it('forces tool_choice=none on the final step and sets hitStepLimit when final step returns no reply', async () => {
    const { token } = await mintEvalToken();
    const userRes = await fetch(`${baseUrl}/api/profile`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    const { user } = (await userRes.json()) as { user: import('../src/types.js').User };

    const originalFetch = globalThis.fetch;
    process.env.GEMINI_API_KEY = 'test-step-limit-key';

    const runMockedLoop = async (finalContent: string | null) => {
      const toolChoices: string[] = [];
      let callCount = 0;

      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (!isGeminiHost(urlStr)) {
          return originalFetch(input, init);
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as { tool_choice?: string };
        toolChoices.push(body.tool_choice ?? '');
        callCount += 1;

        if (body.tool_choice === 'none') {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: finalContent
                  }
                }
              ],
              usage: { prompt_tokens: 10, completion_tokens: 5 }
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: `call_${callCount}`,
                      type: 'function',
                      function: {
                        name: 'view_cart',
                        arguments: '{}'
                      }
                    }
                  ]
                }
              }
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5 }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }) as typeof globalThis.fetch;

      const result = await runGenieAgent({
        db,
        user,
        bearerToken: token,
        mcpUrl: `${baseUrl}/mcp`,
        message: 'check my cart',
        persistHistory: false
      });
      return { result, toolChoices };
    };

    try {
      const grounded = await runMockedLoop('Your cart is currently empty. Ready to search?');
      assert.equal(grounded.toolChoices.length, 12);
      assert.equal(grounded.toolChoices[grounded.toolChoices.length - 1], 'none');
      assert.equal(grounded.result.hitStepLimit, false);
      assert.equal(grounded.result.reply, 'Your cart is currently empty. Ready to search?');

      const emptyFinal = await runMockedLoop('');
      assert.equal(emptyFinal.toolChoices.length, 12);
      assert.equal(emptyFinal.toolChoices[emptyFinal.toolChoices.length - 1], 'none');
      assert.equal(emptyFinal.result.hitStepLimit, true);
      assert.match(emptyFinal.result.reply, /reached the maximum tool-call limit/i);
    } finally {
      globalThis.fetch = originalFetch;
      delete process.env.GEMINI_API_KEY;
    }
  });

  it('streams SSE token deltas incrementally and executes consecutive read-only tool calls in parallel', async () => {
    const { token, userId } = await mintEvalToken();
    const user = (await db.queryOne<{
      id: string;
      email: string;
      name: string;
      city: string;
      diet: 'veg' | 'jain' | 'eggetarian' | 'nonveg';
      allergens_json: string;
      budget: number;
      lat: number;
      lng: number;
      created_at: string;
    }>('SELECT * FROM users WHERE id = $1', [userId]))!;

    process.env.GEMINI_API_KEY = 'mock-stream-key';
    const originalFetch = globalThis.fetch;
    let step = 0;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!isGeminiHost(urlStr)) {
        return originalFetch(input, init);
      }
      step += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as { stream?: boolean };
      assert.equal(body.stream, true);

      const sseBody =
        step === 1
          ? [
              'data: {"choices":[{"delta":{"tool_calls":[{"id":"tc_1","function":{"name":"view_cart","arguments":"{}"}},{"id":"tc_2","function":{"name":"search_restaurants","arguments":"{\\"query\\":\\"dosa\\"}"}}]}}]}\n\n',
              'data: {"usage":{"prompt_tokens":15,"completion_tokens":8}}\n\n',
              'data: [DONE]\n\n'
            ].join('')
          : [
              'data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n',
              'data: {"choices":[{"delta":{"content":"from "}}]}\n\n',
              'data: {"choices":[{"delta":{"content":"stream!"}}]}\n\n',
              'data: {"usage":{"prompt_tokens":20,"completion_tokens":6}}\n\n',
              'data: [DONE]\n\n'
            ].join('');

      return new Response(sseBody, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' }
      });
    }) as typeof globalThis.fetch;

    const deltas: string[] = [];
    try {
      const result = await runGenieAgent({
        db,
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          city: user.city,
          diet: user.diet,
          allergens: JSON.parse(user.allergens_json) as string[],
          budget: user.budget,
          lat: user.lat,
          lng: user.lng,
          createdAt: user.created_at
        },
        bearerToken: token,
        mcpUrl: `${baseUrl}/mcp`,
        message: 'find dosa',
        persistHistory: false,
        callbacks: { onDelta: (d) => deltas.push(d) }
      });
      assert.deepEqual(deltas, ['Hello ', 'from ', 'stream!']);
      assert.equal(result.reply, 'Hello from stream!');
      assert.equal(result.traces.length, 2);
      assert.equal(result.traces[0].tool, 'view_cart');
      assert.equal(result.traces[1].tool, 'search_restaurants');
      assert.equal(result.promptTokens, 35);
      assert.equal(result.completionTokens, 14);
    } finally {
      globalThis.fetch = originalFetch;
      delete process.env.GEMINI_API_KEY;
    }
  });

  it('throws on mid-stream SSE error chunk instead of returning Done.', async () => {
    const { token, userId } = await mintEvalToken();
    const user = (await db.queryOne<{
      id: string;
      email: string;
      name: string;
      city: string;
      diet: 'veg' | 'jain' | 'eggetarian' | 'nonveg';
      allergens_json: string;
      budget: number;
      lat: number;
      lng: number;
      created_at: string;
    }>('SELECT * FROM users WHERE id = $1', [userId]))!;

    process.env.GEMINI_API_KEY = 'mock-stream-error-key';
    const originalFetch = globalThis.fetch;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!isGeminiHost(urlStr)) {
        return originalFetch(input, init);
      }
      const sseBody = 'data: {"error":{"message":"Quota exceeded mid-stream"}}\n\ndata: [DONE]\n\n';
      return new Response(sseBody, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' }
      });
    }) as typeof globalThis.fetch;

    try {
      await assert.rejects(
        () =>
          runGenieAgent({
            db,
            user: {
              id: user.id,
              email: user.email,
              name: user.name,
              city: user.city,
              diet: user.diet,
              allergens: JSON.parse(user.allergens_json) as string[],
              budget: user.budget,
              lat: user.lat,
              lng: user.lng,
              createdAt: user.created_at
            },
            bearerToken: token,
            mcpUrl: `${baseUrl}/mcp`,
            message: 'order dosa',
            persistHistory: false
          }),
        /Quota exceeded mid-stream/
      );
    } finally {
      globalThis.fetch = originalFetch;
      delete process.env.GEMINI_API_KEY;
    }
  });
});
