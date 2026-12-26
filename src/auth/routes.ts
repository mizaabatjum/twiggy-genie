import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DbClient } from '../db/database.js';
import {
  AuthError,
  changeUserEmail,
  changeUserPassword,
  createEvalToken,
  deleteUserAccount,
  loginUser,
  logoutToken,
  requireUser,
  signupUser,
  updateUserProfile
} from './service.js';

export function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'private, no-store'
  });
  res.end(body);
}

export async function readJsonBody(
  req: IncomingMessage,
  maxBytes = 64 * 1024
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new AuthError(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds maximum allowed size');
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new AuthError(400, 'INVALID_JSON', 'Request body must be a JSON object');
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof AuthError) throw err;
    throw new AuthError(400, 'INVALID_JSON', 'Malformed JSON request body');
  }
}

export async function handleAuthRequest(
  db: DbClient,
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();

  try {
    if (method === 'POST' && pathname === '/api/eval/token') {
      const body = await readJsonBody(req);
      const { token, user } = await createEvalToken(db, body);
      sendJson(res, 200, { token, user });
      return true;
    }

    if (method === 'POST' && pathname === '/api/auth/signup') {
      const body = await readJsonBody(req);
      const { token, user } = await signupUser(db, body);
      sendJson(res, 201, { token, user });
      return true;
    }

    if (method === 'POST' && pathname === '/api/auth/login') {
      const body = await readJsonBody(req);
      const { token, user } = await loginUser(db, body);
      sendJson(res, 200, { token, user });
      return true;
    }

    if (method === 'POST' && pathname === '/api/auth/logout') {
      const { token } = await requireUser(db, req.headers.authorization);
      await logoutToken(db, token);
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (method === 'GET' && (pathname === '/api/auth/me' || pathname === '/api/profile')) {
      const { user } = await requireUser(db, req.headers.authorization);
      sendJson(res, 200, { user });
      return true;
    }

    if ((method === 'PATCH' || method === 'PUT') && pathname === '/api/profile') {
      const { user } = await requireUser(db, req.headers.authorization);
      const body = await readJsonBody(req);
      const updated = await updateUserProfile(db, user.id, body);
      sendJson(res, 200, { user: updated });
      return true;
    }

    if (method === 'PATCH' && pathname === '/api/auth/email') {
      const { user } = await requireUser(db, req.headers.authorization);
      const body = await readJsonBody(req);
      const updated = await changeUserEmail(db, user.id, body);
      sendJson(res, 200, { user: updated });
      return true;
    }

    if (method === 'POST' && pathname === '/api/auth/password') {
      const { user, token } = await requireUser(db, req.headers.authorization);
      const body = await readJsonBody(req);
      await changeUserPassword(db, user.id, token, body);
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (method === 'DELETE' && pathname === '/api/auth/account') {
      const { user } = await requireUser(db, req.headers.authorization);
      const body = await readJsonBody(req);
      await deleteUserAccount(db, user.id, body);
      sendJson(res, 200, { ok: true });
      return true;
    }

    return false;
  } catch (err) {
    if (err instanceof AuthError) {
      sendJson(res, err.status, { error: err.message, code: err.code });
      return true;
    }
    throw err;
  }
}
