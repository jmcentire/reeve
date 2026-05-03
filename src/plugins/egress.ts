// Plugin egress wrapper. Plugins making outbound HTTP calls go
// through pluginFetch() rather than the global fetch. The wrapper
// looks up the plugin's manifest, checks the URL's hostname against
// the manifest's egress allowlist, and either:
//   - allows: makes the fetch, emits plugin.egress_called for audit
//   - denies: throws, emits plugin.egress_blocked
//
// What this is NOT today (deferred):
//   - A real proxy server. Egress is enforced at the function-call
//     boundary, which is sufficient for in-process first-party
//     plugins. External (untrusted) plugins eventually run out-of-
//     process, in which case the proxy enforces at the network
//     layer too.
//   - Path-level allowlisting. The manifest's egress is a list of
//     hostnames; any path under an allowed hostname is permitted.
//     Path-level rules add complexity that v0.5 doesn't need.
//   - TLS pinning. Out of scope for v0.5; hostname matches go to
//     whatever IP DNS resolves to.

import type { TenantId } from '../domain/types.js';
import { logger } from '../observability/logger.js';
import { appendEvent } from '../persistence/events.js';
import { getLoadedPlugin } from './loader.js';

export class EgressDeniedError extends Error {
  constructor(
    public readonly pluginId: string,
    public readonly host: string,
    reason: string,
  ) {
    super(`egress denied [${pluginId} → ${host}]: ${reason}`);
    this.name = 'EgressDeniedError';
  }
}

export interface PluginFetchArgs {
  readonly pluginId: string;
  readonly tenantId: TenantId;
  readonly url: string;
  readonly init?: RequestInit;
  readonly correlationId?: string | null;
}

// Performs an outbound fetch on behalf of a plugin. Returns the
// fetch Response (or its rejection); throws EgressDeniedError when
// the destination is not in the manifest's allowlist or the plugin
// is not loaded. Every call (success, denial, error) emits an
// event so the operator's per-plugin dashboard surfaces what's
// going where.
export async function pluginFetch(args: PluginFetchArgs): Promise<Response> {
  const { pluginId, tenantId, url, init } = args;

  const plugin = getLoadedPlugin(pluginId);
  if (!plugin) {
    await emit(tenantId, args, 'plugin.egress_blocked', {
      url,
      reason: 'plugin not loaded',
    });
    throw new EgressDeniedError(pluginId, '<unknown>', `plugin '${pluginId}' is not loaded`);
  }

  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    await emit(tenantId, args, 'plugin.egress_blocked', {
      url,
      reason: 'malformed URL',
    });
    throw new EgressDeniedError(pluginId, '<unparseable>', `URL '${url}' is malformed`);
  }

  if (!plugin.manifest.egress.includes(host)) {
    await emit(tenantId, args, 'plugin.egress_blocked', {
      url,
      host,
      reason: 'host not in manifest allowlist',
    });
    throw new EgressDeniedError(pluginId, host, "host not declared in manifest's egress");
  }

  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await emit(tenantId, args, 'plugin.egress_failed', {
      url,
      host,
      reason: msg,
    });
    throw err;
  }

  await emit(tenantId, args, 'plugin.egress_called', {
    url,
    host,
    status: response.status,
  });
  return response;
}

async function emit(
  tenantId: TenantId,
  args: PluginFetchArgs,
  eventType: string,
  payload: Record<string, unknown>,
): Promise<void> {
  try {
    await appendEvent(tenantId, {
      eventType,
      actor: `plugin:${args.pluginId}`,
      correlationId: args.correlationId ?? null,
      payload,
    });
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'plugin egress audit emit failed',
    );
  }
}
