import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireSeedAdvisoryLock, getDb, resetDbInstance, type DbClient } from './database.js';
import { hashPassword } from '../auth/service.js';
import { CITY_CENTERS } from '../types.js';

interface RawRestaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

interface RawDish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: 'veg' | 'egg' | 'nonveg';
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
}

export async function seedDatabase(
  db: DbClient,
  dataDir?: string,
  options: { onlyIfEmpty?: boolean } = {}
): Promise<{ restaurants: number; dishes: number }> {
  const resolvedDir = dataDir ?? path.resolve(process.cwd(), 'data');
  const restaurantsRaw = JSON.parse(
    fs.readFileSync(path.join(resolvedDir, 'restaurants.json'), 'utf8')
  ) as RawRestaurant[];
  const dishesRaw = JSON.parse(
    fs.readFileSync(path.join(resolvedDir, 'dishes.json'), 'utf8')
  ) as RawDish[];

  await db.withTransaction(async (tx) => {
    await acquireSeedAdvisoryLock(tx);

    if (options.onlyIfEmpty) {
      const existingCount = await tx.queryOne<{ c: number }>(
        'SELECT COUNT(*)::int AS c FROM restaurants'
      );
      if ((existingCount?.c ?? 0) > 0) {
        return;
      }
    }

    for (const r of restaurantsRaw) {
      await tx.execute(
        `INSERT INTO restaurants (id, name, city, cuisine, description, lat, lng, rating, open_hours, is_open, price_band)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           city = excluded.city,
           cuisine = excluded.cuisine,
           description = excluded.description,
           lat = excluded.lat,
           lng = excluded.lng,
           rating = excluded.rating,
           open_hours = excluded.open_hours,
           is_open = excluded.is_open,
           price_band = excluded.price_band`,
        [
          r.id,
          r.name,
          r.city,
          r.cuisine,
          r.description,
          r.lat,
          r.lng,
          r.rating,
          r.open_hours,
          r.is_open ? 1 : 0,
          r.price_band
        ]
      );
    }

    for (const d of dishesRaw) {
      await tx.execute(
        `INSERT INTO dishes (id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens_json, price, prep_minutes, rating)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT(id) DO UPDATE SET
           restaurant_id = excluded.restaurant_id,
           name = excluded.name,
           veg_type = excluded.veg_type,
           jain_friendly = excluded.jain_friendly,
           spice_level = excluded.spice_level,
           allergens_json = excluded.allergens_json,
           price = excluded.price,
           prep_minutes = excluded.prep_minutes,
           rating = excluded.rating`,
        [
          d.id,
          d.restaurant_id,
          d.name,
          d.veg_type,
          d.jain_friendly ? 1 : 0,
          d.spice_level,
          JSON.stringify(d.allergens ?? []),
          d.price,
          d.prep_minutes,
          d.rating
        ]
      );
    }

    const existingDemo = await tx.queryOne<{ id: string }>(
      'SELECT id FROM users WHERE email = $1',
      ['demo@twiggy.local']
    );
    if (!existingDemo) {
      const blr = CITY_CENTERS.Bengaluru;
      await tx.execute(
        `INSERT INTO users (id, email, password_hash, name, city, address, lat, lng, diet, allergens_json, budget, is_eval, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 0, $12)`,
        [
          'user_demo',
          'demo@twiggy.local',
          hashPassword('twiggy123'),
          'Mujtaba Azim',
          'Bengaluru',
          'Indiranagar 100ft Rd, Bengaluru',
          blr.lat,
          blr.lng,
          'veg',
          JSON.stringify(['peanut']),
          500,
          new Date().toISOString()
        ]
      );
    }
  });

  return { restaurants: restaurantsRaw.length, dishes: dishesRaw.length };
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const envPath = path.resolve(process.cwd(), '.env');
  if (fs.existsSync(envPath) && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(envPath);
  }
  getDb()
    .then(async (db) => {
      const counts = await seedDatabase(db);
      console.log(`Seeded ${counts.restaurants} restaurants and ${counts.dishes} dishes.`);
    })
    .finally(async () => {
      await resetDbInstance();
    })
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
