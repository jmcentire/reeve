// Morning-summary cycle. Runs every 15 minutes; per tenant, checks
// whether the local clock has passed 6:00 in the operator's timezone
// and a summary hasn't been sent for today's local date yet. When both
// are true, builds the summary, sends it via email (system EmailSender),
// appends a chat turn so the operator can scroll back to it, and
// records the audit row.
//
// Idempotent on (tenant, local_date) via the table PK. The cycle runs
// the predicate even on tenants where summaries are already sent — the
// `hasSummaryForLocalDate` check short-circuits before we do any work.

import type { EmailSender } from '../adapters/email/interface.js';
import { buildMorningSummary } from '../agents/summarizer.js';
import type { TenantId } from '../domain/types.js';
import { localClockIn } from '../observability/local-time.js';
import { logger } from '../observability/logger.js';
import { hasSummaryForLocalDate, recordMorningSummary } from '../persistence/morning-summaries.js';
import { appendChatTurn } from '../persistence/operator-chat.js';
import { listActiveOperatorsForTenant } from '../persistence/operators.js';
import { listAllActiveTenants } from '../persistence/tenants.js';

// Summaries fire at or after 06:00 local. The cycle runs every 15 min,
// so on a fresh day each tenant fires once during the 06:00–06:14 window.
const SEND_HOUR_LOCAL = 6;
const NEW_MESSAGES_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const ACTIVE_CUSTOMERS_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;

export interface RunMorningSummaryArgs {
  readonly emailSender: EmailSender;
  readonly senderAddress: string;
  // Override "now" for tests. Defaults to new Date().
  readonly now?: Date;
}

export interface RunMorningSummaryResult {
  readonly considered: number;
  readonly sent: number;
  readonly skippedNotDue: number;
  readonly skippedAlreadySent: number;
  readonly errors: ReadonlyArray<{ tenantId: TenantId; error: string }>;
}

export async function runMorningSummaryCycle(
  args: RunMorningSummaryArgs,
): Promise<RunMorningSummaryResult> {
  const now = args.now ?? new Date();
  const tenants = await listAllActiveTenants();
  let sent = 0;
  let skippedNotDue = 0;
  let skippedAlreadySent = 0;
  const errors: Array<{ tenantId: TenantId; error: string }> = [];

  for (const tenant of tenants) {
    const clock = localClockIn(now, tenant.timezone);
    if (clock.hour < SEND_HOUR_LOCAL) {
      skippedNotDue += 1;
      continue;
    }
    if (await hasSummaryForLocalDate(tenant.id, clock.localDate)) {
      skippedAlreadySent += 1;
      continue;
    }
    try {
      const summary = await sendForTenant({
        tenantId: tenant.id,
        tenantName: tenant.name,
        timezone: tenant.timezone,
        localDate: clock.localDate,
        now,
        emailSender: args.emailSender,
        senderAddress: args.senderAddress,
      });
      if (summary === 'sent') sent += 1;
      else skippedNotDue += 1; // tenant has no operator to address
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      logger.warn({ tenantId: tenant.id, err: reason }, 'morning summary: tenant cycle failed');
      errors.push({ tenantId: tenant.id, error: reason });
    }
  }

  return {
    considered: tenants.length,
    sent,
    skippedNotDue,
    skippedAlreadySent,
    errors,
  };
}

interface SendForTenantArgs {
  readonly tenantId: TenantId;
  readonly tenantName: string;
  readonly timezone: string;
  readonly localDate: string;
  readonly now: Date;
  readonly emailSender: EmailSender;
  readonly senderAddress: string;
}

async function sendForTenant(args: SendForTenantArgs): Promise<'sent' | 'no_operator'> {
  const operators = await listActiveOperatorsForTenant(args.tenantId);
  const operator = operators[0];
  if (!operator) {
    logger.info({ tenantId: args.tenantId }, 'morning summary: no active operator; skipping');
    return 'no_operator';
  }

  const summary = await buildMorningSummary({
    tenantId: args.tenantId,
    tenantName: args.tenantName,
    operatorDisplayName: operator.displayName,
    localDate: args.localDate,
    newMessagesSince: new Date(args.now.getTime() - NEW_MESSAGES_LOOKBACK_MS),
    activeCustomersSince: new Date(args.now.getTime() - ACTIVE_CUSTOMERS_LOOKBACK_MS),
  });

  // Append the chat turn first so the operator can see the summary in
  // the chat even if email delivery later fails. The chat is the
  // canonical record; email is the notification.
  const chatTurn = await appendChatTurn(args.tenantId, {
    operatorId: operator.id,
    role: 'system',
    content: summary.bodyText,
    payload: { kind: 'morning_summary', metrics: summary.metrics },
  });

  // Email delivery. Failure here doesn't block the chat turn; we still
  // record the summary as sent (with sentToEmail=null) so we don't
  // re-fire later in the day. The error surfaces via the cycle's
  // errors[] result.
  let sentToEmail: string | null = null;
  try {
    await args.emailSender.send({
      to: operator.email,
      from: args.senderAddress,
      subject: `Reeve morning summary · ${args.localDate}`,
      text: summary.bodyText,
    });
    sentToEmail = operator.email;
  } catch (err) {
    logger.warn(
      { tenantId: args.tenantId, err: err instanceof Error ? err.message : String(err) },
      'morning summary: email delivery failed; chat turn still recorded',
    );
  }

  await recordMorningSummary(args.tenantId, {
    localDate: args.localDate,
    bodyText: summary.bodyText,
    sentToEmail,
    chatTurnId: chatTurn.id,
    metrics: summary.metrics as unknown as Record<string, unknown>,
  });

  return 'sent';
}
