import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DbClient } from '../db/database.js';
import { AuthError, getUserByToken, requireUser } from '../auth/service.js';
import { readJsonBody, sendJson } from '../auth/routes.js';
import { GuardrailError } from '../services/guardrails.js';
import {
  addToCart,
  cancelOrder,
  clearCart,
  getMenu,
  listUserOrders,
  placeOrder,
  previewOrder,
  searchRestaurants,
  trackOrder,
  viewCart
} from '../services/commerce.js';

function parseOptionalNumber(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === '') return undefined;
  const num = Number(raw);
  return Number.isFinite(num) ? num : undefined;
}

function decodePathParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new GuardrailError(400, 'INVALID_PATH_PARAM', 'Malformed URL path parameter');
  }
}

async function getAuthenticatedUserForStream(
  db: DbClient,
  req: IncomingMessage,
  url: URL
) {
  if (req.headers.authorization) {
    return (await requireUser(db, req.headers.authorization)).user;
  }
  const queryToken = url.searchParams.get('token');
  if (queryToken) {
    const user = await getUserByToken(db, queryToken);
    if (user) return user;
  }
  throw new AuthError(401, 'UNAUTHORIZED', 'Missing or invalid Bearer token');
}

export async function handleCommerceRequest(
  db: DbClient,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();
  const pathname = url.pathname;

  try {
    if (method === 'GET' && pathname === '/api/health') {
      const rCount = await db.queryOne<{ c: number }>(
        'SELECT COUNT(*)::int AS c FROM restaurants'
      );
      const dCount = await db.queryOne<{ c: number }>(
        'SELECT COUNT(*)::int AS c FROM dishes'
      );
      sendJson(res, 200, {
        status: 'ok',
        restaurants: Number(rCount?.c ?? 0),
        dishes: Number(dCount?.c ?? 0),
        mcpEndpoint: '/mcp'
      });
      return true;
    }

    if (method === 'GET' && pathname === '/api/restaurants') {
      const { user } = await requireUser(db, req.headers.authorization);
      const restaurants = await searchRestaurants(db, user, {
        city: url.searchParams.get('city') ?? undefined,
        cuisine: url.searchParams.get('cuisine') ?? undefined,
        query: url.searchParams.get('query') ?? undefined,
        vegOnly: url.searchParams.get('vegOnly') === 'true',
        jainOnly: url.searchParams.get('jainOnly') === 'true',
        minRating: parseOptionalNumber(url.searchParams.get('minRating')),
        maxPriceBand: parseOptionalNumber(url.searchParams.get('maxPriceBand')),
        maxEtaMinutes: parseOptionalNumber(url.searchParams.get('maxEtaMinutes')),
        includeClosed: url.searchParams.get('includeClosed') === 'true',
        limit: parseOptionalNumber(url.searchParams.get('limit'))
      });
      sendJson(res, 200, { restaurants });
      return true;
    }

    const menuMatch = /^\/api\/restaurants\/([^/]+)\/menu$/.exec(pathname);
    if (method === 'GET' && menuMatch) {
      const { user } = await requireUser(db, req.headers.authorization);
      const restaurantId = decodePathParam(menuMatch[1]);
      const menu = await getMenu(db, user, restaurantId, {
        vegOnly: url.searchParams.get('vegOnly') === 'true',
        jainOnly: url.searchParams.get('jainOnly') === 'true',
        maxPrice: parseOptionalNumber(url.searchParams.get('maxPrice')),
        minSpice: parseOptionalNumber(url.searchParams.get('minSpice')),
        maxSpice: parseOptionalNumber(url.searchParams.get('maxSpice')),
        safeForUser: url.searchParams.get('safeForUser') === 'true',
        query: url.searchParams.get('query') ?? undefined
      });
      sendJson(res, 200, menu);
      return true;
    }

    if (method === 'GET' && pathname === '/api/cart') {
      const { user } = await requireUser(db, req.headers.authorization);
      sendJson(res, 200, await viewCart(db, user));
      return true;
    }

    if (method === 'POST' && pathname === '/api/cart/items') {
      const { user } = await requireUser(db, req.headers.authorization);
      const body = await readJsonBody(req);
      const dishId = typeof body.dishId === 'string' ? body.dishId.trim() : '';
      if (!dishId) {
        sendJson(res, 400, { error: 'dishId is required', code: 'INVALID_DISH_ID' });
        return true;
      }
      const quantity = body.quantity === undefined ? 1 : Number(body.quantity);
      const cart = await addToCart(db, user, dishId, quantity, {
        replaceCart: body.replaceCart === true,
        setAbsolute: body.setAbsolute === true
      });
      sendJson(res, 200, cart);
      return true;
    }

    if (method === 'DELETE' && pathname === '/api/cart') {
      const { user } = await requireUser(db, req.headers.authorization);
      sendJson(res, 200, await clearCart(db, user));
      return true;
    }

    if (method === 'POST' && pathname === '/api/cart/preview') {
      const { user } = await requireUser(db, req.headers.authorization);
      sendJson(res, 200, await previewOrder(db, user));
      return true;
    }

    if (method === 'GET' && pathname === '/api/orders') {
      const { user } = await requireUser(db, req.headers.authorization);
      sendJson(res, 200, { orders: await listUserOrders(db, user) });
      return true;
    }

    if (method === 'POST' && pathname === '/api/orders') {
      const { user } = await requireUser(db, req.headers.authorization);
      const body = await readJsonBody(req);
      const confirmationId =
        typeof body.confirmationId === 'string' ? body.confirmationId : '';
      const order = await placeOrder(db, user, confirmationId, {
        confirmHighBudget: body.confirmHighBudget === true
      });
      sendJson(res, 201, order);
      return true;
    }

    const streamMatch = /^\/api\/orders\/([^/]+)\/stream$/.exec(pathname);
    if (method === 'GET' && streamMatch) {
      const user = await getAuthenticatedUserForStream(db, req, url);
      const orderId = decodePathParam(streamMatch[1]);
      // Verify order exists and belongs to the authenticated user before starting SSE.
      const initial = await trackOrder(db, user, orderId);

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      });

      const writeSnapshot = (order: typeof initial) => {
        if (!res.writableEnded) {
          res.write(`data: ${JSON.stringify(order)}\n\n`);
        }
      };

      writeSnapshot(initial);
      if (initial.status === 'DELIVERED' || initial.status === 'CANCELLED') {
        res.end();
        return true;
      }

      const rawPoll = Number(process.env.ORDER_SSE_POLL_MS ?? 2000);
      const pollMs = Number.isFinite(rawPoll) && rawPoll >= 100 ? rawPoll : 2000;
      let polling = false;
      const timer = setInterval(() => {
        if (res.writableEnded) {
          clearInterval(timer);
          return;
        }
        if (polling) return;
        polling = true;
        trackOrder(db, user, orderId)
          .then((current) => {
            writeSnapshot(current);
            if (current.status === 'DELIVERED' || current.status === 'CANCELLED') {
              clearInterval(timer);
              if (!res.writableEnded) res.end();
            }
          })
          .catch(() => {
            clearInterval(timer);
            if (!res.writableEnded) res.end();
          })
          .finally(() => {
            polling = false;
          });
      }, pollMs);

      req.on('close', () => {
        clearInterval(timer);
      });
      return true;
    }

    const cancelMatch = /^\/api\/orders\/([^/]+)\/cancel$/.exec(pathname);
    if (method === 'POST' && cancelMatch) {
      const { user } = await requireUser(db, req.headers.authorization);
      const orderId = decodePathParam(cancelMatch[1]);
      sendJson(res, 200, await cancelOrder(db, user, orderId));
      return true;
    }

    const orderMatch = /^\/api\/orders\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && orderMatch) {
      const { user } = await requireUser(db, req.headers.authorization);
      const orderId = decodePathParam(orderMatch[1]);
      sendJson(res, 200, await trackOrder(db, user, orderId));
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
