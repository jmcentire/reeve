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
import type { EmailSender } from '../adapters/email/interface.js';
import { ResendEmailSender } from '../adapters/email/resend.js';
import { AnthropicTransport } from '../adapters/llm/anthropic.js';
import { GoogleOauthProvider } from '../adapters/oauth/google.js';
import {
  configureAlarmHeartbeatFromEnv,
  configureAlarmPagerFromEnv,
  configureAlarmTaintClientFromEnv,
  registerDefaultAlarms,
  runAllAlarmsOnce,
} from '../alarms/index.js';
import { loadEnv } from '../config/env.js';
// Software-factory demo substrate (plan 06, Phase 3): the TTL reaper cron. jobs/
// may import factory/ (jobs → factory is allowed); teardown.ts imports only
// persistence, so scheduler → teardown forms no cycle back into jobs.
import { reapExpiredDemos } from '../factory/demo/teardown.js';
import {
  type NotificationPublisher,
  createNotificationPublisher,
} from '../notifications/publisher.js';
import { logger } from '../observability/logger.js';
import { reconcileStaleOperations } from '../observability/operations/index.js';
import { installStackAdapters } from '../observability/stack-adapters.js';
import { getSignet } from '../signet/stub.js';
import { reconcileAllActiveTenantsSecurityState } from './credential-health.js';
import { draftPendingMessages } from './draft-inbound.js';
import { runMorningSummaryCycle } from './morning-summary.js';
import { registerOutboundShipReconciler, shipOutboundActions } from './outbound-action.js';
import { pollAllTenantsForCalendar } from './poll-calendar.js';
import { pollAllTenantsForEmail } from './poll-gmail.js';
import {
  PRICING_BOOTSTRAP_QUEUE,
  type PricingBootstrapJobData,
  runPricingBootstrapJob,
} from './pricing-bootstrap-from-onboarding.js';
import { reconcileBookingFsmSync } from './reconcile-booking-sync.js';
import { shipEventsToChronicler } from './ship-to-chronicler.js';
import { attestEventsToTessera } from './ship-to-tessera.js';
import { verifyAllTenantChains } from './verify-event-chains.js';

const GMAIL_CYCLE_NAME = 'reeve.poll-gmail-all-tenants';
const CALENDAR_CYCLE_NAME = 'reeve.poll-calendar-all-tenants';
const OUTBOUND_CYCLE_NAME = 'reeve.ship-outbound-actions';
const DRAFT_CYCLE_NAME = 'reeve.draft-pending-messages';
const MORNING_SUMMARY_CYCLE_NAME = 'reeve.morning-summary';
const CHRONICLER_SHIP_CYCLE_NAME = 'reeve.ship-to-chronicler';
const TESSERA_ATTEST_CYCLE_NAME = 'reeve.attest-to-tessera';
const TESSERA_ATTEST_CRON = '*/5 * * * *'; // every 5 minutes
// GAP-F-014: reconcile stranded intent/in_flight operation_manifest rows.
const RECONCILE_CYCLE_NAME = 'reeve.reconcile-stale-operations';
const RECONCILE_CRON = '*/2 * * * *'; // every 2 minutes
// Reconcile rows whose updated_at is older than this. Must exceed the
// longest legitimate in-flight window (a slow vendor call) so we never
// reconcile a row that an owner is still actively working.
const RECONCILE_OLDER_THAN_MS = 5 * 60_000; // 5 minutes
// GAP-F-011: verify each tenant's audit hash chain on a cron and alarm
// on tamper.
const CHAIN_VERIFY_CYCLE_NAME = 'reeve.verify-event-chains';
const CHAIN_VERIFY_CRON = '*/30 * * * *'; // every 30 minutes
// Honest security_state (kindex 69d1858ffdd1): reconcile each tenant's
// security_state from observed Signet credential presence on a cron, so a
// revoked send credential surfaces as keys_missing without waiting for the next
// send (which F-001 blocks anyway).
const CREDENTIAL_HEALTH_CYCLE_NAME = 'reeve.reconcile-credential-health';
const CREDENTIAL_HEALTH_CRON = '*/30 * * * *'; // every 30 minutes
// GAP-F-003 durability (kindex 40a3718ecc1e): re-propose booking->HCP syncs the
// shipper's best-effort proposeFsmSyncAction failed to create.
const BOOKING_SYNC_CYCLE_NAME = 'reeve.reconcile-booking-fsm-sync';
const BOOKING_SYNC_CRON = '*/5 * * * *'; // every 5 minutes
const ALARM_CYCLE_NAME = 'reeve.run-alarms';
// Software-factory demo reaper (plan 06, Phase 3): guarantees no demo outlives
// its TTL even if the user never returns. Every 15 minutes.
const FACTORY_DEMO_REAP_CYCLE_NAME = 'reeve.factory-demo-reaper';
const FACTORY_DEMO_REAP_CRON = '*/15 * * * *';
const DEFAULT_CRON = '* * * * *'; // every minute
// Morning summary fires at the top of each quarter hour. Tenant-local
// 6 AM lands in the 06:00–06:14 window for everyone, regardless of
// timezone, because we evaluate the predicate per tenant.
const MORNING_SUMMARY_CRON = '*/15 * * * *';

