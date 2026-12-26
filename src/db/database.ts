import { Pool, type PoolClient, type QueryResultRow } from 'pg';
import type { PGlite } from '@electric-sql/pglite';

export interface DbClient {
  readonly dialect: 'postgres' | 'pglite';
  query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
  queryOne<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T | null>;
  execute(sql: string, params?: readonly unknown[]): Promise<number>;
  exec(sql: string): Promise<void>;
  withTransaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const SEED_ADVISORY_LOCK_KEY = 42_010_009;

let dbInstance: DbClient | null = null;

function wrapPgClient(client: Pool | PoolClient, ownClose: () => Promise<void>): DbClient {
  const txFn = async <T>(fn: (tx: DbClient) => Promise<T>): Promise<T> => {
    if (client instanceof Pool) {
      const conn = await client.connect();
      const txClient = wrapPgClient(conn, async () => undefined);
      try {
        await conn.query('BEGIN');
        const result = await fn(txClient);
        await conn.query('COMMIT');
        return result;
      } catch (err) {
        await conn.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        conn.release();
      }
    }
    return fn(wrapPgClient(client, async () => undefined));
  };

  return {
    dialect: 'postgres',
    async query<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
      const res = await client.query<QueryResultRow>(sql, [...params]);
      return res.rows as T[];
    },
    async queryOne<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T | null> {
      const res = await client.query<QueryResultRow>(sql, [...params]);
      return (res.rows[0] as T | undefined) ?? null;
    },
    async execute(sql: string, params: readonly unknown[] = []): Promise<number> {
      const res = await client.query(sql, [...params]);
      return res.rowCount ?? 0;
    },
    async exec(sql: string): Promise<void> {
      await client.query(sql);
    },
    withTransaction: txFn,
    close: ownClose
  };
}

function wrapPglite(pg: PGlite, insideTx = false): DbClient {
  return {
    dialect: 'pglite',
    async query<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
      const res = await pg.query<T>(sql, [...params]);
      return res.rows;
    },
    async queryOne<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T | null> {
      const res = await pg.query<T>(sql, [...params]);
      return res.rows[0] ?? null;
    },
    async execute(sql: string, params: readonly unknown[] = []): Promise<number> {
      const res = await pg.query(sql, [...params]);
      return res.affectedRows ?? 0;
    },
    async exec(sql: string): Promise<void> {
      await pg.exec(sql);
    },
    async withTransaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
      if (insideTx) return fn(wrapPglite(pg, true));
      return pg.transaction(async (tx) => {
        const txClient: DbClient = {
          dialect: 'pglite',
          async query<R = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<R[]> {
            const res = await tx.query<R>(sql, [...params]);
            return res.rows;
          },
          async queryOne<R = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<R | null> {
            const res = await tx.query<R>(sql, [...params]);
            return res.rows[0] ?? null;
          },
          async execute(sql: string, params: readonly unknown[] = []): Promise<number> {
            const res = await tx.query(sql, [...params]);
            return res.affectedRows ?? 0;
          },
          async exec(sql: string): Promise<void> {
            await tx.exec(sql);
          },
          async withTransaction<R>(inner: (innerTx: DbClient) => Promise<R>): Promise<R> {
            return inner(txClient);
          },
          async close(): Promise<void> {
            // Transaction handle closes automatically
          }
        };
        return fn(txClient);
      });
    },
    async close(): Promise<void> {
      if (!insideTx) {
        await pg.close();
      }
    }
  };
}

export async function createInMemoryDb(): Promise<DbClient> {
  const { PGlite: PGliteCtor } = await import('@electric-sql/pglite');
  const pg = new PGliteCtor();
  await pg.waitReady;
  const db = wrapPglite(pg);
  await initSchema(db);
  return db;
}

export function resolvePgPoolMax(raw = process.env.PG_POOL_MAX): number {
  if (raw === undefined || raw.trim() === '') return 10;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 10;
  return Math.min(50, Math.max(1, Math.floor(parsed)));
}

export async function createDatabase(databaseUrl?: string, pgliteDir?: string): Promise<DbClient> {
  const url = databaseUrl?.trim();
  if (url) {
    const pool = new Pool({
      connectionString: url,
      max: resolvePgPoolMax(),
      connectionTimeoutMillis: 10_000,
      idleTimeoutMillis: 10_000
    });
    pool.on('error', (err) => {
      const safeMsg = err.message.replace(/(postgres(?:ql)?:\/\/[^:]+:)[^@]+(@)/gi, '$1[REDACTED]$2');
      console.error('Unexpected idle PostgreSQL client error:', safeMsg);
    });
    const db = wrapPgClient(pool, async () => {
      await pool.end();
    });
    await initSchema(db);
    return db;
  }

  let PGliteCtor: typeof import('@electric-sql/pglite').PGlite;
  try {
    ({ PGlite: PGliteCtor } = await import('@electric-sql/pglite'));
  } catch (err) {
    throw new Error(
      'DATABASE_URL is not set and @electric-sql/pglite is unavailable. Set DATABASE_URL to a PostgreSQL connection string in production.',
      { cause: err }
    );
  }
  const dataDir = pgliteDir?.trim();
  const pg = dataDir ? new PGliteCtor(dataDir) : new PGliteCtor();
  await pg.waitReady;
  const db = wrapPglite(pg);
  await initSchema(db);
  return db;
}

