import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { loadEnv } from '../config/env.js';
import { logger } from '../observability/logger.js';

const env = loadEnv();

export const app = new Hono();

app.get('/health', (c) =>
  c.json({
    status: 'ok',
    version: process.env.npm_package_version ?? '0.0.0',
    env: env.NODE_ENV,
  }),
);

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = env.PORT;
  serve({ fetch: app.fetch, port }, (info) => {
    logger.info({ port: info.port }, 'reeve listening');
  });
}