let boss: PgBoss | undefined;

async function ensureQueue(name: string): Promise<void> {
  if (!boss) throw new Error('scheduler boss is not started');
  await boss.createQueue(name);
}

export interface StartSchedulerOptions {
  // Override the gmail cron (tests). Default: every minute.
  readonly gmailCron?: string;
  // Override the calendar cron (tests). Default: every minute.
  readonly calendarCron?: string;
  // Override the outbound cron (tests). Default: every minute.
  readonly outboundCron?: string;
  // Override the chronicler-shipper cron (tests). Default: every minute.
  readonly chroniclerShipCron?: string;
  // Override the draft cron (tests). Default: every minute.
  readonly draftCron?: string;
  // Override the morning-summary cron (tests). Default: every 15 minutes.
  readonly morningSummaryCron?: string;
  // GAP-F-014: override the reconcile cron (tests). Default: every 2 min.
  readonly reconcileCron?: string;
  // GAP-F-011: override the chain-verify cron (tests). Default: every 30 min.
  readonly chainVerifyCron?: string;
  // Honest security_state: override the credential-health reconcile cron
  // (tests). Default: every 30 min.
  readonly credentialHealthCron?: string;
  // GAP-F-003: override the booking-FSM-sync reconcile cron (tests).
  readonly bookingSyncCron?: string;
  // Override the alarm-evaluation cron (tests). Default: every minute.
  readonly alarmCron?: string;
  // Software-factory demo reaper cron (tests). Default: every 15 min.
  readonly factoryDemoReapCron?: string;
}

