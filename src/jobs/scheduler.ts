// Scheduled-job runtime for reeve. Runs Gmail polling, Google Calendar
// polling, and the outbound action shipper via pg-boss cron — each in
// their own job so one slow vendor cannot starve the others.
//
// Not auto-started by the web server. Production runs this in a separate
// process (`npm run poller`) so the web and the poller scale independently
// and so a poller crash doesn't take the web down. Tests do not start it.

import PgBoss from 'pg-boss';
import { GoogleCalendarFetcher } from '../adapters/calendar/google.js';
import { GmailInboundFetcher } from '../adapters/email/gmail-inbound.js';
import { GmailTenantSender } from '../adapters/email/gmail-outbound.js';
import { GoogleOauthProvider } from '../adapters/oauth/google.js';
import { loadEnv } from '../config/env.js';
import { logger } from '../observability/logger.js';
import { getSignet } from '../signet/stub.js';
import { shipOutboundActions } from './outbound-action.js';
import { pollAllTenantsForCalendar } from './poll-calendar.js';
import { pollAllTenantsForEmail } from './poll-gmail.js';

const GMAIL_CYCLE_NAME = 'reeve.poll-gmail-all-tenants';
const CALENDAR_CYCLE_NAME = 'reeve.poll-calendar-all-tenants';
const OUTBOUND_CYCLE_NAME = 'reeve.ship-outbound-actions';
const DEFAULT_CRON = '* * * * *'; // every minute

let boss: PgBoss | undefined;

export interface StartSchedulerOptions {
  // Override the gmail cron (tests). Default: every minute.
  readonly gmailCron?: string;
  // Override the calendar cron (tests). Default: every minute.
  readonly calendarCron?: string;
  // Override the outbound cron (tests). Default: every minute.
  readonly outboundCron?: string;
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

  const oauthProvider = new GoogleOauthProvider({
    clientId: env.GCP_REEVE_OAUTH_CLIENT_ID,
    clientSecret: env.GCP_REEVE_OAUTH_CLIENT_SECRET,
  });
  const signet = getSignet();
  const gmailFetcher = new GmailInboundFetcher({ signet, googleOauthProvider: oauthProvider });
  const calendarFetcher = new GoogleCalendarFetcher({ signet, googleOauthProvider: oauthProvider });
  const gmailSender = new GmailTenantSender({ signet, googleOauthProvider: oauthProvider });

  boss = new PgBoss(env.DATABASE_URL);
  boss.on('error', (err) => {
    logger.error({ err }, 'pg-boss error');
  });
  await boss.start();

  await boss.work(GMAIL_CYCLE_NAME, async () => {
    const start = Date.now();
    try {
      const result = await pollAllTenantsForEmail({ fetcher: gmailFetcher });
      logger.info({ ...result, duration_ms: Date.now() - start }, 'gmail poll cycle complete');
    } catch (err) {
      logger.error({ err }, 'gmail poll cycle failed at the top level');
      throw err;
    }
  });

  await boss.work(CALENDAR_CYCLE_NAME, async () => {
    const start = Date.now();
    try {
      const result = await pollAllTenantsForCalendar({ fetcher: calendarFetcher });
      logger.info({ ...result, duration_ms: Date.now() - start }, 'calendar poll cycle complete');
    } catch (err) {
      logger.error({ err }, 'calendar poll cycle failed at the top level');
      throw err;
    }
  });

  await boss.work(OUTBOUND_CYCLE_NAME, async () => {
    const start = Date.now();
    try {
      const result = await shipOutboundActions({ emailSender: gmailSender });
      logger.info(
        { ...result, duration_ms: Date.now() - start },
        'outbound shipper cycle complete',
      );
    } catch (err) {
      logger.error({ err }, 'outbound shipper cycle failed at the top level');
      throw err;
    }
  });

  const gmailCron = options.gmailCron ?? DEFAULT_CRON;
  const calendarCron = options.calendarCron ?? DEFAULT_CRON;
  const outboundCron = options.outboundCron ?? DEFAULT_CRON;
  await boss.schedule(GMAIL_CYCLE_NAME, gmailCron);
  await boss.schedule(CALENDAR_CYCLE_NAME, calendarCron);
  await boss.schedule(OUTBOUND_CYCLE_NAME, outboundCron);
  logger.info(
    { gmailCron, calendarCron, outboundCron },
    'scheduler started; gmail polling, calendar polling, and outbound shipper armed',
  );
}

export async function stopScheduler(): Promise<void> {
  if (!boss) return;
  try {
    await boss.stop({ graceful: true });
  } finally {
    boss = undefined;
  }
}
