// Standalone poller entry point. Runs in its own process, separate from
// the web server, so each can fail and scale independently. Boots the
// pg-boss-driven scheduler, traps SIGINT/SIGTERM, and shuts down
// gracefully.

import { startScheduler, stopScheduler } from '../jobs/scheduler.js';
import { logger } from '../observability/logger.js';

async function main(): Promise<void> {
  await startScheduler();
  logger.info('poller running');

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'poller received shutdown signal');
    await stopScheduler();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await new Promise<void>(() => {
    // Keep the standalone poller alive after the scheduler is armed.
  });
}

void main().catch((err) => {
  logger.error({ err }, 'poller failed at startup');
  process.exit(1);
});
