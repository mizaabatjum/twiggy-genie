import crypto from 'node:crypto';
import { promisify } from 'node:util';
import type { DbClient } from '../db/database.js';
import { CITY_CENTERS, type Diet, type User } from '../types.js';

const scryptAsync = promisify(crypto.scrypt);

export const VALID_DIETS: readonly Diet[] = ['veg', 'jain', 'eggetarian', 'nonveg'];
export const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const EVAL_USER_TTL_MS = 24 * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 10 * 60 * 1000;
const lastCleanupByDb = new WeakMap<DbClient, number>();

const CITY_ALIASES: Record<string, string> = {
  bangalore: 'Bengaluru',
  bombay: 'Mumbai',
  madras: 'Chennai'
};

export class AuthError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'AuthError';
    this.status = status;
    this.code = code;
  }
}

interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  name: string;
  city: string;
  address: string;
  lat: number;
  lng: number;
  diet: Diet;
  allergens_json: string;
  budget: number;
  is_eval: number;
  created_at: string;
}

export interface EvalTokenInput {
  diet?: unknown;
  allergens?: unknown;
  city?: unknown;
  budget?: unknown;
  name?: unknown;
  address?: unknown;
  lat?: unknown;
  lng?: unknown;
}

export interface SignupInput {
  email?: unknown;
  password?: unknown;
  name?: unknown;
  city?: unknown;
  address?: unknown;
  lat?: unknown;
  lng?: unknown;
  diet?: unknown;
  allergens?: unknown;
  budget?: unknown;
}

export interface LoginInput {
  email?: unknown;
  password?: unknown;
}

export interface ProfilePatch {
  name?: unknown;
  city?: unknown;
  address?: unknown;
  lat?: unknown;
  lng?: unknown;
  diet?: unknown;
  allergens?: unknown;
  budget?: unknown;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = (await scryptAsync(password, salt, 32)) as Buffer;
  return `${salt}:${derived.toString('hex')}`;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  if (!salt || !keyHex) return false;
  try {
    const derived = (await scryptAsync(password, salt, 32)) as Buffer;
    const stored = Buffer.from(keyHex, 'hex');
    if (derived.length !== stored.length) return false;
    return crypto.timingSafeEqual(derived, stored);
  } catch {
    return false;
  }
}

function isUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; message?: unknown; cause?: unknown };
  if (e.code === '23505') return true;
  if (typeof e.message === 'string' && /duplicate key value violates unique constraint/i.test(e.message)) {
    return true;
  }
  if (e.cause && typeof e.cause === 'object' && e.cause !== err) {
    return isUniqueViolation(e.cause);
  }
  return false;
}

export async function cleanupExpiredAuthAndEvalData(
  db: DbClient,
  options: { force?: boolean; nowMs?: number } = {}
): Promise<boolean> {
  const nowMs = options.nowMs ?? Date.now();
  const lastRun = lastCleanupByDb.get(db) ?? 0;
  if (!options.force && nowMs - lastRun < CLEANUP_INTERVAL_MS) {
    return false;
  }
  lastCleanupByDb.set(db, nowMs);

  const nowIso = new Date(nowMs).toISOString();
  const evalCutoffIso = new Date(nowMs - EVAL_USER_TTL_MS).toISOString();

  await db.execute(
    'DELETE FROM auth_tokens WHERE expires_at IS NOT NULL AND expires_at <= $1',
    [nowIso]
  );
  await db.execute('DELETE FROM order_previews WHERE expires_at <= $1', [nowIso]);
  await db.execute('DELETE FROM users WHERE is_eval = 1 AND created_at <= $1', [evalCutoffIso]);
  return true;
}

function generateToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

