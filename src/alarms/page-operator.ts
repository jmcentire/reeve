// Durable operator paging for alarm actions.
//
// The alarm_state row supplies a stable UUID per firing. That UUID is both the
// Witness decision id and the provider idempotency root, so a retry after a
// crash cannot create another decision or duplicate the external page.

import { getStore } from '@stack/witness';
import type { Decision } from '@stack/witness';
import type { EmailSender } from '../adapters/email/interface.js';
import { logger } from '../observability/logger.js';

export const ALARM_PAGE_WITNESS_KIND = 'reeve.alarm.page';
export const ALARM_PAGE_WITNESS_ROLE = 'reeve_platform_admin';

export type AlarmPageRequest = {
  readonly operationId: string;
  readonly alarmId: string;
  readonly description: string;
  readonly value: number;
  readonly detail?: string;
};

export interface AlarmPager {
  page(request: AlarmPageRequest): Promise<void>;
}

export type EmailAlarmPagerConfig = {
  readonly emailSender: EmailSender;
  readonly recipients: readonly string[];
  readonly senderAddress: string;
  readonly baseUrl: string;
};

let configuredAlarmPager: AlarmPager | null = null;

export function setAlarmPager(pager: AlarmPager | null): void {
  configuredAlarmPager = pager;
}

export function __test_resetAlarmPager(): void {
  configuredAlarmPager = null;
}

export async function pageOperator(request: AlarmPageRequest): Promise<void> {
  if (!configuredAlarmPager) {
    throw new Error(
      'alarms: page-operator has no configured pager; set RESEND_REEVE_API_KEY and REEVE_PLATFORM_ADMIN_EMAILS',
    );
  }
  await configuredAlarmPager.page(request);
}

export function createEmailAlarmPager(config: EmailAlarmPagerConfig): AlarmPager {
  const recipients = normalizeRecipients(config.recipients);
  if (recipients.length === 0) {
    throw new Error('alarms: page-operator requires at least one recipient');
  }
  const inboxUrl = new URL('/operator/witness', config.baseUrl).toString();

  return {
    async page(request): Promise<void> {
      await ensureAlarmWitnessDecision(request);
      const subject = `Reeve P1 alarm: ${request.alarmId}`;
      const text = [
        `Alarm: ${request.alarmId}`,
        `Description: ${request.description}`,
        `Observed value: ${request.value}`,
        ...(request.detail ? [`Detail: ${request.detail}`] : []),
        '',
        `Acknowledge and investigate: ${inboxUrl}`,
        `Delivery operation: ${request.operationId}`,
      ].join('\n');

      for (const recipient of recipients) {
        await config.emailSender.send({
          to: recipient,
          from: config.senderAddress,
          subject,
          text,
          idempotencyKey: `${request.operationId}:${recipient}`,
        });
      }

      logger.warn(
        {
          alarmId: request.alarmId,
          operationId: request.operationId,
          recipients,
        },
        'alarms.page_operator.delivered',
      );
    },
  };
}

async function ensureAlarmWitnessDecision(request: AlarmPageRequest): Promise<void> {
  const store = getStore();
  const existing = await store.get(request.operationId);
  if (existing) return;

  const now = Date.now();
  const decision: Decision = {
    id: request.operationId,
    kind: ALARM_PAGE_WITNESS_KIND,
    input: {
      operation_id: request.operationId,
      alarm_id: request.alarmId,
      description: request.description,
      observed_value: request.value,
      ...(request.detail ? { detail: request.detail } : {}),
    },
    responseShape: {
      type: 'object',
      properties: {
        decision: { const: 'approved' },
        acknowledgement: { const: true },
      },
      required: ['decision', 'acknowledgement'],
    },
    authorizedRoles: [ALARM_PAGE_WITNESS_ROLE],
    surfaces: ['email', 'inbox'],
    requiresTwoPerson: false,
    contextHash: null,
    timeoutAt: now + 5 * 60_000,
    firstOperator: null,
    firstAt: null,
    firstRationale: null,
    firstAnswer: null,
    secondOperator: null,
    secondAt: null,
    secondRationale: null,
    secondAnswer: null,
    status: 'open',
    closedReason: null,
    createdAt: now,
    closedAt: null,
  };

  try {
    await store.insert(decision);
  } catch (err) {
    // A concurrent retry can win the insert. Confirm the deterministic id
    // exists before treating the duplicate as harmless.
    const raced = await store.get(request.operationId);
    if (raced) return;
    throw err;
  }
}

function normalizeRecipients(recipients: readonly string[]): readonly string[] {
  return Array.from(
    new Set(recipients.map((recipient) => recipient.trim().toLowerCase()).filter(Boolean)),
  );
}
