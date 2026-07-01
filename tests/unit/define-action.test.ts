// Phase 4 exit criterion: a NEW first-party action type is fully wired
// (review class + category + outbound handler + escalation + catalog entry)
// purely through defineAction(), touching ZERO of the five core files that
// adding an action type used to force edits to:
//
//   - src/hypervisor/review-classes.ts   (ActionType union + DEFAULT_REVIEW_CLASS Record)
//   - src/domain/operator-authority.ts   (category ReadonlySets)
//   - src/hypervisor/classifier.ts       (first-party escalation array)
//   - src/jobs/outbound-action.ts        (handler switch/registration)
//   - src/hypervisor/policies.ts         (policy rule)
//
// This file imports NONE of those for the purpose of adding the action — the
// demo action is defined entirely by the defineAction(...) call below. The
// review-classes / operator-authority / classifier / outbound-action symbols
// imported here are READ-ONLY accessors used to VERIFY the wiring, not to
// declare the action.

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  UNCLASSIFIED_ACTION_CATEGORY,
  __test_clearActionCategoryOverlay,
  actionCategoryFor,
} from '../../src/domain/operator-authority.js';
import {
  __test_clearCatalogActions,
  getCatalogAction,
  listCatalogActions,
} from '../../src/domain/role-catalog.js';
import { __test_clearEscalationRules, classifyAction } from '../../src/hypervisor/classifier.js';
import {
  __test_clearReviewClassOverlay,
  defaultReviewClassFor,
} from '../../src/hypervisor/review-classes.js';
import {
  DefineActionError,
  type DefineActionSpec,
  defineAction,
} from '../../src/jobs/define-action.js';
import { type ActionHandler, hasActionHandler } from '../../src/jobs/outbound-action.js';

// Clears every registry a defineAction call writes to, EXCEPT the outbound
// handler registry. That registry exposes only a nuclear clear
// (__test_clearActionHandlers) which would also drop the first-party handlers
// registered at module load — and under vitest isolate:false (shared module
// state across files) that would break other unit files (e.g. registry-guards
// asserting send_email_reply is already registered). Each demo action here
// therefore uses a UNIQUE bare type; the leftover handler has no review
// class / category / catalog entry after cleanup, so it resolves to the
// fail-safe resting state (sensitive / unclassified), is referenced by no
// role, and is inert for every other test.
function clearFactoryState(): void {
  __test_clearReviewClassOverlay();
  __test_clearActionCategoryOverlay();
  __test_clearEscalationRules();
  __test_clearCatalogActions();
}

describe('defineAction — a NEW first-party action is fully wired with zero core-file edits', () => {
  const DEMO_TYPE = 'demo_publish_status_page';
  const ESCALATION_ID = 'demo_publish_status_page/risky_escalation';
  const demoHandler: ActionHandler = async () => ({ kind: 'shipped' });

  beforeAll(() => {
    clearFactoryState();
    defineAction({
      type: DEMO_TYPE,
      reviewClass: 'standard',
      category: 'work',
      dispatch: 'shipper',
      handler: demoHandler,
      escalationRules: [
        {
          id: ESCALATION_ID,
          rule: (args) =>
            args.actionType === DEMO_TYPE && args.payload.risky === true ? 'sensitive' : null,
        },
      ],
      name: 'publish_status_page',
      description: 'Demo action added purely through defineAction for the Phase 4 exit criterion.',
      inputSchema: { type: 'object', properties: {} },
    });
  });

  afterAll(() => {
    clearFactoryState();
  });

  it('resolves the correct review class via the hypervisor overlay (no Record entry)', () => {
    // The demo type has NO entry in DEFAULT_REVIEW_CLASS; it resolves through
    // the overlay leg of defaultReviewClassFor — the reconciliation point.
    expect(defaultReviewClassFor(DEMO_TYPE)).toBe('standard');
  });

  it('resolves the correct authorization category via the operator-authority overlay', () => {
    expect(actionCategoryFor(DEMO_TYPE)).toBe('work');
  });

  it('registers a dispatchable outbound handler', async () => {
    expect(hasActionHandler(DEMO_TYPE)).toBe(true);
    // Prove it actually runs (the shipper would invoke it the same way).
    const outcome = await demoHandler(
      {} as unknown as Parameters<ActionHandler>[0],
      {} as unknown as Parameters<ActionHandler>[1],
    );
    expect(outcome.kind).toBe('shipped');
  });

  it('registers an escalation rule that participates in classifyAction (escalate-only)', () => {
    expect(classifyAction({ actionType: DEMO_TYPE, payload: {} })).toBe('standard');
    expect(classifyAction({ actionType: DEMO_TYPE, payload: { risky: true } })).toBe('sensitive');
  });

  it('records a catalog entry whose reviewClass + category match the enforcement registries', () => {
    const entry = getCatalogAction(DEMO_TYPE);
    expect(entry).toBeDefined();
    if (!entry) return;
    // Parity by construction: the catalog metadata is derived from the same
    // spec that seeded the overlays, so it cannot drift — the defineAction
    // analogue of the role-catalog ↔ enforcement parity test.
    expect(entry.reviewClass).toBe(defaultReviewClassFor(DEMO_TYPE));
    expect(entry.category).toBe(actionCategoryFor(DEMO_TYPE));
    for (const a of listCatalogActions()) {
      expect(a.reviewClass).toBe(defaultReviewClassFor(a.type));
      expect(a.category).toBe(actionCategoryFor(a.type));
    }
  });
});

