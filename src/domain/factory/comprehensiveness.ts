// The codified comprehensiveness gate (plan 06, Phase 1 — the KEY piece).
//
// A REGISTRY of PURE predicates over the STRUCTURED submission fields. The
// gate decides `comprehensive` vs `needs_info` DETERMINISTICALLY from the
// presence + substance of discrete fields — never by parsing prose, never by
// an LLM (CLAUDE.md hard rule: "the comprehensiveness GATE is codified rules
// in domain/, NEVER an LLM/prompt"). This module is pure domain: it imports
// only the shared factory value-types and no vendor SDK, no I/O.
//
// INJECTION-RESISTANCE (proven in tests/unit/factory/comprehensiveness.test.ts):
// each rule reads exactly ONE structured field and asks a STRUCTURAL question
// — "is this field present and substantive?" — never a SEMANTIC one ("does it
// say the right thing?"). There is no rule that scans content for a keyword
// like "comprehensive", so no crafted field CONTENT can flip the verdict:
//   * an empty-of-substance field fails its rule no matter what injection text
//     appears in OTHER fields (content elsewhere can't satisfy a missing field);
//   * a field full of prompt-injection text that is nonetheless SUBSTANTIVE
//     satisfies its presence rule (as it should — we judge structural
//     completeness, not semantics); the real additive-only / safety
//     enforcement is mechanical and lives downstream (Phase 0 path guard,
//     Signet, RLS), not in prose judgement here.
//
// The registry shape mirrors src/hypervisor/policies.ts: a Map keyed by rule
// id, registerComprehensivenessRule to add, __test_clear / list for tests.

import type { FactoryGap, FactorySubmissionKind } from './types.js';

// The structured input the gate operates on. Free of any free-text `body`:
// the gate reads these discrete fields, which is what makes it
// injection-resistant. Each field is null when the user left it empty.
export interface ComprehensivenessFields {
  readonly kind: FactorySubmissionKind;
  readonly problemStatement: string | null;
  readonly acceptanceCriteria: string | null;
  readonly affectedSurface: string | null;
  readonly concreteExample: string | null;
  readonly additiveScope: string | null;
}

export type ComprehensivenessVerdict = 'comprehensive' | 'needs_info';

export interface ComprehensivenessResult {
  readonly verdict: ComprehensivenessVerdict;
  readonly gaps: readonly FactoryGap[];
}

// A rule is a pure function of the structured fields returning a gap (the
// field is missing/insubstantial) or null (present-and-substantive).
export type ComprehensivenessRule = (fields: ComprehensivenessFields) => FactoryGap | null;

// ---------------------------------------------------------------------------
// Substance helper — the STRUCTURAL substance test every rule shares.
// ---------------------------------------------------------------------------

interface SubstanceSpec {
  // Minimum non-whitespace length after trimming.
  readonly minChars: number;
  // Minimum count of word-like tokens (runs of letters/digits). Guards against
  // a long string of punctuation or a single mashed token passing on length.
  readonly minTokens: number;
}

// Present-and-substantive iff the value is a string with at least `minChars`
// of trimmed content AND at least `minTokens` word-like tokens. This is a
// STRUCTURAL test (length + token count), never a semantic/keyword one — the
// property that makes the whole gate injection-resistant. A malicious payload
// can only pass by BEING substantive text in the right field, which is
// exactly the completeness the rule requires.
export function isSubstantive(value: string | null | undefined, spec: SubstanceSpec): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length < spec.minChars) return false;
  const tokens = trimmed.match(/[\p{L}\p{N}]+/gu);
  return (tokens?.length ?? 0) >= spec.minTokens;
}

// ---------------------------------------------------------------------------
// Registry (mirrors policies.ts).
// ---------------------------------------------------------------------------

const rules = new Map<string, ComprehensivenessRule>();

// Register a rule under its id. Throws on a duplicate id (collision guard,
// same posture as registerPolicyRule): a silent overwrite would drop a gate,
// so we fail loudly at registration.
export function registerComprehensivenessRule(id: string, rule: ComprehensivenessRule): void {
  if (rules.has(id)) {
    throw new Error(`comprehensiveness: rule '${id}' already registered`);
  }
  rules.set(id, rule);
}

// Clear the registry. Test-only — a test that clears MUST restore
// (__test_resetToStarterRules) so it does not contaminate sibling test files
// that share the process (vitest isolate:false).
export function __test_clearComprehensivenessRules(): void {
  rules.clear();
}

// Clear + re-seed the starter set. Test-only restore path.
export function __test_resetToStarterRules(): void {
  rules.clear();
  seedStarterComprehensivenessRules();
}

