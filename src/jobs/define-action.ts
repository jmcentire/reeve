// defineAction() — the first-party feature factory (Phase 4, gap 1).
//
// Before this factory, adding ONE new first-party action type forced edits
// across five closed structures spread over four files:
//   - the `ActionType` union + exhaustive `DEFAULT_REVIEW_CLASS` Record
//       (src/hypervisor/review-classes.ts)
//   - the category `ReadonlySet`s behind actionCategoryFor
//       (src/domain/operator-authority.ts)
//   - the first-party escalation array (src/hypervisor/classifier.ts)
//   - the outbound handler registration (src/jobs/outbound-action.ts)
//   - (for a configurable brake) a policy rule (src/hypervisor/policies.ts)
//
// The registration PRIMITIVES for all of those already exist and are
// collision-guarded (P0–P3): registerActionTypeReviewClass (overlay),
// registerActionCategory (overlay), registerActionHandler,
// registerEscalationRule, and the role-catalog. What was missing was a single
// entry point that fans out over them atomically from ONE spec so the
// enforcement facets can never drift from the catalog metadata. defineAction
// is that entry point: a NEW first-party action type is now a new module plus
// a defineAction(...) call, touching ZERO of the five core files.
//
// Why this lives in jobs/ and not domain/ or hypervisor/ (as the plan
// tentatively suggested): the fan-out must runtime-import registerActionHandler
// (jobs/outbound-action) AND registerActionTypeReviewClass / registerEscalationRule
// (hypervisor) AND registerActionCategory (domain). Only the jobs/ layer may
// runtime-import all three under the module-dependency rules — agents/ and
// hypervisor/ cannot reach jobs/, and domain/ must stay pure. jobs/ is the
// integration layer where the outbound handlers already register, so it is the
// natural and depcruise-legal home for the wiring factory.
//
// The `ActionType` union + `DEFAULT_REVIEW_CLASS` Record are deliberately KEPT
// as-is: they remain a compile-time autocomplete aid and the parity anchor for
// the EXISTING first-party types. A defineAction'd type needs neither — it is
// resolved entirely through the overlays: defaultReviewClassFor consults
// DEFAULT_REVIEW_CLASS, then the overlay, then the fail-safe UNKNOWN class, so a
// type registered into the overlay resolves without a Record entry;
// actionCategoryFor is symmetric (static first-party map → overlay →
// fail-closed 'unclassified').

import {
  type ActionCategory,
  UNCLASSIFIED_ACTION_CATEGORY,
  actionCategoryFor,
  registerActionCategory,
} from '../domain/operator-authority.js';
import {
  type ActionDispatch,
  type CatalogActionHookSpec,
  type CatalogActionSpec,
  type CatalogReviewClass,
  hasCatalogAction,
  registerCatalogAction,
} from '../domain/role-catalog.js';
import { type EscalationRule, registerEscalationRule } from '../hypervisor/classifier.js';
import {
  DEFAULT_REVIEW_CLASS,
  registerActionTypeReviewClass,
} from '../hypervisor/review-classes.js';
import { type ActionHandler, hasActionHandler, registerActionHandler } from './outbound-action.js';

// A single additive escalation rule contributed by a feature. `id` is the
// collision-guarded key in the classifier's escalation registry; first-party
// features use a stable descriptive id ('large_deposit_quote'), plugins use a
// namespaced one ('acme.foo/…').
export interface DefineActionEscalation {
  readonly id: string;
  readonly rule: EscalationRule;
}

// The one spec that drives the whole fan-out. Every enforcement facet and the
// catalog entry are derived from these fields, so they cannot fall out of sync.
export interface DefineActionSpec {
  // The action_type string used everywhere: the actions table, the classifier,
  // the review-class + category resolution, and the outbound handler registry.
  // First-party features use a bare string ('publish_status_page'); namespacing
  // is the PLUGIN loader's concern (assertPluginNamespaced), not this
  // first-party factory's — so bare strings are intentionally allowed here.
  readonly type: string;
  // Baseline review class → registered into the review-class overlay AND
  // written to the catalog entry from this single field (guarantees parity).
  readonly reviewClass: CatalogReviewClass;
  // Authorization category → registered into the category overlay AND written
  // to the catalog entry. REQUIRED so a first-party author must consciously
  // classify the action; a money-moving action must be 'financial', never left
  // to the fail-closed default by accident. (Runtime defense-in-depth: if a
  // caller bypasses the type and omits it, no overlay entry is written and the
  // action fails closed to 'unclassified' / owner-only — see below.)
  readonly category: ActionCategory;
  // Where the side effect runs. 'shipper' → the outbound shipper picks the
  // action up and runs `handler`. 'on_decide' → applied at decide-time from the
  // review-queue route; it gets NO shipper handler (and the catalog parity test
  // asserts exactly that).
  readonly dispatch: ActionDispatch;
  // Outbound handler. REQUIRED when dispatch === 'shipper'; must be ABSENT for
  // 'on_decide' (passing one is a misconfiguration and throws).
  readonly handler?: ActionHandler;
  // Optional payload/proposer escalation rules. Each may only RAISE the review
  // class (the classifier enforces escalate-only). Collision-guarded by id.
  readonly escalationRules?: readonly DefineActionEscalation[];
  // Agent-facing catalog metadata (mirrors CatalogActionSpec's tool fields).
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly hooks?: readonly CatalogActionHookSpec[];
}

