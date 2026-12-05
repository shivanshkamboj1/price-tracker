process.env.SERVICE_NAME ??= 'all';

import './config/runtime';

import fs from 'node:fs';
import type { Server } from 'node:http';
import path from 'node:path';
import express, { type Express } from 'express';

import { createApp } from './app';
import { connectDatabase, disconnectDatabase } from './config/db';
import { env, whatsappEnabled } from './config/env';
import { logger } from './config/logger';
import { closeRedis } from './config/redis';
import { closeQueues } from './queues';
import { startScheduler } from './scheduler/scheduler';
import { closeWhatsAppBridge } from './services/whatsapp/bridge';
import { startWhatsAppOwner } from './services/whatsapp/owner';
import { createNotificationWorker } from './workers/notificationWorker';
import { createPriceWorker } from './workers/priceWorker';
import { createVariantWorker } from './workers/variantWorker';

/**
 * All-in-one process: API, price, variant-lookup and notification workers, the WhatsApp owner,
 * the scheduler, and the built client — in one Node runtime.
 *
 * Meant for small single-host deployments (a phone running Termux) where four
 * runtimes cost more than they buy. The split entrypoints (server.ts,
 * worker.ts, scheduler.ts) are untouched and remain the way to scale out: run
 * those instead of this, never alongside it.
 *
 *   PORT       API only (default 4000) — unchanged for anything calling it directly.
 *   WEB_PORT   client + /api on one origin (default 4173), replacing `vite preview`.
 *   CLIENT_DIST  built client (default ../client/dist relative to server/).
 */

const CLIENT_DIST = process.env.CLIENT_DIST ?? path.resolve(__dirname, '../../client/dist');
const WEB_PORT = Number(process.env.WEB_PORT ?? 4173);

function isApiPath(p: string): boolean {
  return p === '/healthz' || p === '/api' || p.startsWith('/api/');
}

/** Same-origin web server: /api goes to the API app untouched, everything else is the SPA. */
function createWebApp(api: Express): Express {
  const web = express();
  web.set('trust proxy', 1);
  web.disable('x-powered-by');

  // The API app keeps its own helmet, CORS and rate limits; the SPA is not
  // subjected to the API's JSON-only CSP.
  web.use((req, res, next) => {
    if (isApiPath(req.path)) {
      api(req, res);
      return;
    }
    next();
  });

  const indexHtml = path.join(CLIENT_DIST, 'index.html');
  if (!fs.existsSync(indexHtml)) {
    logger.warn({ clientDist: CLIENT_DIST }, 'client build not found; web port serves /api only');
    return web;
  }

  // Vite's hashed assets never change. A missing one is a 404, not index.html.
  web.use(
    '/assets',
    express.static(path.join(CLIENT_DIST, 'assets'), { immutable: true, maxAge: '1y' }),
    (_req, res) => {
      res.sendStatus(404);
    },
  );
  web.use(express.static(CLIENT_DIST, { index: false }));

  // SPA fallback for client-side routes; index.html is always revalidated.
  web.get('*', (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(indexHtml);
  });

  return web;
}

function listen(app: Express, port: number, what: string): Server {
  const server = app.listen(port, () => {
    logger.info({ port, env: env.NODE_ENV }, `${what} listening`);
  });
  server.on('error', (err) => {
    logger.fatal({ err, port }, `${what} failed to listen`);
    process.exit(1);
  });
  return server;
}

async function main(): Promise<void> {
  await connectDatabase();

  const priceWorker = createPriceWorker();
  const notificationWorker = createNotificationWorker();
  const variantWorker = createVariantWorker();
  const whatsappOwner = whatsappEnabled ? startWhatsAppOwner() : null;
  const stopScheduler = startScheduler();

  logger.info(
    { concurrency: env.WORKER_CONCURRENCY, marketplaceRpm: env.MARKETPLACE_RPM },
    'workers and scheduler started',
  );

  const api = createApp();
  const servers: Server[] = [listen(createWebApp(api), WEB_PORT, 'web')];
  if (env.PORT !== WEB_PORT) servers.push(listen(api, env.PORT, 'api'));

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down');

    for (const server of servers) server.close();
    stopScheduler();
    // `close()` waits for in-flight jobs so a restart never abandons a check.
    await Promise.allSettled([
      priceWorker.close(),
      notificationWorker.close(),
      variantWorker.close(),
    ]);
    // Closes the WhatsApp connection without unlinking it.
    await whatsappOwner?.stop();
    await Promise.allSettled([closeWhatsAppBridge(), closeQueues()]);
    await Promise.allSettled([disconnectDatabase(), closeRedis()]);
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => {
    logger.error({ err: reason }, 'unhandled promise rejection');
  });
}

main().catch((err) => {
  logger.fatal({ err }, 'failed to start');
  process.exit(1);
});