export async function startScheduler(options: StartSchedulerOptions = {}): Promise<void> {
  if (boss) {
    logger.warn('scheduler already started; ignoring duplicate start');
    return;
  }
  const env = loadEnv();
  const morningEmailSender: EmailSender = env.RESEND_REEVE_API_KEY
    ? new ResendEmailSender({
        apiKey: env.RESEND_REEVE_API_KEY,
        defaultFrom: env.REEVE_MAGIC_LINK_FROM,
      })
    : {
        async send() {
          /* noop in dev when RESEND_REEVE_API_KEY is unset */
        },
      };
  const hasGoogleOauth = Boolean(
    env.GCP_REEVE_OAUTH_CLIENT_ID && env.GCP_REEVE_OAUTH_CLIENT_SECRET,
  );
  const hasAnthropic = Boolean(env.ANTHROPIC_API_KEY);

  // The poller owns active alarm evaluation. It must wire the same durable
  // Witness store and external page delivery that web startup uses — plus
  // the dead-man heartbeat, so a dead scheduler pages via the external
  // monitor when its pings stop.
  installStackAdapters();
  configureAlarmPagerFromEnv();
  configureAlarmTaintClientFromEnv();
  configureAlarmHeartbeatFromEnv();
  registerDefaultAlarms();

  boss = new PgBoss(env.DATABASE_URL);
  boss.on('error', (err) => {
    logger.error({ err }, 'pg-boss error');
  });
  await boss.start();

  if (hasGoogleOauth) {
    await ensureQueue(GMAIL_CYCLE_NAME);
    await ensureQueue(CALENDAR_CYCLE_NAME);
    await ensureQueue(OUTBOUND_CYCLE_NAME);

    const oauthProvider = new GoogleOauthProvider({
      clientId: env.GCP_REEVE_OAUTH_CLIENT_ID ?? '',
      clientSecret: env.GCP_REEVE_OAUTH_CLIENT_SECRET ?? '',
    });
    const signet = getSignet();
    const gmailFetcher = new GmailInboundFetcher({ signet, googleOauthProvider: oauthProvider });
    const calendarFetcher = new GoogleCalendarFetcher({
      signet,
      googleOauthProvider: oauthProvider,
    });
    const gmailSender = new GmailTenantSender({ signet, googleOauthProvider: oauthProvider });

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
        const result = await shipOutboundActions({ emailSender: gmailSender, signet });
        logger.info(
          { ...result, duration_ms: Date.now() - start },
          'outbound shipper cycle complete',
        );
      } catch (err) {
        logger.error({ err }, 'outbound shipper cycle failed at the top level');
        throw err;
      }
    });

    // GAP-F-014: wire the reconciler's re-ship path with the SAME senders
    // the OUTBOUND_CYCLE uses, so a reconciled (not_started) ship runs
    // through the same gate chain + idempotency key — no double-send, no
    // gate bypass. Only available when google oauth is configured (that's
    // when gmailSender exists); without it the ship op's reconcile
    // execute() refuses to re-ship, which is the safe default.
    registerOutboundShipReconciler({ emailSender: gmailSender, signet });
  } else {
    logger.info('GCP OAuth not configured; google scheduler cycles disabled');
  }

  if (hasAnthropic) {
    await ensureQueue(DRAFT_CYCLE_NAME);
    await ensureQueue(PRICING_BOOTSTRAP_QUEUE);

    const agentTransport = new AnthropicTransport({ apiKey: env.ANTHROPIC_API_KEY ?? '' });
    // The same EmailSender feeds operator notifications. Whenever the
    // draft cycle queues an action for review, the publisher fans out
    // an action_needs_review notification (in_app + email per the
    // operator's preferences).
    const notifications: NotificationPublisher = createNotificationPublisher({
      emailSender: morningEmailSender,
      senderAddress: env.REEVE_MAGIC_LINK_FROM,
    });
    const baseUrl = env.REEVE_BASE_URL;

    await boss.work(DRAFT_CYCLE_NAME, async () => {
      const start = Date.now();
      try {
        const result = await draftPendingMessages({
          transport: agentTransport,
          notifications,
          baseUrl,
        });
        logger.info({ ...result, duration_ms: Date.now() - start }, 'draft cycle complete');
      } catch (err) {
        logger.error({ err }, 'draft cycle failed at the top level');
        throw err;
      }
    });

    // Pricing-bootstrap-from-onboarding is event-triggered (not cron):
    // the onboarder enqueues it when an operator gives a website at
    // step 3. pg-boss handles retry on transient failure.
    await boss.work<PricingBootstrapJobData>(PRICING_BOOTSTRAP_QUEUE, async (jobs) => {
      for (const job of jobs) {
        const start = Date.now();
        try {
          await runPricingBootstrapJob({ transport: agentTransport, data: job.data });
          logger.info(
            { tenantId: job.data.tenantId, duration_ms: Date.now() - start },
            'pricing-bootstrap-from-onboarding job complete',
          );
        } catch (err) {
          logger.error(
            { err: err instanceof Error ? err.message : String(err), tenantId: job.data.tenantId },
            'pricing-bootstrap-from-onboarding job failed; pg-boss will retry per the configured limit',
          );
          throw err;
        }
      }
    });
  } else {
    logger.info('ANTHROPIC_API_KEY not configured; agent scheduler cycles disabled');
  }

  await ensureQueue(MORNING_SUMMARY_CYCLE_NAME);
  await ensureQueue(CHRONICLER_SHIP_CYCLE_NAME);
  await ensureQueue(TESSERA_ATTEST_CYCLE_NAME);
  await ensureQueue(RECONCILE_CYCLE_NAME);
  await ensureQueue(CHAIN_VERIFY_CYCLE_NAME);
  await ensureQueue(CREDENTIAL_HEALTH_CYCLE_NAME);
  await ensureQueue(BOOKING_SYNC_CYCLE_NAME);
  await ensureQueue(ALARM_CYCLE_NAME);
  await ensureQueue(FACTORY_DEMO_REAP_CYCLE_NAME);

  await boss.work(MORNING_SUMMARY_CYCLE_NAME, async () => {
    const start = Date.now();
    try {
      const result = await runMorningSummaryCycle({
        emailSender: morningEmailSender,
        senderAddress: env.REEVE_MAGIC_LINK_FROM,
      });
      logger.info({ ...result, duration_ms: Date.now() - start }, 'morning summary cycle complete');
    } catch (err) {
      logger.error({ err }, 'morning summary cycle failed at the top level');
      throw err;
    }
  });

  // Chronicler shipper: every 60s, batch un-shipped events to the
  // canonical Chronicler webhook. No-ops when CHRONICLER_HTTP_URL is
  // unset; resumes when configured.
  await boss.work(CHRONICLER_SHIP_CYCLE_NAME, async () => {
    try {
      const result = await shipEventsToChronicler();
      if (result.attempted > 0) {
        logger.info({ ...result }, 'chronicler-shipper.cycle_complete');
      }
    } catch (err) {
      logger.error({ err }, 'chronicler-shipper cycle failed');
      throw err;
    }
  });

  // Tessera attestation: every 5 minutes, sign the next batch of
  // un-attested events with Ed25519 and persist a receipt. No-ops
  // when TESSERA_SIGNING_KEY_PRIVATE_PEM is unset.
  await boss.work(TESSERA_ATTEST_CYCLE_NAME, async () => {
    try {
      const result = await attestEventsToTessera();
      if (result.status === 'attested') {
        logger.info({ ...result }, 'tessera.cycle_complete');
      }
    } catch (err) {
      logger.error({ err }, 'tessera-attest cycle failed');
      throw err;
    }
  });

  // GAP-F-014: reconcile stranded intent/in_flight operation_manifest rows.
  // Drains rows whose owner died mid-operation (crash between the vendor
  // call and the local commit) using each op kind's registered recovery
  // strategy. The ship + provision kinds are check_then_retry: a probe
  // decides done / not_started / quarantine, so a stranded row safely
  // completes or retries WITHOUT a double side effect.
  await boss.work(RECONCILE_CYCLE_NAME, async () => {
    const start = Date.now();
    try {
      const reports = await reconcileStaleOperations({ olderThanMs: RECONCILE_OLDER_THAN_MS });
      if (reports.length > 0) {
        logger.info(
          { reconciled: reports.length, duration_ms: Date.now() - start },
          'reconcile cycle complete',
        );
      }
    } catch (err) {
      logger.error({ err }, 'reconcile cycle failed at the top level');
      throw err;
    }
  });

  // GAP-F-011: verify every tenant's audit hash chain. Emits an immutable
  // audit event + structured error log on any tamper finding.
  await boss.work(CHAIN_VERIFY_CYCLE_NAME, async () => {
    const start = Date.now();
    try {
      const result = await verifyAllTenantChains();
      if (result.tamperedCount > 0 || result.errored > 0) {
        logger.warn(
          { ...result, reports: undefined, duration_ms: Date.now() - start },
          'chain-verify cycle found tampered or unverifiable chains',
        );
      } else {
        logger.info(
          {
            tenantsChecked: result.tenantsChecked,
            duration_ms: Date.now() - start,
          },
          'chain-verify cycle complete',
        );
      }
    } catch (err) {
      logger.error({ err }, 'chain-verify cycle failed at the top level');
      throw err;
    }
  });

  // Honest security_state (kindex 69d1858ffdd1): reconcile every active tenant's
  // security_state from observed Signet credential presence. Records keys_missing
  // when a required send credential is absent; preserves a manual 'suspended'.
  // The per-send F-001 preflight remains the live gate.
  await boss.work(CREDENTIAL_HEALTH_CYCLE_NAME, async () => {
    const start = Date.now();
    try {
      const result = await reconcileAllActiveTenantsSecurityState();
      if (result.changed > 0 || result.failed > 0) {
        logger.info(
          { ...result, duration_ms: Date.now() - start },
          'credential-health reconcile cycle complete',
        );
      }
    } catch (err) {
      logger.error({ err }, 'credential-health reconcile cycle failed at the top level');
      throw err;
    }
  });

  // GAP-F-003 durability: re-propose booking->HCP syncs the shipper's
  // best-effort path failed to create; alert on bookings stuck unsynced.
  await boss.work(BOOKING_SYNC_CYCLE_NAME, async () => {
    const start = Date.now();
    try {
      const result = await reconcileBookingFsmSync();
      if (result.reproposed > 0 || result.stuck > 0 || result.failed > 0) {
        logger.info(
          { ...result, duration_ms: Date.now() - start },
          'booking-fsm-sync reconcile cycle complete',
        );
      }
    } catch (err) {
      logger.error({ err }, 'booking-fsm-sync reconcile cycle failed at the top level');
      throw err;
    }
  });

  await boss.work(ALARM_CYCLE_NAME, async () => {
    const reports = await runAllAlarmsOnce();
    const notable = reports.filter(
      (report) =>
        report.outcome === 'fired' ||
        report.outcome === 'delivery_retried' ||
        report.outcome === 'dispatch_failed',
    );
    if (notable.length > 0) {
      logger.warn({ reports: notable }, 'alarm cycle produced notable outcomes');
    }
  });

  // Software-factory demo reaper (plan 06, Phase 3): tear down every demo past
  // its TTL, so no ephemeral demo tenant outlives its expiry even if the user
  // never returns. A per-demo failure is logged + counted, never fatal.
  await boss.work(FACTORY_DEMO_REAP_CYCLE_NAME, async () => {
    const start = Date.now();
    try {
      const report = await reapExpiredDemos();
      if (report.tornDown > 0 || report.failed > 0) {
        logger.info(
          { ...report, duration_ms: Date.now() - start },
          'factory-demo reaper cycle complete',
        );
      }
    } catch (err) {
      logger.error({ err }, 'factory-demo reaper cycle failed at the top level');
      throw err;
    }
  });

  const gmailCron = options.gmailCron ?? DEFAULT_CRON;
  const calendarCron = options.calendarCron ?? DEFAULT_CRON;
  const outboundCron = options.outboundCron ?? DEFAULT_CRON;
  const draftCron = options.draftCron ?? DEFAULT_CRON;
  const morningSummaryCron = options.morningSummaryCron ?? MORNING_SUMMARY_CRON;
  const chroniclerShipCron = options.chroniclerShipCron ?? DEFAULT_CRON;
  const reconcileCron = options.reconcileCron ?? RECONCILE_CRON;
  const chainVerifyCron = options.chainVerifyCron ?? CHAIN_VERIFY_CRON;
  const credentialHealthCron = options.credentialHealthCron ?? CREDENTIAL_HEALTH_CRON;
  const bookingSyncCron = options.bookingSyncCron ?? BOOKING_SYNC_CRON;
  const alarmCron = options.alarmCron ?? DEFAULT_CRON;
  const factoryDemoReapCron = options.factoryDemoReapCron ?? FACTORY_DEMO_REAP_CRON;
  if (hasGoogleOauth) {
    await boss.schedule(GMAIL_CYCLE_NAME, gmailCron);
    await boss.schedule(CALENDAR_CYCLE_NAME, calendarCron);
    await boss.schedule(OUTBOUND_CYCLE_NAME, outboundCron);
  }
  if (hasAnthropic) {
    await boss.schedule(DRAFT_CYCLE_NAME, draftCron);
  }
  await boss.schedule(MORNING_SUMMARY_CYCLE_NAME, morningSummaryCron);
  await boss.schedule(CHRONICLER_SHIP_CYCLE_NAME, chroniclerShipCron);
  await boss.schedule(TESSERA_ATTEST_CYCLE_NAME, TESSERA_ATTEST_CRON);
  await boss.schedule(RECONCILE_CYCLE_NAME, reconcileCron);
  await boss.schedule(CHAIN_VERIFY_CYCLE_NAME, chainVerifyCron);
  await boss.schedule(CREDENTIAL_HEALTH_CYCLE_NAME, credentialHealthCron);
  await boss.schedule(BOOKING_SYNC_CYCLE_NAME, bookingSyncCron);
  await boss.schedule(ALARM_CYCLE_NAME, alarmCron);
  await boss.schedule(FACTORY_DEMO_REAP_CYCLE_NAME, factoryDemoReapCron);

  // GAP-F-014: also reconcile ONCE on startup. A crash that left
  // in_flight rows shouldn't wait a full cron interval for recovery; the
  // first thing a freshly-booted poller does is drain whatever the dead
  // process stranded. Best-effort — a failure here is logged but does not
  // block scheduler startup (the cron will retry).
  reconcileStaleOperations({ olderThanMs: RECONCILE_OLDER_THAN_MS })
    .then((reports) => {
      if (reports.length > 0) {
        logger.info(
          { reconciled: reports.length },
          'startup reconcile drained stranded operations',
        );
      }
    })
    .catch((err) => {
      logger.error({ err }, 'startup reconcile failed (non-fatal; cron will retry)');
    });

  logger.info(
    {
      gmailCron,
      calendarCron,
      outboundCron,
      draftCron,
      morningSummaryCron,
      chroniclerShipCron,
      tesseraAttestCron: TESSERA_ATTEST_CRON,
      reconcileCron,
      chainVerifyCron,
      alarmCron,
      googleCyclesArmed: hasGoogleOauth,
      agentCyclesArmed: hasAnthropic,
    },
    'scheduler started',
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
