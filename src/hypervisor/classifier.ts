// Action classifier. Looks up the default review class for an
// action_type and applies any payload-driven overrides (e.g., a
// "send_quote" with amount > $5,000 escalates from standard to sensitive).
//
// Each override rule is a pure function on (actionType, payload). Order
// matters: the *first* matching rule wins, and rules can only escalate
// (never downgrade). That keeps the classifier monotonically safer —
// adding a new override never makes an action ship more easily.

import {
  type ActionType,
  DEFAULT_REVIEW_CLASS,
  type ReviewClass,
  UNKNOWN_ACTION_REVIEW_CLASS,
} from './review-classes.js';

const QUOTE_SENSITIVE_THRESHOLD_CENTS = 500_000; // $5,000

interface ClassifyArgs {
  readonly actionType: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export function classifyAction(args: ClassifyArgs): ReviewClass {
  const baseline = baselineReviewClass(args.actionType);

  // Payload-driven escalations. Each rule may bump the class up the
  // strictness ladder (routine → standard → sensitive → restricted).
  const rules: ((args: ClassifyArgs) => ReviewClass | null)[] = [
    largeQuoteRule,
    refundLargerThanZeroRule,
  ];

  let final = baseline;
  for (const rule of rules) {
    const escalated = rule(args);
    if (escalated && rank(escalated) > rank(final)) {
      final = escalated;
    }
  }
  return final;
}

function baselineReviewClass(actionType: string): ReviewClass {
  if (Object.hasOwn(DEFAULT_REVIEW_CLASS, actionType)) {
    return DEFAULT_REVIEW_CLASS[actionType as ActionType];
  }
  return UNKNOWN_ACTION_REVIEW_CLASS;
}

// Quotes >= $5,000 are sensitive. Below that, the default 'standard'
// applies. The amount lives at payload.amountCents (set by the pricing
// agent); missing or non-numeric values are treated as zero (the
// baseline class wins).
function largeQuoteRule(args: ClassifyArgs): ReviewClass | null {
  if (args.actionType !== 'send_quote') return null;
  const amount = readNumber(args.payload.amountCents);
  if (amount !== null && amount >= QUOTE_SENSITIVE_THRESHOLD_CENTS) {
    return 'sensitive';
  }
  return null;
}

// Any non-zero refund is already 'sensitive' from the baseline, but
// this rule pins down the contract for future variants of the action
// type (e.g., "refund_request" vs "issue_refund"): if the payload is
// asking to move money back, queue it.
function refundLargerThanZeroRule(args: ClassifyArgs): ReviewClass | null {
  if (args.actionType !== 'issue_refund') return null;
  const amount = readNumber(args.payload.amountCents);
  if (amount !== null && amount > 0) {
    return 'sensitive';
  }
  return null;
}

function readNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
}

function rank(c: ReviewClass): number {
  switch (c) {
    case 'routine':
      return 0;
    case 'standard':
      return 1;
    case 'sensitive':
      return 2;
    case 'restricted':
      return 3;
  }
}
