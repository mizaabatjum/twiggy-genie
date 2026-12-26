import http from 'node:http';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { getDb, resetDbInstance, type DbClient } from './db/database.js';
import { seedDatabase } from './db/seed.js';
import { AuthError, requireUser } from './auth/service.js';
import { handleAuthRequest, readJsonBody, sendJson } from './auth/routes.js';
import { handleCommerceRequest } from './routes/commerce.js';
import { handleBonusRequest } from './routes/group-orders.js';
import { handleMcpHttpRequest } from './mcp/server.js';
import {
  clearChatHistory,
  createChatThread,
  deleteChatThread,
  getChatHistory,
  listChatThreads,
  resolveLlmConfig,
  runGenieAgent,
  ThreadError,
  updateChatThread,
  type ChatThreadStatus
} from './agent/loop.js';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function applyCorsHeaders(res: http.ServerResponse, pathname: string): void {
  const allowedOrigin = process.env.CORS_ALLOWED_ORIGIN?.trim();
  if (pathname === '/mcp') {
    const origin = allowedOrigin || '*';
    res.setHeader('Access-Control-Allow-Origin', origin);
    if (origin !== '*') {
      res.setHeader('Vary', 'Origin');
    }
  } else if (allowedOrigin) {
    res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
    if (allowedOrigin !== '*') {
      res.setHeader('Vary', 'Origin');
    }
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, Accept, Mcp-Session-Id'
  );
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (isTrustProxyEnabled()) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
  );
}

export function maskSensitiveTokens(text: string): string {
  return text
    .replace(/\bAIzaSy[A-Za-z0-9_-]{33}\b/g, '[REDACTED_GEMINI_KEY]')
    .replace(/\bgithub_pat_[0-9a-zA-Z_]{82}\b/g, '[REDACTED_GITHUB_PAT]')
    .replace(/\bsk-ant-[a-zA-Z0-9_-]{32,}\b/g, '[REDACTED_ANTHROPIC_KEY]')
    .replace(/\bsk-proj-[a-zA-Z0-9_-]{32,}\b/g, '[REDACTED_OPENAI_KEY]')
    .replace(/\bsk_live_[0-9a-zA-Z]{24}\b/g, '[REDACTED_STRIPE_KEY]')
    .replace(/(Bearer\s+)[A-Za-z0-9\-_.]+/gi, '$1[REDACTED]')
    .replace(/(postgres(?:ql)?:\/\/[^:]+:)[^@]+(@)/gi, '$1[REDACTED]$2');
}

export function isTrustProxyEnabled(): boolean {
  const raw = process.env.TRUST_PROXY?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

export function resolveClientIp(req: http.IncomingMessage, trustProxy = isTrustProxyEnabled()): string {
  if (trustProxy) {
    const header = req.headers['x-forwarded-for'];
    const raw = Array.isArray(header) ? header.join(',') : header;
    if (raw) {
      const parts = raw
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (parts.length > 0) {
        // Cloud Run GFE appends the connecting client IP to the right of X-Forwarded-For.
        return parts[parts.length - 1];
      }
    }
  }
  return req.socket.remoteAddress ?? 'unknown';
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

async function tryServeStatic(
  res: http.ServerResponse,
  pathname: string,
  webDistDir: string
): Promise<boolean> {
  try {
    const dirStat = await fs.promises.stat(webDistDir);
    if (!dirStat.isDirectory()) return false;
  } catch {
    return false;
  }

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

  let existsAsFile = false;
  try {
    existsAsFile = (await fs.promises.stat(resolved)).isFile();
  } catch {
    existsAsFile = false;
  }
  if (!existsAsFile && normalized.startsWith('assets/')) return false;

  const target = existsAsFile ? resolved : path.join(baseDir, 'index.html');
  let data: Buffer;
  try {
    data = await fs.promises.readFile(target);
  } catch {
    return false;
  }

  const ext = path.extname(target).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
  const isHashedAsset = normalized.startsWith('assets/') && ext !== '.html';
  const cacheControl = isHashedAsset
    ? 'public, max-age=31536000, immutable'
    : ext === '.html'
      ? 'no-cache'
      : 'public, max-age=3600';
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': data.length,
    'Cache-Control': cacheControl
  });
  res.end(data);
  return true;
}

