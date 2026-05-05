// High-level "this happened, notify" helpers. Wraps the
// publisher so call sites don't have to compose the title /
// body / link URL themselves. Add one helper per use case here;
// keeps the call sites in agents/jobs declarative.

import { actionCategoryFor } from '../domain/operator-authority.js';
import type { TenantId } from '../domain/types.js';
import type { Action } from '../persistence/actions.js';
import type { NotificationPublisher } from './publisher.js';

// Friendly labels for action_type. The publisher strings them
// into the notification title / body. Unknown types fall through
// to the snake-case literal — mildly ugly but informative.
const ACTION_TYPE_LABEL: Readonly<Record<string, string>> = {
  send_email_reply: 'email reply',
  send_sms_reply: 'SMS reply',
  send_quote: 'quote',
  send_payment_reminder: 'payment reminder',
  reply_to_dispute: 'dispute reply',
  issue_refund: 'refund',
  schedule_appointment: 'appointment',
  set_tenant_policy: 'policy change',
  propose_pricing_model: 'pricing-model proposal',
  request_appointment: 'booking request',
};

function actionTypeLabel(actionType: string): string {
  return ACTION_TYPE_LABEL[actionType] ?? actionType.replace(/_/g, ' ');
}

export interface PublishActionNeedsReviewArgs {
  readonly publisher: NotificationPublisher;
  readonly tenantId: TenantId;
  readonly action: Action;
  readonly baseUrl: string;
}

// Fires the action_needs_review notification to every active
// operator whose role can decide on this action's category.
// No-ops on non-pending actions (the hypervisor may have routed
// the action straight to ship, in which case there's no review
// to be done).
export async function publishActionNeedsReview(args: PublishActionNeedsReviewArgs): Promise<void> {
  const { publisher, tenantId, action, baseUrl } = args;
  if (action.disposition !== 'pending') return;

  const label = actionTypeLabel(action.actionType);
  const category = actionCategoryFor(action.actionType);
  const linkUrl = `${baseUrl}/operator/review-queue#action-${action.id}`;

  await publisher.publishToDeciders({
    tenantId,
    category,
    notification: {
      type: 'action_needs_review',
      title: `New ${label} needs your review`,
      body: `The ${action.proposedBy} drafted a ${label}. Open the review queue to approve, edit, or reject it.`,
      linkUrl,
      metadata: {
        action_id: action.id,
        action_type: action.actionType,
        review_class: action.reviewClass,
      },
    },
  });
}
