import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DbClient } from '../db/database.js';
import { AuthError, requireUser } from '../auth/service.js';
import { readJsonBody, sendJson } from '../auth/routes.js';
import { GuardrailError } from '../services/guardrails.js';
import { getMealWindow, getWeatherCue } from '../services/context.js';
import {
  addGroupOrderItem,
  closeGroupOrder,
  createGroupOrder,
  getGroupOrderByInvite,
  listUserGroupOrders,
  mergeGroupOrderToCart
} from '../services/group-orders.js';

function decodeCode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new GuardrailError(400, 'INVALID_PATH_PARAM', 'Malformed invite code');
  }
}

export async function handleBonusRequest(
  db: DbClient,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();
  const pathname = url.pathname;

  try {
    if (method === 'GET' && pathname === '/api/suggestions/context') {
      const { user } = await requireUser(db, req.headers.authorization);
      const mealWindow = getMealWindow();
      const weather = await getWeatherCue(user.city, user.lat, user.lng);
      sendJson(res, 200, { mealWindow, weather });
      return true;
    }

    if (method === 'GET' && pathname === '/api/group-orders') {
      const { user } = await requireUser(db, req.headers.authorization);
      sendJson(res, 200, { groupOrders: await listUserGroupOrders(db, user.id) });
      return true;
    }

    if (method === 'POST' && pathname === '/api/group-orders') {
      const { user } = await requireUser(db, req.headers.authorization);
      const body = await readJsonBody(req);
      const restaurantId = typeof body.restaurantId === 'string' ? body.restaurantId.trim() : '';
      if (!restaurantId) {
        sendJson(res, 400, { error: 'restaurantId is required', code: 'INVALID_RESTAURANT_ID' });
        return true;
      }
      sendJson(res, 201, await createGroupOrder(db, user, restaurantId));
      return true;
    }

    const itemsMatch = /^\/api\/group-orders\/([^/]+)\/items$/.exec(pathname);
    if (method === 'POST' && itemsMatch) {
      const { user } = await requireUser(db, req.headers.authorization);
      const inviteCode = decodeCode(itemsMatch[1]);
      const body = await readJsonBody(req);
      const dishId = typeof body.dishId === 'string' ? body.dishId.trim() : '';
      if (!dishId) {
        sendJson(res, 400, { error: 'dishId is required', code: 'INVALID_DISH_ID' });
        return true;
      }
      const quantity = body.quantity === undefined ? 1 : Number(body.quantity);
      sendJson(res, 200, await addGroupOrderItem(db, user, inviteCode, dishId, quantity));
      return true;
    }

    const closeMatch = /^\/api\/group-orders\/([^/]+)\/close$/.exec(pathname);
    if (method === 'POST' && closeMatch) {
      const { user } = await requireUser(db, req.headers.authorization);
      const inviteCode = decodeCode(closeMatch[1]);
      sendJson(res, 200, await closeGroupOrder(db, user, inviteCode));
      return true;
    }

    const mergeMatch = /^\/api\/group-orders\/([^/]+)\/merge-to-cart$/.exec(pathname);
    if (method === 'POST' && mergeMatch) {
      const { user } = await requireUser(db, req.headers.authorization);
      const inviteCode = decodeCode(mergeMatch[1]);
      const body = await readJsonBody(req);
      const replaceCart = body.replaceCart === true;
      sendJson(res, 200, await mergeGroupOrderToCart(db, user, inviteCode, { replaceCart }));
      return true;
    }

    const singleMatch = /^\/api\/group-orders\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && singleMatch) {
      await requireUser(db, req.headers.authorization);
      const inviteCode = decodeCode(singleMatch[1]);
      sendJson(res, 200, await getGroupOrderByInvite(db, inviteCode));
      return true;
    }

    return false;
  } catch (err) {
    if (err instanceof AuthError) {
      sendJson(res, err.status, { error: err.message, code: err.code });
      return true;
    }
    if (err instanceof GuardrailError) {
      sendJson(res, err.status, {
        error: err.message,
        code: err.code,
        ...(err.details ? { details: err.details } : {})
      });
      return true;
    }
    throw err;
  }
}
