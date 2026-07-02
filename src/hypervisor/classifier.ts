// Action classifier. Looks up the default review class for an
// action_type and applies any payload-driven or proposer-driven overrides
// (e.g., a "send_quote" with amount > $5,000 escalates from standard to
// sensitive; an apprentice's proposal escalates one rung above what a
// journeyman would earn for the same action).
//
// Each override rule is a pure function. Order matters: the *first*
// matching rule wins, and rules can only escalate (never downgrade).
// That keeps the classifier monotonically safer — adding a new override
// never makes an action ship more easily.

import {
  type ContributionOrigin,
  FIRST_PARTY_ORIGIN,
  __test_clearContributionOrigins,
  recordContributionOrigin,
} from '../domain/contribution-origin.js';
import type { OperatorRole } from '../domain/types.js';
import { type ReviewClass, defaultReviewClassFor } from './review-classes.js';

const QUOTE_SENSITIVE_THRESHOLD_CENTS = 500_000; // $5,000

export interface ClassifyArgs {
  readonly actionType: string;
  readonly payload: Readonly<Record<string, unknown>>;
  // Role of the operator who proposed this action. Optional because some
  // proposals originate from agent-only flows (no human proposer); those
  // skip role-based escalation. When set, an apprentice proposer bumps
  // the review class up the strictness ladder.
  readonly proposerRole?: OperatorRole;
}

// A payload-driven escalation rule: given the action, return the review
// class it should escalate TO, or null to abstain. Rules may only RAISE the
// class (see classifyAction's rank check) — they can never lower it.
export type EscalationRule = (args: ClassifyArgs) => ReviewClass | null;

// First-party escalation rules. Kept STATIC (not registered) so they are
// immune to the vitest isolate:false clear-trap: a test that clears the
// registry (registered plugin rules) must never drop the first-party
// escalations. classifyAction iterates these THEN the registry, preserving
// escalate-only rank semantics for both.
const firstPartyEscalationRules: readonly EscalationRule[] = [
  largeQuoteRule,
  refundLargerThanZeroRule,
];

// Registry for additive (plugin / feature-factory) escalation rules. Keyed
// by a namespaced id, collision-guarded consistent with the P0 low-level
// registries: a duplicate id THROWS rather than silently overwriting an
// existing escalation. Namespacing of plugin ids is enforced at the loader
// (assertPluginNamespaced) when the escalationRules manifest contribution is
// wired; the registry itself only guarantees no silent collision.
const escalationRules = new Map<string, EscalationRule>();

// Register an additive escalation rule. Rules registered here run AFTER the
// first-party rules in classifyAction and, like them, may only raise the
// review class. Throws on a duplicate id (capability-shadowing guard).
export function registerEscalationRule(
  id: string,
  rule: EscalationRule,
  // GAP-7: origin of the rule. First-party (defineAction) rules default to
  // first-party = all-tenant; a future plugin loader passes the plugin id.
  // Recorded for the deferred per-tenant escalation-scoping follow-up
  // (classifyAction is not yet wired — see the residual note). Escalation is
  // raise-only (monotonically safer), so applying a plugin escalation to a
  // tenant that has not enabled it can only over-restrict, never fail open.
  origin: ContributionOrigin = FIRST_PARTY_ORIGIN,
): void {
  if (escalationRules.has(id)) {
    throw new Error(`classifier: escalation rule '${id}' already registered`);
  }
  escalationRules.set(id, rule);
  recordContributionOrigin('escalation-rule', id, origin);
}

// Test-only: drop registered (non-first-party) escalation rules. The
// first-party rules are static and unaffected — clearing is always safe.
export function __test_clearEscalationRules(): void {
  escalationRules.clear();
  __test_clearContributionOrigins('escalation-rule');
}

