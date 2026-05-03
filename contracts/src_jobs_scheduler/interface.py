# === Job Scheduler (src_jobs_scheduler) v1 ===
#  Dependencies: pg-boss, ../adapters/calendar/google, ../adapters/email/gmail-inbound, ../adapters/email/gmail-outbound, ../adapters/email/interface, ../adapters/email/resend, ../adapters/llm/anthropic, ../adapters/oauth/google, ../config/env, ../observability/logger, ../signet/stub, ./draft-inbound, ./morning-summary, ./outbound-action, ./poll-calendar, ./poll-gmail, ./pricing-bootstrap-from-onboarding
# Scheduled-job runtime for reeve using pg-boss. Orchestrates periodic polling of Gmail and Google Calendar, outbound action shipping, message drafting, morning summaries, and event-driven pricing bootstrap jobs. Each job runs in isolation to prevent vendor latency from starving other cycles. Designed to run as a separate process from the web server for independent scaling and fault isolation.

# Module invariants:
#   - GMAIL_CYCLE_NAME = 'reeve.poll-gmail-all-tenants'
#   - CALENDAR_CYCLE_NAME = 'reeve.poll-calendar-all-tenants'
#   - OUTBOUND_CYCLE_NAME = 'reeve.ship-outbound-actions'
#   - DRAFT_CYCLE_NAME = 'reeve.draft-pending-messages'
#   - MORNING_SUMMARY_CYCLE_NAME = 'reeve.morning-summary'
#   - DEFAULT_CRON = '* * * * *' (every minute)
#   - MORNING_SUMMARY_CRON = '*/15 * * * *' (every 15 minutes)
#   - boss is either undefined or a running PgBoss instance
#   - At most one PgBoss instance per module (singleton pattern enforced by early return)
#   - Scheduler only starts if GCP_REEVE_OAUTH_CLIENT_ID, GCP_REEVE_OAUTH_CLIENT_SECRET, and ANTHROPIC_API_KEY are all set
#   - All job workers are registered before any cron schedules are created
#   - Each job cycle logs its duration_ms on completion

class StartSchedulerOptions:
    """Configuration options for overriding default cron schedules, primarily used in tests"""
    gmailCron: string = None                 # optional, Override the gmail cron (tests). Default: every minute ('* * * * *')
    calendarCron: string = None              # optional, Override the calendar cron (tests). Default: every minute ('* * * * *')
    outboundCron: string = None              # optional, Override the outbound cron (tests). Default: every minute ('* * * * *')
    draftCron: string = None                 # optional, Override the draft cron (tests). Default: every minute ('* * * * *')
    morningSummaryCron: string = None        # optional, Override the morning-summary cron (tests). Default: every 15 minutes ('*/15 * * * *')

async def startScheduler(
    options: StartSchedulerOptions = {},
) -> Promise<void>:
    """
    Initializes and starts the pg-boss scheduler with all job workers. Registers cron jobs for Gmail polling, Google Calendar polling, outbound action shipping, message drafting, and morning summaries. Also registers an event-driven worker for pricing bootstrap jobs. Returns early with a warning if already started, or silently if required environment variables are missing.

    Preconditions:
      - If scheduler is to start successfully, env.GCP_REEVE_OAUTH_CLIENT_ID must be set
      - If scheduler is to start successfully, env.GCP_REEVE_OAUTH_CLIENT_SECRET must be set
      - If scheduler is to start successfully, env.ANTHROPIC_API_KEY must be set
      - env.DATABASE_URL must be set for pg-boss connection

    Postconditions:
      - If boss was already started, logs warning and returns without changes
      - If OAuth credentials missing, logs info and returns without starting
      - If ANTHROPIC_API_KEY missing, logs info and returns without starting
      - If all preconditions met: boss is initialized and started
      - If all preconditions met: 5 cron jobs scheduled (gmail, calendar, outbound, draft, morning-summary)
      - If all preconditions met: 1 event-driven worker registered (pricing-bootstrap)
      - Module-level boss variable is set to PgBoss instance on success
      - Error event listener registered on boss instance
      - All workers registered with boss before scheduling begins

    Errors:
      - PgBossStartFailure (Error): boss.start() throws (e.g., database connection failure)
      - WorkerRegistrationFailure (Error): boss.work() throws during worker registration
      - ScheduleRegistrationFailure (Error): boss.schedule() throws during cron registration

    Side effects: Mutates module-level 'boss' variable, Calls loadEnv() to read environment variables, Creates GoogleOauthProvider instance, Calls getSignet(), Creates GmailInboundFetcher instance, Creates GoogleCalendarFetcher instance, Creates GmailTenantSender instance, Creates AnthropicTransport instance, Conditionally creates ResendEmailSender or noop EmailSender, Creates PgBoss instance connected to DATABASE_URL, Calls boss.start() - connects to PostgreSQL, Registers 6 job workers with pg-boss, Schedules 5 cron jobs with pg-boss, Logs warning if scheduler already started, Logs info if OAuth not configured, Logs info if ANTHROPIC_API_KEY not configured, Logs info when scheduler starts successfully, Logs info on each job cycle completion, Logs error on job cycle failure, Logs error on pg-boss errors via event listener
    Idempotent: no
    """
    ...

async def stopScheduler() -> Promise<void>:
    """
    Gracefully stops the pg-boss scheduler and clears the module-level boss reference. Returns immediately if scheduler is not running.

    Postconditions:
      - If boss is undefined, returns immediately without action
      - If boss is defined, calls boss.stop with graceful shutdown
      - boss module variable is always set to undefined after execution (even if stop() throws)

    Errors:
      - GracefulStopFailure (Error): boss.stop() throws during graceful shutdown
          note: boss is still set to undefined in finally block despite error

    Side effects: Calls boss.stop({ graceful: true }) if boss is defined, Sets module-level boss variable to undefined
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['StartSchedulerOptions', 'startScheduler', 'Error', 'stopScheduler']
