import assert from 'node:assert/strict';
import test from 'node:test';
import { createInMemoryDb } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import {
  createChatThread,
  deleteChatThread,
  getChatHistory,
  listChatThreads,
  ThreadError,
  updateChatThread
} from '../src/agent/loop.js';
import { signupUser } from '../src/auth/service.js';

test('chat threads support create, archive, unarchive, delete cascade, orphan migration, and user isolation', async () => {
  const db = await createInMemoryDb();
  try {
    await seedDatabase(db);
    const alice = await signupUser(db, {
      email: 'alice.threads@example.com',
      password: 'password123',
      name: 'Alice'
    });
    const bob = await signupUser(db, {
      email: 'bob.threads@example.com',
      password: 'password123',
      name: 'Bob'
    });

    // Legacy orphan chat message should automatically migrate into a thread
    await db.execute(
      `INSERT INTO chat_history (id, user_id, thread_id, role, content, traces_json, created_at)
       VALUES ($1, $2, NULL, 'user', 'Find spicy paneer under 300', '[]', $3)`,
      ['msg_legacy_1', alice.user.id, '2026-12-25T10:00:00.000Z']
    );

    const migrated = await listChatThreads(db, alice.user.id);
    assert.equal(migrated.length, 1);
    assert.equal(migrated[0]!.messageCount, 1);
    assert.equal(migrated[0]!.title, 'Find spicy paneer under 300');

    // Create a second thread and verify empty threads stay hidden until a message is added
    const t2 = await createChatThread(db, alice.user.id, 'Weekend biryani');
    assert.equal(t2.status, 'active');
    assert.equal(t2.title, 'Weekend biryani');
    assert.equal((await listChatThreads(db, alice.user.id)).length, 1);

    await db.execute(
      `INSERT INTO chat_history (id, user_id, thread_id, role, content, traces_json, created_at)
       VALUES ($1, $2, $3, 'user', 'Hyderabadi biryani please', '[]', $4)`,
      ['msg_t2_1', alice.user.id, t2.id, '2026-12-26T10:00:00.000Z']
    );
    assert.equal((await listChatThreads(db, alice.user.id)).length, 2);

    const t2History = await getChatHistory(db, alice.user.id, 40, t2.id);
    assert.equal(t2History.length, 1);
    assert.equal(t2History[0]!.content, 'Hyderabadi biryani please');

    // Strict tenant isolation: Bob cannot read, modify, or delete Alice's thread
    await assert.rejects(
      () => getChatHistory(db, bob.user.id, 40, t2.id),
      (err: unknown) => err instanceof ThreadError && err.status === 404
    );
    await assert.rejects(
      () => updateChatThread(db, bob.user.id, t2.id, { status: 'archived' }),
      (err: unknown) => err instanceof ThreadError && err.status === 404
    );
    await assert.rejects(
      () => deleteChatThread(db, bob.user.id, t2.id),
      (err: unknown) => err instanceof ThreadError && err.status === 404
    );

    // Archive and unarchive
    const archived = await updateChatThread(db, alice.user.id, t2.id, { status: 'archived' });
    assert.equal(archived.status, 'archived');
    assert.equal(archived.messageCount, 1);

    const unarchived = await updateChatThread(db, alice.user.id, t2.id, {
      status: 'active',
      title: 'Friday biryani'
    });
    assert.equal(unarchived.status, 'active');
    assert.equal(unarchived.title, 'Friday biryani');

    // Delete cascades chat_history rows
    await deleteChatThread(db, alice.user.id, t2.id);
    const remaining = await listChatThreads(db, alice.user.id);
    assert.equal(remaining.length, 1);
    const leftoverMsgs = await db.query<{ id: string }>(
      `SELECT id FROM chat_history WHERE thread_id = $1`,
      [t2.id]
    );
    assert.equal(leftoverMsgs.length, 0);
  } finally {
    await db.close();
  }
});