export async function getDb(): Promise<DbClient> {
  if (dbInstance) return dbInstance;
  const db = await createDatabase(process.env.DATABASE_URL, process.env.PGLITE_DIR);
  dbInstance = db;
  return db;
}

export async function resetDbInstance(): Promise<void> {
  if (dbInstance) {
    const current = dbInstance;
    dbInstance = null;
    try {
      await current.close();
    } catch {
      // Ignore close errors during test teardown
    }
  }
}

export async function acquireSeedAdvisoryLock(tx: DbClient): Promise<void> {
  await tx.query('SELECT pg_advisory_xact_lock($1)', [SEED_ADVISORY_LOCK_KEY]);
}

const SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      name TEXT NOT NULL,
      city TEXT NOT NULL,
      address TEXT NOT NULL,
      lat DOUBLE PRECISION NOT NULL,
      lng DOUBLE PRECISION NOT NULL,
      diet TEXT NOT NULL CHECK (diet IN ('veg', 'jain', 'eggetarian', 'nonveg')),
      allergens_json TEXT NOT NULL DEFAULT '[]',
      budget DOUBLE PRECISION NOT NULL DEFAULT 500,
      is_eval INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS auth_tokens (
      token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      expires_at TEXT
    );

    ALTER TABLE auth_tokens
      ADD COLUMN IF NOT EXISTS expires_at TEXT;

    CREATE TABLE IF NOT EXISTS restaurants (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      city TEXT NOT NULL,
      cuisine TEXT NOT NULL,
      description TEXT NOT NULL,
      lat DOUBLE PRECISION NOT NULL,
      lng DOUBLE PRECISION NOT NULL,
      rating DOUBLE PRECISION NOT NULL,
      open_hours TEXT NOT NULL,
      is_open INTEGER NOT NULL,
      price_band INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS dishes (
      id TEXT PRIMARY KEY,
      restaurant_id TEXT NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      veg_type TEXT NOT NULL CHECK (veg_type IN ('veg', 'egg', 'nonveg')),
      jain_friendly INTEGER NOT NULL,
      spice_level INTEGER NOT NULL,
      allergens_json TEXT NOT NULL DEFAULT '[]',
      price DOUBLE PRECISION NOT NULL,
      prep_minutes INTEGER NOT NULL,
      rating DOUBLE PRECISION NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cart_items (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      dish_id TEXT NOT NULL REFERENCES dishes(id) ON DELETE CASCADE,
      quantity INTEGER NOT NULL CHECK (quantity > 0),
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, dish_id)
    );

    CREATE TABLE IF NOT EXISTS order_previews (
      confirmation_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      cart_hash TEXT NOT NULL,
      total DOUBLE PRECISION NOT NULL,
      requires_high_budget_confirm INTEGER NOT NULL DEFAULT 0,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
      restaurant_name TEXT NOT NULL,
      items_json TEXT NOT NULL,
      subtotal DOUBLE PRECISION NOT NULL,
      delivery_fee DOUBLE PRECISION NOT NULL,
      total DOUBLE PRECISION NOT NULL,
      status TEXT NOT NULL,
      eta_minutes INTEGER NOT NULL,
      delivery_address TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chat_threads (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chat_history (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      thread_id TEXT REFERENCES chat_threads(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
      content TEXT NOT NULL,
      traces_json TEXT NOT NULL DEFAULT '[]',
      suggested_dishes_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );

    ALTER TABLE chat_history
      ADD COLUMN IF NOT EXISTS thread_id TEXT REFERENCES chat_threads(id) ON DELETE CASCADE;

    ALTER TABLE chat_history
      ADD COLUMN IF NOT EXISTS suggested_dishes_json TEXT NOT NULL DEFAULT '[]';

    CREATE TABLE IF NOT EXISTS group_orders (
      id TEXT PRIMARY KEY,
      invite_code TEXT UNIQUE NOT NULL,
      host_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
      restaurant_name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'CLOSED')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS group_order_items (
      group_order_id TEXT NOT NULL REFERENCES group_orders(id) ON DELETE CASCADE,
      participant_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      participant_name TEXT NOT NULL,
      dish_id TEXT NOT NULL REFERENCES dishes(id) ON DELETE CASCADE,
      dish_name TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK (quantity > 0),
      unit_price DOUBLE PRECISION NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (group_order_id, participant_user_id, dish_id)
    );

    CREATE INDEX IF NOT EXISTS idx_dishes_restaurant ON dishes(restaurant_id);
    CREATE INDEX IF NOT EXISTS idx_restaurants_city ON restaurants(city);
    CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id);
    CREATE INDEX IF NOT EXISTS idx_chat_threads_user ON chat_threads(user_id, status, updated_at);
    CREATE INDEX IF NOT EXISTS idx_chat_user ON chat_history(user_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_chat_thread ON chat_history(thread_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_group_orders_invite ON group_orders(invite_code);
`;

export async function initSchema(db: DbClient): Promise<void> {
  if (db.dialect === 'postgres') {
    await db.withTransaction(async (tx) => {
      await acquireSeedAdvisoryLock(tx);
      await tx.exec(SCHEMA_SQL);
    });
    return;
  }
  await db.exec(SCHEMA_SQL);
}
