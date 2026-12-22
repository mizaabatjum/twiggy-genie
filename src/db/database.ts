import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';

let dbInstance: DatabaseSync | null = null;

export function getDb(customPath?: string): DatabaseSync {
  if (dbInstance && !customPath) return dbInstance;
  const resolved = customPath ?? process.env.DB_PATH ?? path.resolve(process.cwd(), 'twiggy.db');
  const db = new DatabaseSync(resolved);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  initSchema(db);
  if (!customPath) dbInstance = db;
  return db;
}

export function resetDbInstance(): void {
  if (dbInstance) {
    try {
      dbInstance.close();
    } catch {
      // Ignore close errors during test teardown
    }
    dbInstance = null;
  }
}

export function initSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      name TEXT NOT NULL,
      city TEXT NOT NULL,
      address TEXT NOT NULL,
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      diet TEXT NOT NULL CHECK (diet IN ('veg', 'jain', 'eggetarian', 'nonveg')),
      allergens_json TEXT NOT NULL DEFAULT '[]',
      budget REAL NOT NULL DEFAULT 500,
      is_eval INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS auth_tokens (
      token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS restaurants (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      city TEXT NOT NULL,
      cuisine TEXT NOT NULL,
      description TEXT NOT NULL,
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      rating REAL NOT NULL,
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
      price REAL NOT NULL,
      prep_minutes INTEGER NOT NULL,
      rating REAL NOT NULL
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
      total REAL NOT NULL,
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
      subtotal REAL NOT NULL,
      delivery_fee REAL NOT NULL,
      total REAL NOT NULL,
      status TEXT NOT NULL,
      eta_minutes INTEGER NOT NULL,
      delivery_address TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chat_history (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
      content TEXT NOT NULL,
      traces_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );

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
      unit_price REAL NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (group_order_id, participant_user_id, dish_id)
    );

    CREATE INDEX IF NOT EXISTS idx_dishes_restaurant ON dishes(restaurant_id);
    CREATE INDEX IF NOT EXISTS idx_restaurants_city ON restaurants(city);
    CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id);
    CREATE INDEX IF NOT EXISTS idx_chat_user ON chat_history(user_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_group_orders_invite ON group_orders(invite_code);
  `);
}