export function classifyAction(args: ClassifyArgs): ReviewClass {
  const baseline = baselineReviewClass(args.actionType);

  // Payload-driven escalations. Each rule may bump the class up the
  // strictness ladder (routine → standard → sensitive → restricted).
  // First-party static rules run first, then registered rules; every rule
  // is escalate-only (rank guard below), so order affects nothing but which
  // matching rule is credited — the final class is the max rank reached.
  let final = baseline;
  for (const rule of firstPartyEscalationRules) {
    const escalated = rule(args);
    if (escalated && rank(escalated) > rank(final)) {
      final = escalated;
    }
  }
  for (const rule of escalationRules.values()) {
    const escalated = rule(args);
    if (escalated && rank(escalated) > rank(final)) {
      final = escalated;
    }
  }

  // Proposer-role escalation. Applied after payload rules so an
  // apprentice proposing a $10k quote escalates from sensitive → restricted
  // (not from standard → sensitive then payload pulls it to sensitive).
  if (args.proposerRole) {
    const escalated = applyProposerRoleEscalation(args.proposerRole, final);
    if (rank(escalated) > rank(final)) final = escalated;
  }

  return final;
}

// Apprentice escalation: a proposal by an apprentice queues one rung
// stricter than the same proposal by a journeyman or owner. Capped at
// 'restricted'.
export function applyProposerRoleEscalation(
  role: OperatorRole,
  baseline: ReviewClass,
): ReviewClass {
  if (role !== 'apprentice') return baseline;
  switch (baseline) {
    case 'routine':
      return 'standard';
    case 'standard':
      return 'sensitive';
    case 'sensitive':
      return 'restricted';
    case 'restricted':
      return 'restricted';
  }
}

function baselineReviewClass(actionType: string): ReviewClass {
  return defaultReviewClassFor(actionType);
}

// Quotes >= $5,000 are sensitive. Below that, the default 'standard'
// applies. The amount lives at payload.amountCents (set by the pricing
// agent). A genuinely ABSENT amount (undefined/null) leaves the baseline in
// place. But a PRESENT-but-non-numeric amount — e.g. the JSON string "7000"
// — is the dangerous case (SEQ11 cc0d60cac354): readNumber alone treated it
// as absent, so a stringified >$5,000 quote stayed 'standard' and could
// auto-ship. Such an amount now escalates to 'sensitive' outright, because
// we cannot rule out that it represents a large quote.
function largeQuoteRule(args: ClassifyArgs): ReviewClass | null {
  if (args.actionType !== 'send_quote') return null;
  const raw = args.payload.amountCents;
  if (presentButUnparseable(raw)) return 'sensitive';
  const amount = readNumber(raw);
  if (amount !== null && amount >= QUOTE_SENSITIVE_THRESHOLD_CENTS) {
    return 'sensitive';
  }
  return null;
}

// Any non-zero refund is already 'sensitive' from the baseline, but
// this rule pins down the contract for future variants of the action
// type (e.g., "refund_request" vs "issue_refund"): if the payload is
// asking to move money back, queue it. A present-but-non-numeric amount is
// treated as the dangerous case (SEQ11) and escalates rather than being
// read as absent.
function refundLargerThanZeroRule(args: ClassifyArgs): ReviewClass | null {
  if (args.actionType !== 'issue_refund') return null;
  const raw = args.payload.amountCents;
  if (presentButUnparseable(raw)) return 'sensitive';
  const amount = readNumber(raw);
  if (amount !== null && amount > 0) {
    return 'sensitive';
  }
  return null;
}

function readNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
}

// SEQ11 fail-open guard (mirrors policies.ts). A payload value that is
// PRESENT (not undefined / not null) but is NOT a finite number — a JSON
// string "7000", a boolean, an object, NaN. readNumber maps all of these to
// null, indistinguishable from absent; this helper flags the present-but-
// non-numeric case so the caller escalates instead of silently passing it
// through as the baseline class.
function presentButUnparseable(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  return typeof value !== 'number' || !Number.isFinite(value);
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