// Typed error for a rejected definition — a duplicate/reserved type, a
// shipper action with no handler, or an on_decide action handed a handler.
// Distinguishable so a boot-time misconfiguration surfaces as a clear,
// catchable failure rather than a bare Error.
export class DefineActionError extends Error {
  constructor(
    readonly actionType: string,
    reason: string,
  ) {
    super(`defineAction('${actionType}'): ${reason}`);
    this.name = 'DefineActionError';
  }
}

// Register a first-party action's review class, category, outbound handler,
// escalation rules, and catalog entry in one atomic, collision-guarded
// fan-out. Returns the CatalogActionSpec it registered so a role module may
// also embed it in its own `actions` for role-scoped UI.
//
// Atomicity: the pre-flight below rejects every collision it can DETECT
// through a public predicate BEFORE mutating any registry, so the common
// re-definition / reserved-type cases are all-or-nothing (nothing is
// registered). The fan-out then registers category FIRST, so any residual
// mid-fan-out failure (an escalation-id duplicate, or a review-class-overlay
// entry left by a prior crashed defineAction — neither of which is
// pre-flightable via a public predicate) leaves a category footprint that a
// re-run's pre-flight detects, OR fails loudly at boot. There is no path to a
// SILENT partial registration in production: every guard throws.
export function defineAction(spec: DefineActionSpec): CatalogActionSpec {
  const { type } = spec;

  // ── Pre-flight (no registry mutation yet) ──────────────────────────────
  if (spec.dispatch === 'shipper' && !spec.handler) {
    throw new DefineActionError(type, "dispatch 'shipper' requires a handler");
  }
  if (spec.dispatch === 'on_decide' && spec.handler) {
    throw new DefineActionError(
      type,
      "dispatch 'on_decide' applies at decide-time and must not carry a shipper handler",
    );
  }
  // Reserved: an existing first-party review-class type (in the Record) may not
  // be redefined — defineAction is for NEW types.
  if (Object.hasOwn(DEFAULT_REVIEW_CLASS, type)) {
    throw new DefineActionError(
      type,
      'is already a first-party action type (in DEFAULT_REVIEW_CLASS); defineAction adds NEW types only',
    );
  }
  // Category already claimed (first-party static map OR a prior overlay
  // registration): actionCategoryFor returns anything other than the
  // fail-closed 'unclassified' default only when the type is already known.
  if (actionCategoryFor(type) !== UNCLASSIFIED_ACTION_CATEGORY) {
    throw new DefineActionError(
      type,
      `category is already registered as '${actionCategoryFor(type)}'`,
    );
  }
  if (spec.dispatch === 'shipper' && hasActionHandler(type)) {
    throw new DefineActionError(type, 'an outbound handler is already registered');
  }
  if (hasCatalogAction(type)) {
    throw new DefineActionError(type, 'a catalog action is already registered');
  }

  // ── Fan-out ────────────────────────────────────────────────────────────
  // Category first: it is the reliable footprint a re-run pre-flights against.
  // Defense-in-depth: only register a category when one is actually provided;
  // an omitted category (untyped caller) is left to resolve to the fail-closed
  // 'unclassified' (owner-only), matching the plugin loader's conservative
  // posture for a category-less contribution.
  if (spec.category !== undefined) {
    registerActionCategory(type, spec.category);
  }
  registerActionTypeReviewClass(type, spec.reviewClass);
  if (spec.dispatch === 'shipper' && spec.handler) {
    registerActionHandler(type, spec.handler);
  }
  if (spec.escalationRules) {
    for (const escalation of spec.escalationRules) {
      registerEscalationRule(escalation.id, escalation.rule);
    }
  }

  const catalogSpec: CatalogActionSpec = {
    kind: 'action',
    type: spec.type,
    reviewClass: spec.reviewClass,
    // The catalog's category reflects the RESOLVED category, so it stays in
    // parity with actionCategoryFor even on the fail-closed path.
    category: spec.category ?? UNCLASSIFIED_ACTION_CATEGORY,
    dispatch: spec.dispatch,
    name: spec.name,
    description: spec.description,
    inputSchema: spec.inputSchema,
    ...(spec.hooks ? { hooks: spec.hooks } : {}),
  };
  registerCatalogAction(catalogSpec);

  return catalogSpec;
}
