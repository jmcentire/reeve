// Notification publisher: takes a (tenantId, operatorId, notification)
// or a (tenantId, predicate, notification) and fans out across the
// operator's enabled channels.
//
// In slice #3 we wire two channels:
//   - in_app: writes a row to operator_notifications. The dashboard
//     bell + the inbox page read it.
//   - email: renders + sends via the configured EmailSender.
//
// SMS + push are reserved in the schema and types so wiring them
// later doesn't move the world. For now the publisher just records
// "channel disabled" if a preference is enabled but the deliverer
// isn't built yet — fail-soft so a misconfigured pref never breaks
// the publish.
//
// Errors per-channel are logged but don't abort the other channels.
// The in_app row writes first so the operator's inbox is always up
// to date even if email delivery fails.

import type { EmailSender } from '../adapters/email/interface.js';
import type { ActionCategory } from '../domain/operator-authority.js';
import { canDecideOnCategory } from '../domain/operator-authority.js';
import type { Operator, OperatorId, TenantId } from '../domain/types.js';
import { logger } from '../observability/logger.js';
import { effectivePreferenceFor } from '../persistence/operator-notification-prefs.js';
import { insertOperatorNotification } from '../persistence/operator-notifications.js';
import { listActiveOperatorsForTenant } from '../persistence/operators.js';
import { renderNotificationEmail } from './render.js';
import type { NotificationChannel } from './types.js';
// NotificationPayload's canonical home is ./types.ts (GAP-F-010 cycle
// break); re-exported here so existing importers of publisher.ts are
// unaffected.
export type { NotificationPayload } from './types.js';
import type { NotificationPayload } from './types.js';

export interface PublishToOperatorArgs {
  readonly tenantId: TenantId;
  readonly operator: Operator;
  readonly notification: NotificationPayload;
}

export interface PublishToDecidersArgs {
  readonly tenantId: TenantId;
  readonly category: ActionCategory;
  readonly notification: NotificationPayload;
  // When set, suppresses delivery to this operator (e.g., the
  // proposer of an action shouldn't get notified to review their
  // own draft). For Phase 1 the receptionist is the only proposer
  // so this stays null in production today; tests use it.
  readonly excludeOperatorId?: OperatorId | null;
}

export interface NotificationPublisher {
  publishToOperator(args: PublishToOperatorArgs): Promise<void>;
  publishToDeciders(args: PublishToDecidersArgs): Promise<void>;
}

export interface NotificationPublisherDeps {
  readonly emailSender: EmailSender;
  readonly senderAddress: string;
}

export function createNotificationPublisher(
  deps: NotificationPublisherDeps,
): NotificationPublisher {
  return new DefaultNotificationPublisher(deps);
}

// Noop publisher — used by tests that don't care about the
// notification side effect, and as the safe default when the env
// is missing a Resend key. The publish methods return immediately;
// callers that depend on at-least-one-channel-fired guarantees
// must inject a real publisher.
export const NOOP_NOTIFICATION_PUBLISHER: NotificationPublisher = {
  async publishToOperator() {
    /* noop */
  },
  async publishToDeciders() {
    /* noop */
  },
};

class DefaultNotificationPublisher implements NotificationPublisher {
  readonly #deps: NotificationPublisherDeps;

  constructor(deps: NotificationPublisherDeps) {
    this.#deps = deps;
  }

  async publishToOperator(args: PublishToOperatorArgs): Promise<void> {
    await this.fanout(args.tenantId, args.operator, args.notification);
  }

  async publishToDeciders(args: PublishToDecidersArgs): Promise<void> {
    const operators = await listActiveOperatorsForTenant(args.tenantId);
    const targets = operators.filter((op) => {
      if (args.excludeOperatorId && op.id === args.excludeOperatorId) return false;
      return canDecideOnCategory(op.role, args.category);
    });
    for (const op of targets) {
      try {
        await this.fanout(args.tenantId, op, args.notification);
      } catch (err) {
        // Per-recipient failures don't stop other recipients.
        // fanout itself catches per-channel errors; this guards
        // against an unexpected pref-lookup error.
        logger.warn(
          {
            tenantId: args.tenantId,
            operatorId: op.id,
            type: args.notification.type,
            err: err instanceof Error ? err.message : String(err),
          },
          'notification fanout failed for one operator; continuing',
        );
      }
    }
  }

  async fanout(
    tenantId: TenantId,
    operator: Operator,
    notification: NotificationPayload,
  ): Promise<void> {
    const channelEnabled: Record<NotificationChannel, boolean> = {
      in_app: await effectivePreferenceFor(tenantId, operator.id, notification.type, 'in_app'),
      email: await effectivePreferenceFor(tenantId, operator.id, notification.type, 'email'),
      sms: await effectivePreferenceFor(tenantId, operator.id, notification.type, 'sms'),
      push: await effectivePreferenceFor(tenantId, operator.id, notification.type, 'push'),
    };

    const delivered: NotificationChannel[] = [];

    if (channelEnabled.email) {
      const ok = await this.deliverEmail(operator, notification);
      if (ok) delivered.push('email');
    }
    // sms / push channels are no-ops for now — the deliverers come
    // online in a follow-up. Logging on every miss would be noisy,
    // so we just don't include them in delivered_channels.

    // in_app last so the inbox row records WHICH siblings actually
    // shipped — important for the audit / trust-but-verify view in
    // the operator's settings page.
    if (channelEnabled.in_app) {
      try {
        await insertOperatorNotification(tenantId, {
          operatorId: operator.id,
          notificationType: notification.type,
          title: notification.title,
          body: notification.body,
          linkUrl: notification.linkUrl ?? null,
          metadata: notification.metadata ?? {},
          deliveredChannels: delivered,
        });
        delivered.push('in_app');
      } catch (err) {
        logger.error(
          {
            tenantId,
            operatorId: operator.id,
            type: notification.type,
            err: err instanceof Error ? err.message : String(err),
          },
          'notification in_app delivery failed',
        );
      }
    }
  }

  async deliverEmail(operator: Operator, notification: NotificationPayload): Promise<boolean> {
    try {
      const rendered = renderNotificationEmail(operator.displayName, notification);
      await this.#deps.emailSender.send({
        from: this.#deps.senderAddress,
        to: operator.email,
        subject: rendered.subject,
        text: rendered.text,
        html: rendered.html,
      });
      return true;
    } catch (err) {
      logger.error(
        {
          operatorId: operator.id,
          type: notification.type,
          err: err instanceof Error ? err.message : String(err),
        },
        'notification email delivery failed',
      );
      return false;
    }
  }
}
