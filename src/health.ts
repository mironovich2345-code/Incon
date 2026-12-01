import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Db } from './db.js';

export function createHealthServer(db: Db, extra?: (req: IncomingMessage, res: ServerResponse) => boolean | Promise<boolean>): Server {
  return createServer(async (req, res) => {
    try {
      if (await extra?.(req, res)) return;
      if (req.url === '/health' || req.url === '/healthz') {
        try {
          await db.query('SELECT 1');
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 'ok' }));
        } catch {
          res.writeHead(503, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 'db_unavailable' }));
        }
        return;
      }
      res.writeHead(404).end();
    } catch { if (!res.headersSent) res.writeHead(500).end(); }
  });
}
