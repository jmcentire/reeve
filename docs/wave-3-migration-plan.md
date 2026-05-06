# Wave 3 Migration Plan — Reeve adopts extracted stack libraries

**Status:** E1 SHIPPED 2026-05-06. covenant + aegis are now consumed
from `@stack/covenant` and `@stack/aegis` (git+https tags v0.1.1).
Witness, vigil, scram still tracked as forward-looking integrations
(see E2/E3 below).

**Why batched:** half-migrating Reeve while staging is live risks
incomplete dependency states. Cut all 5 in one commit; verify; deploy
together.

## Pre-requisites

- [x] aegis at github.com/jmcentire/aegis (Wave 1; v0.1.1 flattened)
- [x] covenant at github.com/jmcentire/covenant (Wave 1; v0.1.1 flattened)
- [x] vigil at github.com/jmcentire/vigil (Wave 1; v0.1.0 — Python only, no Reeve npm consumption)
- [x] scram at github.com/jmcentire/scram (Wave 2; v0.1.0 — Python only)
- [x] witness at github.com/jmcentire/witness (Wave 2; v0.1.1 flattened)

## E1 — covenant import migration

**Reeve files importing from `src/covenant/`:**
- `src/observability/baton/emit.ts:17` — `validate`
- `src/observability/baton/contract.ts:8` — `registerContract`
- `tests/integration/observability/covenant.test.ts:22` — many
- `tests/integration/observability/canary-thresholds.test.ts:25` — `__test_clearContractRegistry`
- `tests/integration/observability/alarms.test.ts:23` — `__test_clearContractRegistry`

**Steps:**

1. `npm install --save 'github:jmcentire/covenant#main'` — installs from git
   (or use a published tag once one exists, e.g. `v0.1.0`)
2. Adjust path: package.json `dependencies` gains
   `"@stack/covenant": "github:jmcentire/covenant#main"`
3. **Adapter wiring at server boot (src/web/server.ts):** the extracted
   covenant takes injectable ViolationStore + Logger.
   ```ts
   import { setViolationStore, setLogger } from '@stack/covenant';
   import { insertViolation, countRecentViolations } from './persistence/contract-violations.js';
   import { logger } from './observability/logger.js';

   setViolationStore({
     insert: insertViolation,
     countRecent: countRecentViolations,
   });
   setLogger(logger);
   ```
4. Replace imports:
   - `from '../covenant/index.js'` → `from '@stack/covenant'`
   - `from '../../covenant/index.js'` → `from '@stack/covenant'`
   - `from '../../../src/covenant/index.js'` → `from '@stack/covenant'`
5. **Migrate the BatonEvent contract**: covenant ships
   `reeve-baton-event.contract.ts`. Reeve's
   `src/observability/baton/contract.ts` and the BatonEventSchema in
   `src/observability/baton/types.ts` get DELETED; `emit.ts` imports
   from `@stack/covenant/contracts/reeve.baton.event.shape`.
6. `git rm -r src/covenant/`
7. Run `make verify` — should pass with no behavioral change.

## E2 — witness migration (Reeve operator review queue)

**Files affected:** the `flag_for_human_review` action handler. Find:
```bash
grep -rn "flag_for_human_review" src/
```

**Steps:**

1. `npm install --save 'github:jmcentire/witness#main'`
2. At server boot: `setStore(reevePgWitnessStore)` — implement using
   Reeve's pool.
3. Refactor `flag_for_human_review` handler to call `witness.askAsync({
   kind: 'reeve.action.review', input: action.payload, ... })` instead
   of writing to Reeve's actions table directly.
4. Operator inbox UI consumes `witness.listOpen(authorizedFor:
   tenantOwner)` instead of querying actions table.
5. Existing actions table stays — it tracks the post-approval action
   lifecycle. witness owns the human-decision gate.
6. Run e2e tests touching the review queue.

## E3 — scram conditions registration

**Reeve registers three conditions at startup:**

scram is Python; Reeve is TS. The Wave 2 SCRAM agent's status file
will document the integration shape. Likely:
- scram exposes `POST /v1/conditions` for HTTP-based registration
- Reeve calls this on startup, per its three conditions:
  - `cross-tenant-lateral-movement` (auto-fire, tenant-quarantine)
  - `audit-chain-integrity-break` (auto-fire, global-readonly,
    requires_two_person)
  - `emergency-readonly-on-pg-down` (auto-fire, global-readonly,
    requires_two_person)
- Each condition's "predicate URL" points to a Reeve endpoint scram
  polls.

**Steps (pending SCRAM landing):**

1. Add scram client at `src/observability/scram/client.ts`.
2. Implement the predicate endpoints Reeve exposes:
   - `GET /internal/predicates/cross-tenant-lateral-movement` →
     `{ trigger: bool, evidence: ... }`
   - similar for the other two.
3. At server boot: `scram.registerConditions(REEVE_KILL_CONDITIONS)`.
4. Add `SCRAM_FORCE_READONLY` boot check at the very start of
   `src/web/server.ts`. If set: refuse all writes; serve 503 on
   mutating routes.

## E4 (continuation) — covenant contracts for more endpoints

After @stack/covenant lands, add covenant contracts for the
additional endpoints we have canary thresholds for but no contracts:

- reeve.web.bookings.create
- reeve.agents.orchestrator.inbound_email
- reeve.agents.orchestrator.inbound_sms
- reeve.web.public_profile.get
- reeve.web.operator.dashboard
- reeve.agents.business_analyst.run
- reeve.web.onboarding.submit
- reeve.web.webhooks.stripe

Each gets a request schema (Zod) + per-env policy + budget. Pattern
documented in `~/Code/covenant/ts/src/contracts/reeve-baton-event.contract.ts`.

## E5 (already done) — additional canary thresholds

✅ Shipped in commit `3bf8b63`. 7 endpoints added to the V1 set of 3.

## Pre-deploy verification

- [ ] make verify (lint + typecheck + unit + build)
- [ ] make test-integration (full suite)
- [ ] make test-e2e
- [ ] make pre-deploy (preflight + ledger-publish-dry-run + verify)
- [ ] make stack-status (all components reachable)
- [ ] Spot-check that contract_violations writes still go through
       (covenant migration) and operator inbox still renders
       (witness migration)

## Rollback

If the migration breaks:
- `git revert <migration-commit>`
- `npm install` to restore old deps
- Reeve's local `src/covenant/`, `src/observability/aegis/` are still
  in git history; `git checkout <old-commit> -- src/covenant src/observability/aegis`

## Codex / Claude split

- Claude: writes the migration commits
- Codex: cuts the post-migration Reeve release; deploys to staging;
  runs `make stack-status` against staging; promotes to prod when
  staging smokes green for 30 min
