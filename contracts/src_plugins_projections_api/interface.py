# === Plugin Projection Read API (src_plugins_projections_api) v1 ===
#  Dependencies: ../../domain/types, ../../observability/logger, ../../persistence/events, ../loader, ./registry
# Plugin-facing projection read API that gates all plugin reads against manifest allowlists and projection registry. Enforces tier-based access control, emits audit events for every read attempt (success or denial), and rejects out-of-allowlist reads, unknown projections, and tier violations with structured errors logged to the events table.

# Module invariants:
#   - TIER_ORDER = { T0: 0, T1: 1, T2: 2 } — immutable tier hierarchy for access control
#   - All read attempts (success, denial, or failure) emit audit events unless appendEvent itself fails
#   - Audit log failures never propagate — they are logged and swallowed to prevent masking read outcomes
#   - ProjectionDeniedError is the canonical error type for all access control violations
#   - Actor in audit events is always formatted as 'plugin:{pluginId}'

class ProjectionDeniedError:
    """Custom error thrown when a plugin is denied access to a projection due to manifest, registry, or tier violations"""
    pluginId: string                         # required, ID of the plugin that attempted the read
    projectionName: string                   # required, Name of the projection that was denied
    reason: string                           # required, Human-readable reason for denial
    name: string                             # required, Error name set to 'ProjectionDeniedError'
    message: string                          # required, Formatted error message: 'projection denied [pluginId → projectionName]: reason'

class ReadProjectionArgs:
    """Arguments structure for readProjection function"""
    pluginId: string                         # required, ID of the plugin requesting the read
    tenantId: TenantId                       # required, Tenant context for the read
    name: string                             # required, Name of the projection to read
    projArgs: Record<string, unknown>        # required, Arguments to pass to the projection function
    correlationId: string | null = None      # optional, Optional correlation ID for audit logging

class EmitArgs:
    """Subset of arguments used by emit helper function"""
    pluginId: string                         # required
    name: string                             # required
    correlationId: string | null = None      # optional

async def readProjection(
    args: ReadProjectionArgs,
) -> unknown:
    """
    Reads a projection on behalf of a plugin with full access control gating. Validates plugin is loaded, projection is in manifest allowlist, projection exists in registry, and plugin tier meets projection's minimum tier. Returns projection result on success; throws ProjectionDeniedError on any gate failure. Emits audit events for all attempts.

    Preconditions:
      - args.pluginId must reference a loaded plugin
      - args.name must be in plugin.manifest.contributions.projections allowlist
      - args.name must exist in projection registry
      - plugin.manifest.tier must be >= projection.minimumTier (using TIER_ORDER: T0=0, T1=1, T2=2)

    Postconditions:
      - On success: returns result from projection function def.fn(tenantId, projArgs)
      - On success: emits 'plugin.read_projection' event to tenant audit log
      - On denial: emits 'plugin.read_denied' event with reason
      - On projection execution error: emits 'plugin.read_failed' event, logs error, re-throws original error

    Errors:
      - plugin_not_loaded (ProjectionDeniedError): getLoadedPlugin(pluginId) returns null/undefined
          reason: plugin not loaded
          message: plugin '{pluginId}' is not loaded
      - not_in_manifest_allowlist (ProjectionDeniedError): projection name not in plugin.manifest.contributions.projections array
          reason: not in manifest allowlist
          message: projection not declared in manifest's contributions.projections
      - unknown_projection (ProjectionDeniedError): getProjection(name) returns null/undefined
          reason: unknown projection
          message: no projection registered with name '{name}'
      - tier_violation (ProjectionDeniedError): TIER_ORDER[plugin.manifest.tier] < TIER_ORDER[def.minimumTier]
          reason: projection requires {def.minimumTier}; plugin is {plugin.manifest.tier}
          message: projection requires {def.minimumTier}; plugin is {plugin.manifest.tier}
      - projection_execution_error (Error (re-thrown from projection)): def.fn(tenantId, projArgs) throws any error
          logged: true
          audit_event: plugin.read_failed

    Side effects: Emits audit events to tenant events table via appendEvent, Logs errors via logger.error when projection execution fails
    Idempotent: no
    """
    ...

async def emit(
    tenantId: TenantId,
    args: EmitArgs,
    eventType: string,
    extra: Record<string, unknown>,
) -> void:
    """
    Helper function to append audit events to the tenant's event log. Wraps appendEvent with error suppression—audit log failures are logged but do not propagate, ensuring transient events-table issues don't mask the real read outcome.

    Postconditions:
      - On success: event is appended to tenant events table with eventType, actor='plugin:{pluginId}', correlationId, and payload containing projection name + extra fields
      - On appendEvent failure: error is logged via logger.warn but not thrown

    Side effects: Appends event to tenant events table via appendEvent, Logs warnings via logger.warn if appendEvent fails
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['ProjectionDeniedError', 'ReadProjectionArgs', 'EmitArgs', 'readProjection', 'Error (re-thrown from projection)', 'emit']