export async function createTwiggyServer(customDb?: DbClient): Promise<http.Server> {
  const db = customDb ?? (await getDb());
  await seedDatabase(db, undefined, { onlyIfEmpty: true });

  const webDistDir = path.resolve(process.cwd(), 'web', 'dist');
  const checkRateLimit = createRateLimiter();

  const server = http.createServer((req, res) => {
    const method = (req.method ?? 'GET').toUpperCase();

    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      applyCorsHeaders(res, '');
      sendJson(res, 400, { error: 'Malformed request URL', code: 'INVALID_URL' });
      return;
    }

    applyCorsHeaders(res, url.pathname);

    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const clientIp = resolveClientIp(req);

    const isAuthRoute =
      (method === 'POST' &&
        (url.pathname === '/api/auth/login' ||
          url.pathname === '/api/auth/signup' ||
          url.pathname === '/api/eval/token' ||
          url.pathname === '/api/auth/password')) ||
      (method === 'PATCH' && url.pathname === '/api/auth/email') ||
      (method === 'DELETE' && url.pathname === '/api/auth/account');
    const isChatRoute = method === 'POST' && url.pathname === '/api/chat';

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

    if (url.pathname === '/mcp') {
      const mcpIpLimit = checkRateLimit(`mcp:ip:${clientIp}`, 600, 60_000);
      if (!mcpIpLimit.allowed) {
        res.setHeader('Retry-After', String(mcpIpLimit.retryAfterSec));
        sendJson(res, 429, {
          error: 'Too many requests, please retry later',
          code: 'RATE_LIMITED'
        });
        return;
      }
    }

    (async () => {
      if (url.pathname === '/mcp') {
        try {
          const { user } = await requireUser(db, req.headers.authorization);
          const mcpUserLimit = checkRateLimit(`mcp:user:${user.id}`, 180, 60_000);
          if (!mcpUserLimit.allowed) {
            res.setHeader('Retry-After', String(mcpUserLimit.retryAfterSec));
            sendJson(res, 429, {
              error: 'Too many requests, please retry later',
              code: 'RATE_LIMITED'
            });
            return;
          }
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

      if (method === 'GET' && url.pathname === '/api/chat/threads') {
        try {
          const { user } = await requireUser(db, req.headers.authorization);
          sendJson(res, 200, { threads: await listChatThreads(db, user.id) });
        } catch (err) {
          if (err instanceof AuthError || err instanceof ThreadError) {
            sendJson(res, err.status, { error: err.message, code: err.code });
            return;
          }
          throw err;
        }
        return;
      }

      if (method === 'POST' && url.pathname === '/api/chat/threads') {
        try {
          const { user } = await requireUser(db, req.headers.authorization);
          const body = await readJsonBody(req);
          const title = typeof body.title === 'string' ? body.title : undefined;
          const thread = await createChatThread(db, user.id, title);
          sendJson(res, 201, { thread });
        } catch (err) {
          if (err instanceof AuthError || err instanceof ThreadError) {
            sendJson(res, err.status, { error: err.message, code: err.code });
            return;
          }
          throw err;
        }
        return;
      }

      const threadMatch = /^\/api\/chat\/threads\/([^/]+)$/.exec(url.pathname);
      if (threadMatch && (method === 'PATCH' || method === 'DELETE')) {
        try {
          const { user } = await requireUser(db, req.headers.authorization);
          let threadId: string;
          try {
            threadId = decodeURIComponent(threadMatch[1]!);
          } catch {
            sendJson(res, 400, {
              error: 'Malformed URL path parameter',
              code: 'INVALID_PATH_PARAM'
            });
            return;
          }
          if (method === 'PATCH') {
            const body = await readJsonBody(req);
            const title = typeof body.title === 'string' ? body.title : undefined;
            const status: ChatThreadStatus | undefined =
              body.status === 'archived' || body.status === 'active'
                ? body.status
                : undefined;
            const thread = await updateChatThread(db, user.id, threadId, { title, status });
            sendJson(res, 200, { thread });
          } else {
            await deleteChatThread(db, user.id, threadId);
            sendJson(res, 200, { ok: true });
          }
        } catch (err) {
          if (err instanceof AuthError || err instanceof ThreadError) {
            sendJson(res, err.status, { error: err.message, code: err.code });
            return;
          }
          throw err;
        }
        return;
      }

      if (method === 'GET' && url.pathname === '/api/chat/history') {
        try {
          const { user } = await requireUser(db, req.headers.authorization);
          const threadId = url.searchParams.get('threadId');
          sendJson(res, 200, { messages: await getChatHistory(db, user.id, 40, threadId) });
        } catch (err) {
          if (err instanceof AuthError || err instanceof ThreadError) {
            sendJson(res, err.status, { error: err.message, code: err.code });
            return;
          }
          throw err;
        }
        return;
      }

      if (method === 'DELETE' && url.pathname === '/api/chat/history') {
        try {
          const { user } = await requireUser(db, req.headers.authorization);
          const threadId = url.searchParams.get('threadId');
          await clearChatHistory(db, user.id, threadId);
          sendJson(res, 200, { ok: true });
        } catch (err) {
          if (err instanceof AuthError || err instanceof ThreadError) {
            sendJson(res, err.status, { error: err.message, code: err.code });
            return;
          }
          throw err;
        }
        return;
      }

      if (method === 'POST' && url.pathname === '/api/chat') {
        try {
          const { user, token } = await requireUser(db, req.headers.authorization);
          const body = await readJsonBody(req);
          const message = typeof body.message === 'string' ? body.message.trim() : '';
          const requestedThreadId =
            typeof body.threadId === 'string' && body.threadId.trim()
              ? body.threadId.trim()
              : null;
          const forceNewThread = body.newThread === true;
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
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no'
          });

          const emit = (event: string, data: unknown) => {
            if (!res.writableEnded) {
              res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
            }
          };

          const abortController = new AbortController();
          const onClose = () => {
            if (!res.writableEnded) {
              abortController.abort();
            }
          };
          res.on('close', onClose);
          if (res.destroyed && !res.writableEnded) {
            abortController.abort();
          }

          try {
            const result = await runGenieAgent({
              db,
              user,
              bearerToken: token,
              mcpUrl,
              message,
              threadId: requestedThreadId,
              forceNewThread,
              signal: abortController.signal,
              callbacks: {
                onDelta: (text) => emit('token', { text }),
                onTrace: (trace) => emit('trace', trace)
              }
            });
            emit('done', {
              reply: result.reply,
              threadId: result.threadId,
              traces: result.traces,
              suggestedDishes: result.suggestedDishes,
              model: result.model,
              promptTokens: result.promptTokens,
              completionTokens: result.completionTokens,
              estimatedCostUsd: result.estimatedCostUsd
            });
          } catch (err) {
            if (!abortController.signal.aborted) {
              emit('error', {
                message: maskSensitiveTokens(err instanceof Error ? err.message : 'Agent error')
              });
            }
          } finally {
            res.off('close', onClose);
            if (!res.writableEnded) res.end();
          }
        } catch (err) {
          if (err instanceof AuthError || err instanceof ThreadError) {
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
        (await tryServeStatic(res, url.pathname, webDistDir))
      ) {
        return;
      }

      sendJson(res, 404, { error: 'Not found', code: 'NOT_FOUND' });
    })().catch((err: unknown) => {
      const safeMsg = maskSensitiveTokens(err instanceof Error ? err.message : String(err));
      console.error('Unhandled request error:', safeMsg);
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: 'Internal server error',
          code: 'INTERNAL_ERROR'
        });
      }
    });
  });

  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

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
  createTwiggyServer()
    .then((server) => {
      server.listen(port, '0.0.0.0', () => {
        console.log(`Twiggy Genie server listening on http://0.0.0.0:${port} (MCP at /mcp)`);
      });

      let shuttingDown = false;
      const shutdown = (signal: NodeJS.Signals) => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log(`Received ${signal}, shutting down gracefully...`);
        server.closeIdleConnections?.();
        const drainTimer = setTimeout(() => {
          server.closeAllConnections?.();
        }, 2_000);
        drainTimer.unref();
        server.close(() => {
          clearTimeout(drainTimer);
          resetDbInstance()
            .then(() => process.exit(0))
            .catch(() => process.exit(1));
        });
        setTimeout(() => process.exit(1), 10_000).unref();
      };

      process.on('SIGTERM', shutdown);
      process.on('SIGINT', shutdown);
    })
    .catch((err: unknown) => {
      const safeMsg = maskSensitiveTokens(err instanceof Error ? err.message : String(err));
      console.error('Failed to start Twiggy Genie server:', safeMsg);
      process.exit(1);
    });
}