describe('defineAction — adversarial hardening', () => {
  afterEach(() => {
    clearFactoryState();
  });

  it('refuses to redefine an existing first-party action type (no capability shadowing)', () => {
    expect(() =>
      defineAction({
        type: 'issue_refund',
        reviewClass: 'routine',
        category: 'work',
        dispatch: 'shipper',
        handler: async () => ({ kind: 'shipped' }),
        name: 'x',
        description: 'x',
        inputSchema: {},
      }),
    ).toThrow(DefineActionError);
    // Pre-flight rejected before any mutation: the reserved type still resolves
    // to its real first-party review class + category (unchanged, not shadowed
    // by the rejected 'routine'/'work' redefinition).
    expect(defaultReviewClassFor('issue_refund')).toBe('sensitive');
    expect(actionCategoryFor('issue_refund')).toBe('financial');
  });

  it('rejects a duplicate factory definition (dup guard)', () => {
    const base: DefineActionSpec = {
      type: 'demo_dup_probe',
      reviewClass: 'standard',
      category: 'work',
      dispatch: 'on_decide',
      name: 'x',
      description: 'x',
      inputSchema: {},
    };
    defineAction(base);
    expect(() => defineAction(base)).toThrow(DefineActionError);
  });

  it("rejects a 'shipper' action with no handler (fail-loud, no partial registration)", () => {
    expect(() =>
      defineAction({
        type: 'demo_no_handler',
        reviewClass: 'standard',
        category: 'work',
        dispatch: 'shipper',
        name: 'x',
        description: 'x',
        inputSchema: {},
      }),
    ).toThrow(/requires a handler/);
    expect(hasActionHandler('demo_no_handler')).toBe(false);
    expect(actionCategoryFor('demo_no_handler')).toBe(UNCLASSIFIED_ACTION_CATEGORY);
  });

  it("rejects an 'on_decide' action handed a shipper handler", () => {
    expect(() =>
      defineAction({
        type: 'demo_on_decide_with_handler',
        reviewClass: 'standard',
        category: 'work',
        dispatch: 'on_decide',
        handler: async () => ({ kind: 'shipped' }),
        name: 'x',
        description: 'x',
        inputSchema: {},
      }),
    ).toThrow(/must not carry a shipper handler/);
  });

  it('fails CLOSED to unclassified when the category is omitted (defense-in-depth)', () => {
    // A caller that bypasses the required-category type and omits it must NOT
    // fall to the most-permissive 'work'; it stays owner-only 'unclassified',
    // symmetric with the hypervisor's 'sensitive' review-class fallback.
    const spec = {
      type: 'demo_categoryless',
      reviewClass: 'standard',
      dispatch: 'on_decide',
      name: 'x',
      description: 'x',
      inputSchema: {},
    } as unknown as DefineActionSpec;
    defineAction(spec);
    expect(actionCategoryFor('demo_categoryless')).toBe(UNCLASSIFIED_ACTION_CATEGORY);
    // The review class is still wired via the overlay; only the category fails closed.
    expect(defaultReviewClassFor('demo_categoryless')).toBe('standard');
  });
});
