import http from 'node:http';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { getDb } from './db/database.js';
import { seedDatabase } from './db/seed.js';
import { AuthError, requireUser } from './auth/service.js';
import { handleAuthRequest, readJsonBody, sendJson } from './auth/routes.js';
import { handleCommerceRequest } from './routes/commerce.js';
import { handleBonusRequest } from './routes/group-orders.js';
import { handleMcpHttpRequest } from './mcp/server.js';
import { clearChatHistory, getChatHistory, resolveLlmConfig, runGenieAgent } from './agent/loop.js';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function applyCorsHeaders(res: http.ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, Accept, Mcp-Session-Id'
  );
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
  );
}

interface RateLimitBucket {
  count: number;
  resetAt: number;
}

function createRateLimiter(maxEntries = 5_000) {
  const buckets = new Map<string, RateLimitBucket>();

  return function check(
    key: string,
    maxRequests: number,
    windowMs = 60_000
  ): { allowed: boolean; retryAfterSec: number } {
    const now = Date.now();
    if (buckets.size > maxEntries) {
      for (const [k, v] of buckets) {
        if (v.resetAt <= now) buckets.delete(k);
      }
      if (buckets.size > maxEntries) buckets.clear();
    }

    const current = buckets.get(key);
    if (!current || current.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + windowMs });
      return { allowed: true, retryAfterSec: 0 };
    }

    if (current.count >= maxRequests) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((current.resetAt - now) / 1000))
      };
    }

    current.count += 1;
    return { allowed: true, retryAfterSec: 0 };
  };
}

function tryServeStatic(res: http.ServerResponse, pathname: string, webDistDir: string): boolean {
  if (!fs.existsSync(webDistDir)) return false;

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    return false;
  }

  const baseDir = path.resolve(webDistDir);
  const basePrefix = baseDir.endsWith(path.sep) ? baseDir : `${baseDir}${path.sep}`;
  const normalized = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
  const resolved = path.resolve(baseDir, normalized);
  if (resolved !== baseDir && !resolved.startsWith(basePrefix)) return false;

  const target =
    fs.existsSync(resolved) && fs.statSync(resolved).isFile()
      ? resolved
      : path.join(baseDir, 'index.html');
  if (!fs.existsSync(target)) return false;

  const ext = path.extname(target).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
  const data = fs.readFileSync(target);
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': data.length
  });
  res.end(data);
  return true;
}

