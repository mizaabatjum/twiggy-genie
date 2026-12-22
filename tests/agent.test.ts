import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { initSchema } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { createTwiggyServer } from '../src/server.js';
import {
  GEMINI_DEFAULT_MODEL,
  OPENROUTER_DEFAULT_MODEL,
  estimateOpenRouterCostUsd,
  resolveFallbackLlmConfig,
  resolveLlmConfig
} from '../src/agent/loop.js';

describe('ISSUE-006 Genie agent routes and chat isolation', () => {
  let db: DatabaseSync;
  let server: http.Server;
  let baseUrl: string;
  let savedOpenRouterKey: string | undefined;
  let savedGeminiKey: string | undefined;
  let savedProvider: string | undefined;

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
    savedOpenRouterKey = process.env.OPENROUTER_API_KEY;
    savedGeminiKey = process.env.GEMINI_API_KEY;
    savedProvider = process.env.LLM_PROVIDER;
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.LLM_PROVIDER;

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
    if (savedOpenRouterKey !== undefined) process.env.OPENROUTER_API_KEY = savedOpenRouterKey;
    else delete process.env.OPENROUTER_API_KEY;
    if (savedGeminiKey !== undefined) process.env.GEMINI_API_KEY = savedGeminiKey;
    else delete process.env.GEMINI_API_KEY;
    if (savedProvider !== undefined) process.env.LLM_PROVIDER = savedProvider;
    else delete process.env.LLM_PROVIDER;
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
    db.close();
  });

  it('uses allowed OpenRouter and Gemini default models and selects provider cleanly', () => {
    assert.equal(OPENROUTER_DEFAULT_MODEL, 'nvidia/nemotron-3.5-lightning:free');
    assert.equal(GEMINI_DEFAULT_MODEL, 'gemini-3.8-flash');
    assert.doesNotMatch(OPENROUTER_DEFAULT_MODEL, /gemini-2\.5-flash|gemini-4-helium/i);
    assert.doesNotMatch(GEMINI_DEFAULT_MODEL, /gemini-2\.5-flash|gemini-4-helium/i);
    assert.equal(estimateOpenRouterCostUsd(1000, 500, 'nvidia/nemotron-3.5-lightning:free'), 0);
    assert.equal(estimateOpenRouterCostUsd(1000, 500, 'openrouter/free'), 0);
    assert.equal(estimateOpenRouterCostUsd(0, 0, 'google/gemini-2.0-flash-001'), 0);
    assert.ok(estimateOpenRouterCostUsd(1000, 500, 'google/gemini-2.0-flash-001') > 0);

    process.env.GEMINI_API_KEY = 'test-gemini-placeholder';
    const resolvedGemini = resolveLlmConfig();
    assert.equal(resolvedGemini?.provider, 'gemini');
    assert.equal(resolvedGemini?.model, 'gemini-3.8-flash');

    process.env.OPENROUTER_API_KEY = 'test-openrouter-placeholder';
    const primary = resolveLlmConfig();
    assert.equal(primary?.provider, 'openrouter');
    const fallback = primary ? resolveFallbackLlmConfig(primary) : null;
    assert.equal(fallback?.provider, 'gemini');
    assert.equal(fallback?.model, 'gemini-3.8-flash');

    delete process.env.OPENROUTER_API_KEY;
    delete process.env.GEMINI_API_KEY;
    assert.equal(resolveLlmConfig(), null);
  });

  it('enforces Bearer auth and per-user isolation on chat history', async () => {
    const noAuth = await fetch(`${baseUrl}/api/chat/history`);
    assert.equal(noAuth.status, 401);

    const a = await mintEvalToken();
    const b = await mintEvalToken();
    const now = new Date().toISOString();
    db.prepare(
      'INSERT INTO chat_history (id, user_id, role, content, traces_json, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run('msg_a1', a.userId, 'user', 'private veg request', '[]', now);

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

  it('validates /api/chat input and returns 503 when OPENROUTER_API_KEY is missing', async () => {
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
});
