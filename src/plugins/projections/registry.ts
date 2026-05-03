// Projection registry. Plugins consume read-only views of reeve's
// state through *named projections* rather than importing
// persistence modules directly. The registry stores each projection
// definition (name, argument schema, implementation); plugins
// declare which projection names they consume in their manifest;
// the runtime enforces both at every read.
//
// What a projection IS:
//   - A pure read function over reeve's state, scoped per-tenant
//   - Returns a typed shape — no leaky internal types, no raw
//     database rows
//   - PII-conscious: a projection that returns message bodies is a
//     T1 capability; a projection that returns metadata-only is T0
//
// What a projection is NOT:
//   - A way to bypass RLS — projections still execute through
//     withTenant; cross-tenant reads are structurally impossible
//   - A write surface — projections never mutate; mutations go
//     through registered actions
//   - An escape hatch around the manifest — every read goes through
//     readProjection() which checks the manifest's allowlist

import type { TenantId } from '../../domain/types.js';

// Projection function signature. Takes the tenant context (so RLS
// applies) and a typed args record; returns whatever shape the
// projection declares. The framework awaits the result and forwards
// it to the plugin caller after audit-logging the read.
export type ProjectionFn = (
  tenantId: TenantId,
  args: Readonly<Record<string, unknown>>,
) => Promise<unknown>;

export interface ProjectionDefinition {
  // Dot-separated name. Convention: <area>.<view>, e.g.,
  // 'messages.metadata', 'events.tenant_summary',
  // 'customers.list'. First-party projections use a single area
  // prefix ('messages.' / 'events.'); plugin-contributed
  // projections get an additional namespace prefix once that
  // surface lands ('<plugin-id>.<area>.<view>').
  readonly name: string;
  // Operator-readable description; surfaces in the install UI so
  // operators see what data a plugin is requesting access to.
  readonly description: string;
  // The minimum tier required to consume this projection. T0 for
  // metadata-only views; T1 for views that include message bodies
  // or other PII; T2 for views over financial / health data.
  readonly minimumTier: 'T0' | 'T1' | 'T2';
  readonly fn: ProjectionFn;
}

const projections = new Map<string, ProjectionDefinition>();

export function registerProjection(def: ProjectionDefinition): void {
  if (projections.has(def.name)) {
    throw new Error(`projection-registry: '${def.name}' already registered`);
  }
  projections.set(def.name, def);
}

// Exported for tests that reset registry state.
export function __test_clearProjectionRegistry(): void {
  projections.clear();
}

export function getProjection(name: string): ProjectionDefinition | undefined {
  return projections.get(name);
}

export function listProjections(): readonly ProjectionDefinition[] {
  return [...projections.values()].sort((a, b) => a.name.localeCompare(b.name));
}
