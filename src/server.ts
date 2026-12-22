import http from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { getDb } from './db/database.js';
import { seedDatabase } from './db/seed.js';
import { AuthError, requireUser } from './auth/service.js';
import { handleAuthRequest, sendJson } from './auth/routes.js';
import { handleCommerceRequest } from './routes/commerce.js';
import { handleMcpHttpRequest } from './mcp/server.js';

function applyCorsHeaders(res: http.ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, Accept, Mcp-Session-Id'
  );
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
}

export function createTwiggyServer(customDb?: DatabaseSync): http.Server {
  const db = customDb ?? getDb();
  const rCount = (db.prepare('SELECT COUNT(*) AS c FROM restaurants').get() as { c: number }).c;
  if (rCount === 0) {
    seedDatabase(db);
  }

  return http.createServer((req, res) => {
    applyCorsHeaders(res);

    const method = (req.method ?? 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1');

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

      if (await handleAuthRequest(db, req, res, url.pathname)) return;
      if (await handleCommerceRequest(db, req, res, url)) return;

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
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const port = Number(process.env.PORT ?? 3000);
  const server = createTwiggyServer();
  server.listen(port, () => {
    console.log(`Twiggy Genie server listening on http://127.0.0.1:${port} (MCP at /mcp)`);
  });
}
