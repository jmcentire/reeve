// Plugin-facing projection read API. The entry point every plugin
// uses to read state. Gates each read against the plugin's manifest
// (the projection must be in the manifest's
// contributions.projections allowlist) and the registry (the
// projection must exist). Emits a plugin.read_projection event for
// the audit dashboard.
//
// Out-of-allowlist reads, reads of unknown projections, and reads
// against minimum-tier projections by lower-tier plugins are
// rejected with structured errors and logged to the events table
// so the operator can see attempted out-of-scope access.

import type { TenantId } from '../../domain/types.js';
import { logger } from '../../observability/logger.js';
import { appendEvent } from '../../persistence/events.js';
import { getLoadedPlugin } from '../loader.js';
import { getProjection } from './registry.js';

export class ProjectionDeniedError extends Error {
  constructor(
    public readonly pluginId: string,
    public readonly projectionName: string,
    reason: string,
  ) {
    super(`projection denied [${pluginId} → ${projectionName}]: ${reason}`);
    this.name = 'ProjectionDeniedError';
  }
}

const TIER_ORDER = { T0: 0, T1: 1, T2: 2 } as const;

// Reads a projection on behalf of a plugin. Returns the projection's
// result; throws ProjectionDeniedError on any gate failure. Every
// call (success or denial) emits an event into the tenant's audit
// log so the operator's per-plugin dashboard can show what each
// plugin has been reading.
export async function readProjection(args: {
  readonly pluginId: string;
  readonly tenantId: TenantId;
  readonly name: string;
  readonly projArgs: Readonly<Record<string, unknown>>;
  readonly correlationId?: string | null;
}): Promise<unknown> {
  const { pluginId, tenantId, name, projArgs } = args;

  const plugin = getLoadedPlugin(pluginId);
  if (!plugin) {
    await emit(tenantId, args, 'plugin.read_denied', { reason: 'plugin not loaded' });
    throw new ProjectionDeniedError(pluginId, name, `plugin '${pluginId}' is not loaded`);
  }

  const declared = plugin.manifest.contributions.projections ?? [];
  if (!declared.includes(name)) {
    await emit(tenantId, args, 'plugin.read_denied', { reason: 'not in manifest allowlist' });
    throw new ProjectionDeniedError(
      pluginId,
      name,
      "projection not declared in manifest's contributions.projections",
    );
  }

  const def = getProjection(name);
  if (!def) {
    await emit(tenantId, args, 'plugin.read_denied', { reason: 'unknown projection' });
    throw new ProjectionDeniedError(pluginId, name, `no projection registered with name '${name}'`);
  }

  if (TIER_ORDER[plugin.manifest.tier] < TIER_ORDER[def.minimumTier]) {
    await emit(tenantId, args, 'plugin.read_denied', {
      reason: `projection requires ${def.minimumTier}; plugin is ${plugin.manifest.tier}`,
    });
    throw new ProjectionDeniedError(
      pluginId,
      name,
      `projection requires ${def.minimumTier}; plugin is ${plugin.manifest.tier}`,
    );
  }

  let result: unknown;
  try {
    result = await def.fn(tenantId, projArgs);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error({ pluginId, name, err: msg }, 'projection read threw');
    await emit(tenantId, args, 'plugin.read_failed', { reason: msg });
    throw err;
  }

  await emit(tenantId, args, 'plugin.read_projection', {});
  return result;
}

async function emit(
  tenantId: TenantId,
  args: { pluginId: string; name: string; correlationId?: string | null },
  eventType: string,
  extra: Record<string, unknown>,
): Promise<void> {
  try {
    await appendEvent(tenantId, {
      eventType,
      actor: `plugin:${args.pluginId}`,
      correlationId: args.correlationId ?? null,
      payload: { projection: args.name, ...extra },
    });
  } catch (err) {
    // Audit-log failures are logged but don't propagate — the
    // plugin's read itself either succeeded or failed independently;
    // we don't want a transient events-table issue to mask the real
    // outcome.
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'plugin audit emit failed',
    );
  }
}