export function createTwiggyServer(customDb?: DatabaseSync): http.Server {
  const db = customDb ?? getDb();
  const rCount = (db.prepare('SELECT COUNT(*) AS c FROM restaurants').get() as { c: number }).c;
  if (rCount === 0) {
    seedDatabase(db);
  }

  const webDistDir = path.resolve(process.cwd(), 'web', 'dist');
  const checkRateLimit = createRateLimiter();

  const server = http.createServer((req, res) => {
    applyCorsHeaders(res);

    const method = (req.method ?? 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const clientIp = req.socket.remoteAddress ?? 'unknown';

    if (method === 'POST') {
      const isAuthRoute =
        url.pathname === '/api/auth/login' ||
        url.pathname === '/api/auth/signup' ||
        url.pathname === '/api/eval/token';
      const isChatRoute = url.pathname === '/api/chat';

      if (isAuthRoute || isChatRoute) {
        const limit = isChatRoute
          ? checkRateLimit(`chat:${clientIp}`, 30, 60_000)
          : checkRateLimit(`auth:${clientIp}`, 60, 60_000);
        if (!limit.allowed) {
          res.setHeader('Retry-After', String(limit.retryAfterSec));
          sendJson(res, 429, {
            error: 'Too many requests, please retry later',
            code: 'RATE_LIMITED'
          });
          return;
        }
      }
    }

    (async () => {
      if (url.pathname === '/mcp') {
        try {
          const { user } = requireUser(db, req.headers.authorization);
          await handleMcpHttpRequest(req, res, db, user);
        } catch (err) {
          if (err instanceof AuthError) {
            sendJson(res, err.status, { error: err.message, code: err.code });
            return;
          }
          throw err;
        }
        return;
      }

      if (method === 'GET' && url.pathname === '/api/chat/history') {
        try {
          const { user } = requireUser(db, req.headers.authorization);
          sendJson(res, 200, { messages: getChatHistory(db, user.id) });
        } catch (err) {
          if (err instanceof AuthError) {
            sendJson(res, err.status, { error: err.message, code: err.code });
            return;
          }
          throw err;
        }
        return;
      }

      if (method === 'DELETE' && url.pathname === '/api/chat/history') {
        try {
          const { user } = requireUser(db, req.headers.authorization);
          clearChatHistory(db, user.id);
          sendJson(res, 200, { ok: true });
        } catch (err) {
          if (err instanceof AuthError) {
            sendJson(res, err.status, { error: err.message, code: err.code });
            return;
          }
          throw err;
        }
        return;
      }

      if (method === 'POST' && url.pathname === '/api/chat') {
        try {
          const { user, token } = requireUser(db, req.headers.authorization);
          const body = await readJsonBody(req);
          const message = typeof body.message === 'string' ? body.message.trim() : '';
          if (!message) {
            sendJson(res, 400, { error: 'message is required', code: 'INVALID_MESSAGE' });
            return;
          }

          if (!resolveLlmConfig()) {
            sendJson(res, 503, {
              error: 'No LLM API key configured. Set GEMINI_API_KEY on the server.',
              code: 'LLM_NOT_CONFIGURED'
            });
            return;
          }

          const addr = server.address();
          const port = typeof addr === 'object' && addr ? addr.port : Number(process.env.PORT ?? 3000);
          const mcpUrl = `http://127.0.0.1:${port}/mcp`;

          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive'
          });

          const emit = (event: string, data: unknown) => {
            if (!res.writableEnded) {
              res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
            }
          };

          try {
            const result = await runGenieAgent({
              db,
              user,
              bearerToken: token,
              mcpUrl,
              message,
              callbacks: {
                onDelta: (text) => emit('token', { text }),
                onTrace: (trace) => emit('trace', trace)
              }
            });
            emit('done', {
              reply: result.reply,
              traces: result.traces,
              model: result.model,
              promptTokens: result.promptTokens,
              completionTokens: result.completionTokens,
              estimatedCostUsd: result.estimatedCostUsd
            });
          } catch (err) {
            emit('error', {
              message: err instanceof Error ? err.message : 'Agent error'
            });
          } finally {
            if (!res.writableEnded) res.end();
          }
        } catch (err) {
          if (err instanceof AuthError) {
            sendJson(res, err.status, { error: err.message, code: err.code });
            return;
          }
          throw err;
        }
        return;
      }

      if (await handleAuthRequest(db, req, res, url.pathname)) return;
      if (await handleCommerceRequest(db, req, res, url)) return;
      if (await handleBonusRequest(db, req, res, url)) return;

      if (
        method === 'GET' &&
        !url.pathname.startsWith('/api/') &&
        tryServeStatic(res, url.pathname, webDistDir)
      ) {
        return;
      }

      sendJson(res, 404, { error: 'Not found', code: 'NOT_FOUND' });
    })().catch((err: unknown) => {
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: err instanceof Error ? err.message : 'Internal server error',
          code: 'INTERNAL_ERROR'
        });
      }
    });
  });

  return server;
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const envPath = path.resolve(process.cwd(), '.env');
  if (fs.existsSync(envPath) && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(envPath);
  }
  const port = Number(process.env.PORT ?? 3000);
  const server = createTwiggyServer();
  server.listen(port, () => {
    console.log(`Twiggy Genie server listening on http://127.0.0.1:${port} (MCP at /mcp)`);
  });
}
