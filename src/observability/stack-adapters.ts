// Single entry-point for wiring Reeve's adapters into the @stack/*
// libraries. Server boot calls this; integration tests call it too so
// validate() / withResourceBudget() behave the same as in production.
//
// Adapters wired:
//   - @stack/aegis: AegisObserver → Reeve's logger + recordTraceEntry
//   - @stack/covenant: ViolationStore → contract_violations table
//   - @stack/covenant: CovenantLogger → Reeve's pino logger

import { setLogger, setViolationStore } from '@stack/covenant';
import { setStore as setWitnessStore } from '@stack/witness';
import type { TenantId } from '../domain/types.js';
import { countRecentViolations, insertViolation } from '../persistence/contract-violations.js';
import { installAegisObserver } from './aegis-observer.js';
import { logger } from './logger.js';
import { reevePgWitnessStore } from './witness/store.js';

let installed = false;

export function installStackAdapters(): void {
  if (installed) return;
  installAegisObserver();
  setViolationStore({
    // covenant types tenantId as plain string; Reeve persists with the
    // branded TenantId. The cast is safe — covenant validates the shape
    // at the schema layer before reaching the store.
    insert: (record) =>
      insertViolation({
        contractId: record.contractId,
        environment: record.environment,
        direction: record.direction,
        reason: record.reason,
        ...(record.tenantId !== undefined ? { tenantId: record.tenantId as TenantId } : {}),
        ...(record.correlationId !== undefined ? { correlationId: record.correlationId } : {}),
      }),
    countRecent: countRecentViolations,
  });
  setLogger(logger);
  // @stack/witness: pg-backed DecisionStore so witness decisions
  // persist across Reeve restarts and can be queried by the operator
  // review queue UI.
  setWitnessStore(reevePgWitnessStore);
  installed = true;
}

// Test-only: clear the install latch so subsequent installStackAdapters()
// calls re-run. Adapters themselves remain wired; this just lets tests
// re-assert the wiring after a setStore reset.
export function __test_resetStackAdaptersInstall(): void {
  installed = false;
}
