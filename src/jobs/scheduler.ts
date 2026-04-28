// Scheduled-job runtime for reeve. Currently runs the Gmail polling
// cycle every 60 seconds via pg-boss cron. Calendar polling and other
// scheduled work will land here over time.
//
// Not auto-started by the web server. Production runs this in a separate
// process (`npm run poller`) so the web and the poller scale independently
// and so a poller crash doesn't take the web down. Tests do not start it.

import PgBoss from 'pg-boss';
import { GmailInboundFetcher } from '../adapters/email/gmail-inbound.js';
import { GoogleOauthProvider } from '../adapters/oauth/google.js';
import { loadEnv } from '../config/env.js';
import { logger } from '../observability/logger.js';
import { getSignet } from '../signet/stub.js';
import { pollAllTenantsForEmail } from './poll-gmail.js';

const GMAIL_CYCLE_NAME = 'reeve.poll-gmail-all-tenants';
const GMAIL_CRON = '* * * * *'; // every minute

let boss: PgBoss | undefined;

export interface StartSchedulerOptions {
  // Override the cron expression (tests). Default: every minute.
  readonly gmailCron?: string;
}

export async function startScheduler(options: StartSchedulerOptions = {}): Promise<void> {
  if (boss) {
    logger.warn('scheduler already started; ignoring duplicate start');
    return;
  }
  const env = loadEnv();
  if (!env.GCP_REEVE_OAUTH_CLIENT_ID || !env.GCP_REEVE_OAUTH_CLIENT_SECRET) {
    logger.info('GCP OAuth not configured; scheduler not starting');
    return;
  }

  const fetcher = new GmailInboundFetcher({
    signet: getSignet(),
    googleOauthProvider: new GoogleOauthProvider({
      clientId: env.GCP_REEVE_OAUTH_CLIENT_ID,
      clientSecret: env.GCP_REEVE_OAUTH_CLIENT_SECRET,
    }),
  });

  boss = new PgBoss(env.DATABASE_URL);
  boss.on('error', (err) => {
    logger.error({ err }, 'pg-boss error');
  });
  await boss.start();

  await boss.work(GMAIL_CYCLE_NAME, async () => {
    const start = Date.now();
    try {
      const result = await pollAllTenantsForEmail({ fetcher });
      logger.info(
        {
          ...result,
          duration_ms: Date.now() - start,
        },
        'gmail poll cycle complete',
      );
    } catch (err) {
      logger.error({ err }, 'gmail poll cycle failed at the top level');
      throw err; // pg-boss will mark this run as failed
    }
  });

  await boss.schedule(GMAIL_CYCLE_NAME, options.gmailCron ?? GMAIL_CRON);
  logger.info({ cron: options.gmailCron ?? GMAIL_CRON }, 'scheduler started; gmail polling armed');
}

export async function stopScheduler(): Promise<void> {
  if (!boss) return;
  try {
    await boss.stop({ graceful: true });
  } finally {
    boss = undefined;
  }
}
