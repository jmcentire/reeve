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

import { lookup } from 'node:dns/promises';
import { classifyAddress, firstBlockedAddress, isBlockedHostname } from '../domain/net-guard.js';
import type { TenantId } from '../domain/types.js';
import { logger } from '../observability/logger.js';
import { appendEvent } from '../persistence/events.js';
import { getLoadedPlugin } from './loader.js';

// Plugins run in-process, so egress is enforced at the function-call
// boundary. This module imports the PURE net-guard classifier from
// domain/ (not the adapters SSRF fetch wrapper) and runs its own manual
// redirect loop, because the allowlist check is plugin-specific: a
// generic SSRF-safe fetch permits any public host, which would defeat
// the manifest's egress allowlist. Each hop re-checks three gates, in
// order:
//   1. the manifest egress allowlist (host must be declared);
//   2. the SYNTACTIC internal-address guard (isBlockedHostname) — blocks
//      known-internal names + any host that is itself a blocked IP literal;
//   3. the RESOLVE-THEN-CHECK guard — resolves the host's A/AAAA records
//      and blocks if ANY resolves into a private/link-local/loopback/
//      metadata range. This is what stops an allowlisted DNS NAME that
//      points at an internal IP (the literal guard alone cannot see that).
//
// TOCTOU / DNS-rebinding residual (documented honestly): the resolve gate
// and the subsequent fetch() are two independent resolutions. The pure
// in-process path here hands the hostname STRING to the platform fetch
// (undici), which re-resolves at connect time — a rebinding resolver
// (TTL 0) could answer a public IP to gate 3 and an internal IP to the
// socket. We do NOT fully pin here (unlike src/adapters/net/ssrf-safe-fetch,
// which dials a pre-validated IP via node:http): pinning is incompatible
// with the global-fetch transport this wrapper uses. The residual is
// bounded — gate 1 requires the rebinding host to be an operator-declared
// allowlist entry, and gates 2+3 run on EVERY hop — and closes fully when
// plugins move out-of-process behind the network-layer egress proxy (see
// the file header). The resolver is injectable (PluginFetchArgs.resolveHost)
// so tests drive it deterministically without real DNS.
const MAX_EGRESS_REDIRECTS = 5;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

// A host resolver: hostname → the set of IP addresses it resolves to.
// Mirrors src/adapters/net/ssrf-safe-fetch's HostResolver so the plugin
// egress path and the general SSRF-safe fetch share the same resolve-then-
// check shape (both feed firstBlockedAddress from the pure net-guard).
export type PluginHostResolver = (host: string) => Promise<readonly string[]>;

// Default resolver: getaddrinfo (the same path undici/fetch uses, minimizing
// resolver skew between this gate and the socket). An IP-literal host needs
// no lookup — it was already classified by gate 2. A resolution failure
// yields [] so nothing is blocked on it; the subsequent fetch then fails
// with a real network error instead of being masked as an egress block.
const defaultResolveHost: PluginHostResolver = async (host) => {
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (classifyAddress(bare) !== null) return [bare];
  try {
    const records = await lookup(bare, { all: true, verbatim: true });
    return records.map((r) => r.address);
  } catch {
    return [];
  }
};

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
  // Host resolver seam for the resolve-then-check SSRF gate. Defaults to
  // real DNS (defaultResolveHost); tests inject a deterministic resolver so
  // a name→internal-IP case is exercised without touching the network.
  readonly resolveHost?: PluginHostResolver;
}

// Performs an outbound fetch on behalf of a plugin. Returns the
// fetch Response (or its rejection); throws EgressDeniedError when
// the destination is not in the manifest's allowlist or the plugin
// is not loaded. Every call (success, denial, error) emits an
// event so the operator's per-plugin dashboard surfaces what's
// going where.
export async function pluginFetch(args: PluginFetchArgs): Promise<Response> {
  const { pluginId, tenantId, url, init } = args;
  const resolveHost = args.resolveHost ?? defaultResolveHost;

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

    // SSRF gate 2 (syntactic) — even an allowlisted host must not be an
    // internal address / metadata name (a manifest could list an internal
    // target, or a redirect Location could be a literal internal IP). This
    // catches IP LITERALS and known-internal names without any DNS.
    if (isBlockedHostname(host)) {
      await emit(tenantId, args, 'plugin.egress_blocked', {
        url: target,
        host,
        reason: 'host resolves to a blocked internal address',
      });
      throw new EgressDeniedError(pluginId, host, `host '${host}' is a blocked internal address`);
    }

    // SSRF gate 3 (resolve-then-check) — a DNS NAME that passes gate 2 can
    // still resolve to an internal IP (allowlisted-name → private-IP is the
    // rebinding/SSRF vector gate 2 cannot see). Resolve the host and reject
    // if ANY resolved address is internal (defense against split-horizon /
    // multi-record answers where only one record is internal).
    const resolved = await resolveHost(host);
    const blocked = firstBlockedAddress(resolved);
    if (blocked) {
      await emit(tenantId, args, 'plugin.egress_blocked', {
        url: target,
        host,
        reason: 'host resolves via DNS to a blocked internal address',
        resolvedAddress: blocked.address,
        addressCategory: blocked.category,
      });
      throw new EgressDeniedError(
        pluginId,
        host,
        `host '${host}' resolves to ${blocked.category} address ${blocked.address}`,
      );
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