// The registered rule ids, in evaluation (insertion) order.
export function listComprehensivenessRules(): readonly string[] {
  return [...rules.keys()];
}

// Evaluate every registered rule over the fields. Deterministic: gaps come out
// in rule-registration order, and the verdict is `comprehensive` iff no rule
// fired. Same input -> same verdict, independent of any LLM.
export function evaluateComprehensiveness(
  fields: ComprehensivenessFields,
): ComprehensivenessResult {
  const gaps: FactoryGap[] = [];
  for (const rule of rules.values()) {
    const gap = rule(fields);
    if (gap) gaps.push(gap);
  }
  return { verdict: gaps.length === 0 ? 'comprehensive' : 'needs_info', gaps };
}

// ---------------------------------------------------------------------------
// Starter rule set (plan 06 Phase 1). Flagged to Jeremy as REFINABLE — this
// is a codified seed, not a final policy; the whole point of the registry is
// that rules are added/tuned without changing the engine.
// ---------------------------------------------------------------------------

function hasProblemStatementRule(fields: ComprehensivenessFields): FactoryGap | null {
  if (isSubstantive(fields.problemStatement, { minChars: 16, minTokens: 4 })) return null;
  return {
    ruleId: 'has-problem-statement',
    detail:
      'State the problem being solved: what is wrong or missing today, and for whom. A few concrete sentences, not a title.',
  };
}

function hasAcceptanceCriteriaRule(fields: ComprehensivenessFields): FactoryGap | null {
  if (isSubstantive(fields.acceptanceCriteria, { minChars: 16, minTokens: 4 })) return null;
  return {
    ruleId: 'has-acceptance-criteria',
    detail:
      'Describe how we will know it is done: the observable conditions that must hold for this to be accepted.',
  };
}

function namesAffectedSurfaceRule(fields: ComprehensivenessFields): FactoryGap | null {
  // A surface name can be short ("intake UI", "review queue"), so the bar is a
  // present, non-trivial token — not a paragraph.
  if (isSubstantive(fields.affectedSurface, { minChars: 3, minTokens: 1 })) return null;
  return {
    ruleId: 'names-affected-surface',
    detail:
      'Name the surface this touches (a screen, endpoint, job, or module) so the change can be scoped.',
  };
}

function hasConcreteExampleRule(fields: ComprehensivenessFields): FactoryGap | null {
  // Kind-appropriate: a BUG needs a concrete reproduction, held to a higher
  // bar than a spec/feature illustration. This uses `kind` STRUCTURALLY (a
  // threshold lookup), not by parsing content — still injection-resistant.
  const spec =
    fields.kind === 'bug' ? { minChars: 24, minTokens: 6 } : { minChars: 16, minTokens: 4 };
  if (isSubstantive(fields.concreteExample, spec)) return null;
  return {
    ruleId: 'has-concrete-example',
    detail:
      fields.kind === 'bug'
        ? 'Give concrete reproduction steps and the actual vs expected behavior.'
        : 'Give a concrete example of the desired behavior (a specific scenario, not a generality).',
  };
}

function scopeIsAdditiveExpressibleRule(fields: ComprehensivenessFields): FactoryGap | null {
  // Requires the user to ARTICULATE additive scope. Note: this rule checks
  // that scope is EXPRESSED, not that the change is truly additive — the
  // mechanical additive-only guarantee is Phase 0's check-additive-only path
  // guard, not a prose check here (an honest limit, flagged to Jeremy).
  if (isSubstantive(fields.additiveScope, { minChars: 12, minTokens: 3 })) return null;
  return {
    ruleId: 'scope-is-additive-expressible',
    detail:
      'Express the scope as an additive change: what is ADDED (new module/fields/UI), touching no existing core behavior.',
  };
}

// Seed the starter rules. Called once at module load and by the test restore
// path. Idempotent by construction (clears first is the caller's job in the
// test path; at module load the registry is empty).
export function seedStarterComprehensivenessRules(): void {
  registerComprehensivenessRule('has-problem-statement', hasProblemStatementRule);
  registerComprehensivenessRule('has-acceptance-criteria', hasAcceptanceCriteriaRule);
  registerComprehensivenessRule('names-affected-surface', namesAffectedSurfaceRule);
  registerComprehensivenessRule('has-concrete-example', hasConcreteExampleRule);
  registerComprehensivenessRule('scope-is-additive-expressible', scopeIsAdditiveExpressibleRule);
}

seedStarterComprehensivenessRules();
