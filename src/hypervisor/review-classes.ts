// Review-class registry. Every action_type maps to a default review
// class; per-payload overrides (e.g., quote amount thresholds) live in
// classifier.ts on top of this baseline.
//
// The four classes from architecture.md:
//   routine     — Phase 3 ships unconditionally
//   standard    — Phase 3 ships if confidence above threshold
//   sensitive   — always queues for review
//   restricted  — never auto-ships, even in Phase 3
//
// The set of action_types here is a starting point; future sprints add
// more as new agent roles ship. Any action_type the classifier doesn't
// recognize falls back to 'sensitive' — fail-safe default.

// ReviewClass + REVIEW_CLASSES are a pure domain type; their canonical
// home is domain/review-class.ts (so persistence/ can depend on them
// without importing hypervisor/ — GAP-F-010 cycle break). Re-exported here
// so existing importers of hypervisor/review-classes keep working.
export { type ReviewClass, REVIEW_CLASSES } from '../domain/review-class.js';
import {
  type ContributionOrigin,
  FIRST_PARTY_ORIGIN,
  __test_clearContributionOrigins,
  recordContributionOrigin,
} from '../domain/contribution-origin.js';
import type { ReviewClass } from '../domain/review-class.js';

// Action types known to the hypervisor at v0. New action types add an
// entry here; classifier.ts may override based on payload contents.
export type ActionType =
  // Receptionist outputs
  | 'send_email_reply'
  | 'send_sms_reply'
  | 'send_appointment_confirmation'
  | 'send_faq_reply'
  // Scheduler
  | 'book_appointment'
  | 'reschedule_appointment'
  | 'cancel_appointment'
  // Scheduler proposes a worker stop (Home Depot, warehouse, supplier)
  // on the route between two appointments. Sensitive baseline: it
  // shifts the day's schedule and commits the worker's time even
  // though it isn't a customer booking.
  | 'propose_supply_pickup_run'
  // Pricing
  | 'send_quote'
  | 'propose_pricing_model'
  // Collections
  | 'send_payment_reminder'
  | 'issue_refund'
  | 'reply_to_dispute'
  // Operator-facing config
  | 'set_tenant_policy'
  | 'access_request'
  // Restricted
  | 'close_account'
  | 'export_data'
  | 'grant_capability'
  // Synthetic action emitted by any role when it cannot draft a useful
  // proposal. Always sensitive — by definition it needs a human.
  | 'flag_for_human_review'
  // Customer-initiated booking request from the public /book/:slug
  // surface. Distinct from book_appointment (the agent-emitted type
  // for scheduling decisions). A stranger off the public web fills
  // this in unauthenticated, so untrusted-input frame applies and
  // the default review class is sensitive — always queues, never
  // auto-ships even at Phase 3.
  | 'request_appointment'
  // GAP-F-003: project an already-created Reeve booking into the
  // tenant's connected FSM (Housecall Pro) by creating the FSM
  // customer + job. An external, irreversible vendor mutation — so it
  // must flow through the propose → hypervisor → shipper path with a
  // Signet capability gate + operation_manifest idempotency, not the
  // old fire-and-forget hook. Routine baseline: the booking it mirrors
  // was already governed (book_appointment went through review), so the
  // sync is a downstream projection that ships unconditionally at Phase
  // 3 (and queues like everything else at Phase 1).
  | 'sync_booking_to_fsm';

