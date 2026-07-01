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

import { isBlockedHostname } from '../domain/net-guard.js';
import type { TenantId } from '../domain/types.js';
import { logger } from '../observability/logger.js';
import { appendEvent } from '../persistence/events.js';
import { getLoadedPlugin } from './loader.js';

// Plugins run in-process, so egress is enforced at the function-call
// boundary. This module imports the PURE net-guard classifier from
// domain/ (not the adapters SSRF fetch wrapper) and runs its own manual
// redirect loop, because the allowlist check is plugin-specific: a
// generic SSRF-safe fetch permits any public host, which would defeat
// the manifest's egress allowlist. Each hop re-checks the allowlist AND
// the internal-address guard.
const MAX_EGRESS_REDIRECTS = 5;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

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

  let currentUrl: URL;
  try {
    currentUrl = new URL(url);
  } catch {
    await emit(tenantId, args, 'plugin.egress_blocked', {
      url,
      reason: 'malformed URL',
    });
    throw new EgressDeniedError(pluginId, '<unparseable>', `URL '${url}' is malformed`);
  }

  for (let hop = 0; ; hop++) {
    const host = currentUrl.hostname;
    const target = currentUrl.toString();

    // Allowlist gate — re-checked on EVERY hop so a redirect cannot walk
    // the request off the manifest's declared egress (SEQ8).
    if (!plugin.manifest.egress.includes(host)) {
      const reason =
        hop === 0 ? 'host not in manifest allowlist' : 'redirect host not in manifest allowlist';
      await emit(tenantId, args, 'plugin.egress_blocked', { url: target, host, reason });
      throw new EgressDeniedError(
        pluginId,
        host,
        hop === 0
          ? "host not declared in manifest's egress"
          : "redirect target not declared in manifest's egress",
      );
    }

    // SSRF gate — even an allowlisted host must not be an internal
    // address / metadata name (a manifest could list an internal target,
    // or a redirect Location could be a literal internal IP).
    if (isBlockedHostname(host)) {
      await emit(tenantId, args, 'plugin.egress_blocked', {
        url: target,
        host,
        reason: 'host resolves to a blocked internal address',
      });
      throw new EgressDeniedError(pluginId, host, `host '${host}' is a blocked internal address`);
    }

    let response: Response;
    try {
      response = await fetch(target, { ...init, redirect: 'manual' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await emit(tenantId, args, 'plugin.egress_failed', { url: target, host, reason: msg });
      throw err;
    }

    if (!REDIRECT_STATUSES.has(response.status)) {
      await emit(tenantId, args, 'plugin.egress_called', {
        url: target,
        host,
        status: response.status,
      });
      return response;
    }

    // A redirect: re-validate the Location before following it.
    const location = response.headers.get('location');
    await response.body?.cancel().catch(() => undefined);
    if (!location) {
      await emit(tenantId, args, 'plugin.egress_called', {
        url: target,
        host,
        status: response.status,
      });
      return response;
    }
    if (hop >= MAX_EGRESS_REDIRECTS) {
      await emit(tenantId, args, 'plugin.egress_blocked', {
        url: target,
        host,
        reason: 'too many redirects',
      });
      throw new EgressDeniedError(pluginId, host, 'too many redirects');
    }
    try {
      currentUrl = new URL(location, currentUrl);
    } catch {
      await emit(tenantId, args, 'plugin.egress_blocked', {
        url: target,
        host,
        reason: 'malformed redirect location',
      });
      throw new EgressDeniedError(pluginId, host, `malformed redirect location '${location}'`);
    }
  }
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
