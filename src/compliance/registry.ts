// Compliance component registry. Module-load registration keyed by
// component id; production code never mutates the registry after
// bootstrap. Tests can reset state via __test_clearComplianceRegistry.
//
// The registry stores *component declarations* — the static metadata
// from src/domain/compliance.ts. Per-tenant activation lives in
// src/persistence/tenant-compliance.ts, which records which
// components are active for which tenant in
// tenant_compliance_components. Enforcement points (outbound shipper,
// hypervisor, audit triggers) consult the registry to resolve a
// component id into its current declaration and the persistence
// layer to find which components are active for a given tenant.

import type { ComplianceComponentSpec } from '../domain/compliance.js';

const components = new Map<string, ComplianceComponentSpec>();

export function registerComplianceComponent(spec: ComplianceComponentSpec): void {
  if (components.has(spec.id)) {
    throw new Error(`compliance-registry: component '${spec.id}' already registered`);
  }
  components.set(spec.id, spec);
}

// Exported for tests that want to reset registry state.
export function __test_clearComplianceRegistry(): void {
  components.clear();
}

export function listComplianceComponents(): readonly ComplianceComponentSpec[] {
  return [...components.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function getComplianceComponent(id: string): ComplianceComponentSpec | undefined {
  return components.get(id);
}