// Default review class for each known action type. Per-payload upgrades
// (e.g., a large quote → sensitive) layer on top in classifier.ts.
export const DEFAULT_REVIEW_CLASS: Record<ActionType, ReviewClass> = {
  send_email_reply: 'standard',
  // Inbound SMS reply class. Same default class as email — SMS is a
  // higher-cost channel for bad replies (one ill-considered text feels
  // more invasive than an ill-considered email) but Phase 1 queues
  // every action regardless, so 'standard' is a defensible v0 floor.
  // Phase 3 will tighten via per-payload classification.
  send_sms_reply: 'standard',
  send_appointment_confirmation: 'routine',
  send_faq_reply: 'routine',
  book_appointment: 'standard',
  reschedule_appointment: 'standard',
  cancel_appointment: 'standard',
  propose_supply_pickup_run: 'sensitive',
  send_quote: 'standard',
  // The advertised pricing model affects every future quote and
  // collections decision; an apprentice that learns the wrong model
  // compounds. Always queues, regardless of agent confidence.
  propose_pricing_model: 'sensitive',
  send_payment_reminder: 'standard',
  issue_refund: 'sensitive',
  reply_to_dispute: 'sensitive',
  // Policy changes affect every future action; sensitive by default
  // even though the operator is the one proposing them — the operator
  // reviews their own proposal in the queue, which is the point.
  set_tenant_policy: 'sensitive',
  access_request: 'sensitive',
  close_account: 'restricted',
  export_data: 'restricted',
  grant_capability: 'restricted',
  flag_for_human_review: 'sensitive',
  request_appointment: 'sensitive',
  // GAP-F-003: downstream projection of an already-governed booking.
  // Routine — Phase 3 ships it unconditionally; Phase 1 queues it like
  // every action.
  sync_booking_to_fsm: 'routine',
};

// Fallback for unrecognized action types. Fail-safe: if the agent
// proposes something we haven't taught the hypervisor about, treat it
// as sensitive so a human looks before it ships.
export const UNKNOWN_ACTION_REVIEW_CLASS: ReviewClass = 'sensitive';

// Plugin-contributed review-class overlay. Built-in action types live
// in DEFAULT_REVIEW_CLASS above (preserved as a Record so the union
// type stays compile-time-checked). Plugin-contributed action types
// register here at module load. defaultReviewClassFor consults both,
// preferring DEFAULT_REVIEW_CLASS for first-party (since the union
// type lookup is structurally checked) and the overlay for runtime
// extensions.
const reviewClassOverlay = new Map<string, ReviewClass>();

// Register a plugin-contributed action type's review class. Throws on a
// duplicate overlay key (GAP-4 collision guard): a later-loaded plugin
// silently overwriting an already-registered review class is
// capability-shadowing, so we fail loudly at load time instead. Mirrors
// registerProjection / registerRole / registerInboundClassifier, which
// all throw on duplicate. First-party review classes live in
// DEFAULT_REVIEW_CLASS above (checked first by defaultReviewClassFor), so
// a plugin can never shadow a first-party type; the plugin loader's
// assertPluginNamespaced also rejects bare/reserved strings before they
// reach here.
export function registerActionTypeReviewClass(
  actionType: string,
  cls: ReviewClass,
  // GAP-7: who contributed this action type. First-party (defineAction) types
  // default to first-party = all-tenant (unchanged behavior); the plugin
  // loader passes the plugin id so the type is per-tenant-gated.
  origin: ContributionOrigin = FIRST_PARTY_ORIGIN,
): void {
  if (reviewClassOverlay.has(actionType)) {
    throw new Error(
      `review-classes: review class for action type '${actionType}' already registered`,
    );
  }
  reviewClassOverlay.set(actionType, cls);
  // Record the origin AFTER the duplicate guard passes so a rejected duplicate
  // leaves no origin trace. Paired with the handler registration under the
  // same action type; actionTypeOrigin() combines the two surfaces.
  recordContributionOrigin('review-class', actionType, origin);
}

// Exported for tests that want to reset registry state. Clears the plugin
// origin records for this surface too so a test's registry reset and its
// origin reset stay in step (unrecorded resolves to first-party, so first-
// party built-ins are unaffected).
export function __test_clearReviewClassOverlay(): void {
  reviewClassOverlay.clear();
  __test_clearContributionOrigins('review-class');
}

// Single accessor used by the classifier and any future caller. Built-
// in types resolve from DEFAULT_REVIEW_CLASS; plugin-registered types
// resolve from the overlay; anything else falls back to the
// fail-safe sensitive class.
export function defaultReviewClassFor(actionType: string): ReviewClass {
  if (Object.hasOwn(DEFAULT_REVIEW_CLASS, actionType)) {
    return DEFAULT_REVIEW_CLASS[actionType as ActionType];
  }
  const overlay = reviewClassOverlay.get(actionType);
  if (overlay !== undefined) return overlay;
  return UNKNOWN_ACTION_REVIEW_CLASS;
}
