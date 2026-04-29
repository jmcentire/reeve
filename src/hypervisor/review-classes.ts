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

export type ReviewClass = 'routine' | 'standard' | 'sensitive' | 'restricted';

export const REVIEW_CLASSES: readonly ReviewClass[] = [
  'routine',
  'standard',
  'sensitive',
  'restricted',
] as const;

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
  // Pricing
  | 'send_quote'
  | 'propose_pricing_model'
  // Collections
  | 'send_payment_reminder'
  | 'issue_refund'
  | 'reply_to_dispute'
  // Operator-facing config
  | 'set_tenant_policy'
  // Restricted
  | 'close_account'
  | 'export_data'
  | 'grant_capability'
  // Synthetic action emitted by any role when it cannot draft a useful
  // proposal. Always sensitive — by definition it needs a human.
  | 'flag_for_human_review';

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
  close_account: 'restricted',
  export_data: 'restricted',
  grant_capability: 'restricted',
  flag_for_human_review: 'sensitive',
};

// Fallback for unrecognized action types. Fail-safe: if the agent
// proposes something we haven't taught the hypervisor about, treat it
// as sensitive so a human looks before it ships.
export const UNKNOWN_ACTION_REVIEW_CLASS: ReviewClass = 'sensitive';
