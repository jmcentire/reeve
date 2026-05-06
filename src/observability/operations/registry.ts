// Registry of registered operation definitions. Lookups are by opKind.
// Process-local; the reconciler reads manifest rows and dispatches to
// the registry to find the right recovery strategy.

import type { OperationDefinition } from './types.js';

const operationRegistry = new Map<string, OperationDefinition>();

export function registerOperation(def: OperationDefinition): void {
  if (operationRegistry.has(def.opKind)) {
    throw new Error(
      `operations: opKind=${def.opKind} already registered. Each kind registers exactly once.`,
    );
  }
  operationRegistry.set(def.opKind, def);
}

export function lookupOperation(opKind: string): OperationDefinition | undefined {
  return operationRegistry.get(opKind);
}

export function listRegisteredOperations(): readonly OperationDefinition[] {
  return Array.from(operationRegistry.values());
}

// Test-only: clear the registry between integration tests so a test
// that registers a fixture op doesn't leak into the next test's view.
export function __test_clearOperationRegistry(): void {
  operationRegistry.clear();
}