function generateUserId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`;
}

export function normalizeDiet(value: unknown, fallback?: Diet): Diet {
  if (value === undefined || value === null || value === '') {
    if (fallback) return fallback;
    throw new AuthError(400, 'INVALID_DIET', `diet must be one of: ${VALID_DIETS.join(', ')}`);
  }
  if (typeof value !== 'string') {
    throw new AuthError(400, 'INVALID_DIET', `diet must be one of: ${VALID_DIETS.join(', ')}`);
  }
  const normalized = value.trim().toLowerCase() as Diet;
  if (!VALID_DIETS.includes(normalized)) {
    throw new AuthError(400, 'INVALID_DIET', `diet must be one of: ${VALID_DIETS.join(', ')}`);
  }
  return normalized;
}

export function normalizeAllergens(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new AuthError(400, 'INVALID_ALLERGENS', 'allergens must be an array of strings');
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') {
      throw new AuthError(400, 'INVALID_ALLERGENS', 'each allergen must be a string');
    }
    const clean = item.trim().toLowerCase();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      result.push(clean);
    }
  }
  return result;
}

export function normalizeBudget(value: unknown, fallback?: number): number {
  if (value === undefined || value === null || value === '') {
    if (fallback !== undefined) return fallback;
    throw new AuthError(400, 'INVALID_BUDGET', 'budget must be a positive number');
  }
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num) || num <= 0 || num > 100000) {
    throw new AuthError(400, 'INVALID_BUDGET', 'budget must be a number between 1 and 100000');
  }
  return Math.round(num * 100) / 100;
}

export function resolveCityAndCoords(
  cityInput: unknown,
  latInput?: unknown,
  lngInput?: unknown,
  fallbackCity = 'Bengaluru'
): { city: string; lat: number; lng: number } {
  const rawCity =
    typeof cityInput === 'string' && cityInput.trim().length > 0 ? cityInput.trim() : fallbackCity;
  const lower = rawCity.toLowerCase();
  const aliased = CITY_ALIASES[lower];
  const matchedKey =
    aliased ?? Object.keys(CITY_CENTERS).find((key) => key.toLowerCase() === lower);
  const canonicalCity = matchedKey ?? rawCity;
  const defaultCenter = CITY_CENTERS[matchedKey ?? fallbackCity] ?? CITY_CENTERS.Bengaluru;

  let lat = defaultCenter.lat;
  let lng = defaultCenter.lng;

  if (latInput !== undefined && latInput !== null) {
    const parsedLat = Number(latInput);
    if (!Number.isFinite(parsedLat) || parsedLat < -90 || parsedLat > 90) {
      throw new AuthError(400, 'INVALID_COORDS', 'lat must be a valid latitude between -90 and 90');
    }
    lat = parsedLat;
  }

  if (lngInput !== undefined && lngInput !== null) {
    const parsedLng = Number(lngInput);
    if (!Number.isFinite(parsedLng) || parsedLng < -180 || parsedLng > 180) {
      throw new AuthError(400, 'INVALID_COORDS', 'lng must be a valid longitude between -180 and 180');
    }
    lng = parsedLng;
  }

  return { city: canonicalCity, lat, lng };
}

function normalizeEmail(value: unknown): string {
  if (typeof value !== 'string') {
    throw new AuthError(400, 'INVALID_EMAIL', 'email is required');
  }
  const email = value.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    throw new AuthError(400, 'INVALID_EMAIL', 'email must be a valid email address');
  }
  return email;
}

function normalizePassword(value: unknown): string {
  if (typeof value !== 'string' || value.length < 6) {
    throw new AuthError(400, 'INVALID_PASSWORD', 'password must be at least 6 characters');
  }
  if (value.length > 200) {
    throw new AuthError(400, 'INVALID_PASSWORD', 'password is too long');
  }
  return value;
}

function parseAllergensJson(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function rowToUser(row: UserRow): User {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    city: row.city,
    address: row.address,
    lat: Number(row.lat),
    lng: Number(row.lng),
    diet: row.diet,
    allergens: parseAllergensJson(row.allergens_json),
    budget: Number(row.budget),
    isEval: Number(row.is_eval) === 1,
    createdAt: row.created_at
  };
}

async function issueToken(db: DbClient, userId: string): Promise<string> {
  const token = generateToken();
  const nowMs = Date.now();
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + TOKEN_TTL_MS).toISOString();
  await db.execute(
    'INSERT INTO auth_tokens (token, user_id, created_at, expires_at) VALUES ($1, $2, $3, $4)',
    [token, userId, createdAt, expiresAt]
  );
  await cleanupExpiredAuthAndEvalData(db, { nowMs }).catch(() => undefined);
  return token;
}

export function extractBearerToken(authHeader: string | string[] | undefined): string | null {
  const raw = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  if (!raw || typeof raw !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/i.exec(raw.trim());
  return match ? match[1] : null;
}

export async function getUserById(db: DbClient, userId: string): Promise<User | null> {
  const row = await db.queryOne<UserRow>(
    `SELECT id, email, password_hash, name, city, address, lat, lng, diet, allergens_json, budget, is_eval, created_at
     FROM users WHERE id = $1`,
    [userId]
  );
  return row ? rowToUser(row) : null;
}

export async function getUserByToken(db: DbClient, token: string): Promise<User | null> {
  if (!token) return null;
  const row = await db.queryOne<UserRow & { expires_at: string | null }>(
    `SELECT u.id, u.email, u.password_hash, u.name, u.city, u.address, u.lat, u.lng,
            u.diet, u.allergens_json, u.budget, u.is_eval, u.created_at, t.expires_at
     FROM auth_tokens t
     JOIN users u ON u.id = t.user_id
     WHERE t.token = $1`,
    [token]
  );
  if (!row) return null;
  if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) {
    return null;
  }
  return rowToUser(row);
}

export async function requireUser(
  db: DbClient,
  authHeader: string | string[] | undefined
): Promise<{ user: User; token: string }> {
  const token = extractBearerToken(authHeader);
  if (!token) {
    throw new AuthError(401, 'UNAUTHORIZED', 'Missing or malformed Bearer token');
  }
  const user = await getUserByToken(db, token);
  if (!user) {
    throw new AuthError(401, 'UNAUTHORIZED', 'Invalid or revoked Bearer token');
  }
  return { user, token };
}

export async function createEvalToken(
  db: DbClient,
  input: EvalTokenInput = {}
): Promise<{ token: string; user: User }> {
  const diet = normalizeDiet(input.diet, 'veg');
  const allergens = normalizeAllergens(input.allergens);
  const budget = normalizeBudget(input.budget, 500);
  const { city, lat, lng } = resolveCityAndCoords(input.city, input.lat, input.lng, 'Bengaluru');

  const id = generateUserId('eval');
  const email = `${id}@twiggy.local`;
  const name =
    typeof input.name === 'string' && input.name.trim().length > 0
      ? input.name.trim().slice(0, 100)
      : `Eval User ${id.slice(-6)}`;
  const address =
    typeof input.address === 'string' && input.address.trim().length > 0
      ? input.address.trim().slice(0, 200)
      : `Central ${city}`;
  const createdAt = new Date().toISOString();
  const passwordHash = await hashPassword(crypto.randomBytes(24).toString('hex'));

  await db.execute(
    `INSERT INTO users (id, email, password_hash, name, city, address, lat, lng, diet, allergens_json, budget, is_eval, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 1, $12)`,
    [id, email, passwordHash, name, city, address, lat, lng, diet, JSON.stringify(allergens), budget, createdAt]
  );

  const token = await issueToken(db, id);
  const user = await getUserById(db, id);
  if (!user) {
    throw new AuthError(500, 'USER_CREATE_FAILED', 'Failed to load created eval user');
  }
  return { token, user };
}

export async function signupUser(
  db: DbClient,
  input: SignupInput
): Promise<{ token: string; user: User }> {
  const email = normalizeEmail(input.email);
  const password = normalizePassword(input.password);
  const diet = normalizeDiet(input.diet, 'veg');
  const allergens = normalizeAllergens(input.allergens);
  const budget = normalizeBudget(input.budget, 500);
  const { city, lat, lng } = resolveCityAndCoords(input.city, input.lat, input.lng, 'Bengaluru');

  const existing = await db.queryOne<{ id: string }>(
    'SELECT id FROM users WHERE LOWER(email) = $1',
    [email]
  );
  if (existing) {
    throw new AuthError(409, 'EMAIL_EXISTS', 'An account with this email already exists');
  }

  const name =
    typeof input.name === 'string' && input.name.trim().length > 0
      ? input.name.trim().slice(0, 100)
      : email.split('@')[0];
  const address =
    typeof input.address === 'string' && input.address.trim().length > 0
      ? input.address.trim().slice(0, 200)
      : `Central ${city}`;

  const id = generateUserId('user');
  const createdAt = new Date().toISOString();
  const passwordHash = await hashPassword(password);

  try {
    await db.execute(
      `INSERT INTO users (id, email, password_hash, name, city, address, lat, lng, diet, allergens_json, budget, is_eval, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 0, $12)`,
      [id, email, passwordHash, name, city, address, lat, lng, diet, JSON.stringify(allergens), budget, createdAt]
    );
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new AuthError(409, 'EMAIL_EXISTS', 'An account with this email already exists');
    }
    throw err;
  }

  const token = await issueToken(db, id);
  const user = await getUserById(db, id);
  if (!user) {
    throw new AuthError(500, 'USER_CREATE_FAILED', 'Failed to load created user');
  }
  return { token, user };
}

export async function loginUser(
  db: DbClient,
  input: LoginInput
): Promise<{ token: string; user: User }> {
  const email = normalizeEmail(input.email);
  if (typeof input.password !== 'string' || input.password.length === 0) {
    throw new AuthError(400, 'INVALID_PASSWORD', 'password is required');
  }

  const row = await db.queryOne<UserRow>(
    `SELECT id, email, password_hash, name, city, address, lat, lng, diet, allergens_json, budget, is_eval, created_at
     FROM users WHERE LOWER(email) = $1`,
    [email]
  );

  if (!row || !(await verifyPassword(input.password, row.password_hash))) {
    throw new AuthError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  }

  const token = await issueToken(db, row.id);
  return { token, user: rowToUser(row) };
}

export async function logoutToken(db: DbClient, token: string): Promise<void> {
  await db.execute('DELETE FROM auth_tokens WHERE token = $1', [token]);
}

export async function updateUserProfile(
  db: DbClient,
  userId: string,
  patch: ProfilePatch
): Promise<User> {
  const current = await getUserById(db, userId);
  if (!current) {
    throw new AuthError(404, 'USER_NOT_FOUND', 'User not found');
  }

  const name =
    patch.name !== undefined
      ? typeof patch.name === 'string' && patch.name.trim().length > 0
        ? patch.name.trim().slice(0, 100)
        : (() => {
            throw new AuthError(400, 'INVALID_NAME', 'name must be a non-empty string');
          })()
      : current.name;

  const address =
    patch.address !== undefined
      ? typeof patch.address === 'string' && patch.address.trim().length > 0
        ? patch.address.trim().slice(0, 200)
        : (() => {
            throw new AuthError(400, 'INVALID_ADDRESS', 'address must be a non-empty string');
          })()
      : current.address;

  const cityChanged = patch.city !== undefined;
  const resolvedLocation = cityChanged
    ? resolveCityAndCoords(patch.city, patch.lat, patch.lng, current.city)
    : resolveCityAndCoords(
        current.city,
        patch.lat !== undefined ? patch.lat : current.lat,
        patch.lng !== undefined ? patch.lng : current.lng,
        current.city
      );

  const diet = patch.diet !== undefined ? normalizeDiet(patch.diet) : current.diet;
  const allergens =
    patch.allergens !== undefined ? normalizeAllergens(patch.allergens) : current.allergens;
  const budget = patch.budget !== undefined ? normalizeBudget(patch.budget) : current.budget;

  await db.execute(
    `UPDATE users
     SET name = $1, city = $2, address = $3, lat = $4, lng = $5, diet = $6, allergens_json = $7, budget = $8
     WHERE id = $9`,
    [
      name,
      resolvedLocation.city,
      address,
      resolvedLocation.lat,
      resolvedLocation.lng,
      diet,
      JSON.stringify(allergens),
      budget,
      userId
    ]
  );

  const updated = await getUserById(db, userId);
  if (!updated) {
    throw new AuthError(404, 'USER_NOT_FOUND', 'User not found');
  }
  return updated;
}

async function verifyCurrentPassword(
  db: DbClient,
  userId: string,
  currentPassword: unknown
): Promise<UserRow> {
  if (typeof currentPassword !== 'string' || currentPassword.length === 0) {
    throw new AuthError(400, 'INVALID_PASSWORD', 'Current password is required');
  }

  const row = await db.queryOne<UserRow>(
    `SELECT id, email, password_hash, name, city, address, lat, lng, diet, allergens_json, budget, is_eval, created_at
     FROM users WHERE id = $1`,
    [userId]
  );
  if (!row) {
    throw new AuthError(404, 'USER_NOT_FOUND', 'User not found');
  }
  if (!(await verifyPassword(currentPassword, row.password_hash))) {
    throw new AuthError(401, 'INVALID_CREDENTIALS', 'Current password is incorrect');
  }
  return row;
}

export async function changeUserEmail(
  db: DbClient,
  userId: string,
  input: { currentPassword?: unknown; newEmail?: unknown }
): Promise<User> {
  const row = await verifyCurrentPassword(db, userId, input.currentPassword);
  const nextEmail = normalizeEmail(input.newEmail);

  if (nextEmail === row.email.toLowerCase()) {
    return rowToUser(row);
  }

  const existing = await db.queryOne<{ id: string }>(
    'SELECT id FROM users WHERE LOWER(email) = $1 AND id <> $2',
    [nextEmail, userId]
  );
  if (existing) {
    throw new AuthError(409, 'EMAIL_TAKEN', 'An account with this email already exists');
  }

  try {
    await db.execute('UPDATE users SET email = $1 WHERE id = $2', [nextEmail, userId]);
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new AuthError(409, 'EMAIL_EXISTS', 'An account with this email already exists');
    }
    throw err;
  }
  const updated = await getUserById(db, userId);
  if (!updated) {
    throw new AuthError(404, 'USER_NOT_FOUND', 'User not found');
  }
  return updated;
}

export async function changeUserPassword(
  db: DbClient,
  userId: string,
  currentToken: string,
  input: { currentPassword?: unknown; newPassword?: unknown }
): Promise<void> {
  await verifyCurrentPassword(db, userId, input.currentPassword);
  if (typeof input.newPassword !== 'string' || input.newPassword.length < 6) {
    throw new AuthError(400, 'INVALID_PASSWORD', 'New password must be at least 6 characters');
  }
  if (input.newPassword.length > 200) {
    throw new AuthError(400, 'INVALID_PASSWORD', 'New password is too long');
  }

  const nextHash = await hashPassword(input.newPassword);
  await db.withTransaction(async (tx) => {
    await tx.execute('UPDATE users SET password_hash = $1 WHERE id = $2', [nextHash, userId]);
    await tx.execute('DELETE FROM auth_tokens WHERE user_id = $1 AND token <> $2', [
      userId,
      currentToken
    ]);
  });
}

export async function deleteUserAccount(
  db: DbClient,
  userId: string,
  input: { currentPassword?: unknown }
): Promise<void> {
  await verifyCurrentPassword(db, userId, input.currentPassword);
  await db.execute('DELETE FROM users WHERE id = $1', [userId]);
}
