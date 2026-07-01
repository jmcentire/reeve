// SSRF-safe fetch wrapper (SEQ2 remediation). Wraps the platform fetch
// with the guards a server-side fetch of an operator- or vendor-supplied
// URL needs:
//
//   1. scheme allowlist — only http/https.
//   2. DNS-resolve the host to ALL of its A/AAAA records and reject if
//      any resolves to a loopback / private / link-local / CGNAT /
//      unspecified / cloud-metadata range (the pure classifier lives in
//      src/domain/net-guard.ts).
//   3. redirect: 'manual' — a 3xx is NOT auto-followed; the Location is
//      re-validated through the SAME checks and re-fetched, bounded to a
//      small hop count. This closes the "redirect to an internal host"
//      bypass where a public URL 302s to 169.254.169.254.
//   4. bounded body reads — readCappedBytes/readCappedText stream the
//      body and stop at maxBytes instead of buffering the whole response
//      then slicing (SEQ10 per-page-cap member).
//
// DNS-rebinding / TOCTOU defense (production path): assertUrlSafe resolves
// the host and validates every address, but handing the hostname STRING to
// a fetch()/agent that re-resolves independently at connect time reopens
// the gap — a rebinding resolver (TTL 0) can answer a public IP to the
// guard and an internal IP to the socket. So the PRODUCTION path (no
// injected `fetchImpl`) issues the request via node:http(s) `request()`
// with a custom `lookup` PINNED to the pre-validated address(es): the
// socket can only connect to an IP net-guard already cleared, while the
// original hostname is still used for TLS SNI + the Host header. No second,
// independent resolution happens.
//
// Test/dev seam: when `fetchImpl` is injected, it is used as-is (no
// pinning) — tests drive a deterministic transport. `skipDnsGuard` (an
// explicit boolean, default false) turns off the real-DNS resolution gate
// for those injected-transport callers; production callers NEVER set it, so
// the DNS guard is always on in production regardless of any transport
// injection. The syntactic host guard (blocked IP literals, metadata names)
// and redirect re-validation always run.

import { lookup } from 'node:dns/promises';
import type { IncomingMessage, OutgoingHttpHeaders, RequestOptions } from 'node:http';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { LookupFunction } from 'node:net';
import { classifyAddress, firstBlockedAddress, isBlockedHostname } from '../../domain/net-guard.js';

export class SsrfBlockedError extends Error {
  constructor(
    public readonly url: string,
    public readonly reason: string,
  ) {
    super(`SSRF blocked: ${reason} (${url})`);
    this.name = 'SsrfBlockedError';
  }
}

export class ResponseTooLargeError extends Error {
  constructor(public readonly maxBytes: number) {
    super(`response body exceeded ${maxBytes} bytes`);
    this.name = 'ResponseTooLargeError';
  }
}

export type HostResolver = (host: string) => Promise<readonly string[]>;

const DEFAULT_MAX_REDIRECTS = 5;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

// Default resolver: getaddrinfo (same path undici/fetch uses, minimizing
// resolver skew). An IP-literal host needs no lookup. Resolution failure
// yields [] — nothing to block on; the subsequent fetch fails naturally
// with a real network error instead of being masked as an SSRF block.
async function defaultResolveHost(host: string): Promise<readonly string[]> {
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (classifyAddress(bare) !== null) return [bare];
  try {
    const records = await lookup(bare, { all: true, verbatim: true });
    return records.map((r) => r.address);
  } catch {
    return [];
  }
}

// Resolver that performs no real DNS. Used when skipDnsGuard is set (an
// injected-transport test/dev caller); returns no addresses so nothing is
// blocked on resolution, leaving only the syntactic host guard + redirect
// re-validation in force.
const emptyResolver: HostResolver = async () => [];

// Validate a single URL and return the set of resolved addresses so the
// caller can PIN the connection to them. Throws on a disallowed scheme, a
// blocked hostname, or any address that classifies as internal.
async function assertUrlSafe(url: URL, resolveHost: HostResolver): Promise<readonly string[]> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SsrfBlockedError(url.toString(), `disallowed scheme '${url.protocol}'`);
  }
  const host = url.hostname;
  if (isBlockedHostname(host)) {
    throw new SsrfBlockedError(url.toString(), `blocked host '${host}'`);
  }
  const addresses = await resolveHost(host);
  const blocked = firstBlockedAddress(addresses);
  if (blocked) {
    throw new SsrfBlockedError(
      url.toString(),
      `host '${host}' resolves to ${blocked.category} address ${blocked.address}`,
    );
  }
  return addresses;
}

// Build a DNS lookup pinned to the pre-validated addresses. The socket can
// connect ONLY to an IP net-guard already cleared — there is no second,
// independent resolution at connect time (the DNS-rebinding TOCTOU close).
// Each pinned address is re-classified here and the lookup fails closed
// (SsrfBlockedError) if any is blocked, so even a validated set that later
// contains an internal address cannot be dialed. Exported for unit tests.
export function pinnedLookup(addresses: readonly string[]): LookupFunction {
  return (hostname, options, callback) => {
    const blocked = firstBlockedAddress(addresses);
    if (blocked) {
      callback(
        new SsrfBlockedError(hostname, `pinned address ${blocked.address} is ${blocked.category}`),
        '',
      );
      return;
    }
    const entries: { address: string; family: number }[] = [];
    for (const address of addresses) {
      // Non-IP strings can never be a pinned target (the resolver only
      // yields IP literals); skip anything that will not classify.
      if (classifyAddress(address) === null) continue;
      entries.push({ address, family: address.includes(':') ? 6 : 4 });
    }
    const first = entries[0];
    if (!first) {
      callback(new SsrfBlockedError(hostname, 'no validated address to connect to'), '');
      return;
    }
    if (options.all === true) {
      callback(null, entries);
    } else {
      callback(null, first.address, first.family);
    }
  };
}

export interface SsrfSafeFetchOptions {
  readonly fetchImpl?: typeof fetch;
  readonly resolveHost?: HostResolver;
  readonly init?: RequestInit;
  readonly maxRedirects?: number;
  readonly signal?: AbortSignal;
  // Explicit opt-out of the real-DNS resolution gate (default false). Set
  // ONLY by injected-transport callers (tests/dev) that must not hit the
  // network. Production callers never set it, so the DNS guard is always on
  // in production regardless of any transport injection. When an explicit
  // `resolveHost` is supplied it wins (a test can simulate a resolution).
  readonly skipDnsGuard?: boolean;
}

// Fetch `target` with SSRF guards and manual redirect re-validation.
// Throws SsrfBlockedError on a disallowed scheme, blocked host, blocked
// resolved IP, or a redirect chain that exceeds the hop budget.
export async function ssrfSafeFetch(
  target: string,
  options: SsrfSafeFetchOptions = {},
): Promise<Response> {
  // Injected transport (tests/dev) → use it as the test seam, no pinning.
  // Production (no fetchImpl) → the pinned node:http(s) path.
  const injected = options.fetchImpl;
  const resolveHost =
    options.resolveHost ?? (options.skipDnsGuard ? emptyResolver : defaultResolveHost);
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;

  let currentUrl: URL;
  try {
    currentUrl = new URL(target);
  } catch {
    throw new SsrfBlockedError(target, 'malformed URL');
  }

  for (let hop = 0; ; hop++) {
    const addresses = await assertUrlSafe(currentUrl, resolveHost);

    const response = injected
      ? await injected(currentUrl.toString(), {
          ...options.init,
          redirect: 'manual',
          ...(options.signal ? { signal: options.signal } : {}),
        })
      : await pinnedRequest(currentUrl, addresses, options);

    if (!REDIRECT_STATUSES.has(response.status)) {
      return response;
    }

    const location = response.headers.get('location');
    // Free the redirect connection; we won't read its body.
    await response.body?.cancel().catch(() => undefined);
    if (!location) {
      // 3xx without a Location — nothing to follow; hand it back.
      return response;
    }
    if (hop >= maxRedirects) {
      throw new SsrfBlockedError(currentUrl.toString(), `too many redirects (>${maxRedirects})`);
    }
    try {
      currentUrl = new URL(location, currentUrl);
    } catch {
      throw new SsrfBlockedError(
        currentUrl.toString(),
        `malformed redirect location '${location}'`,
      );
    }
  }
}

// Web-Response-shaped bodies that must NOT carry a stream body.
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([101, 204, 205, 304]);

// The pinned production request. Connects with node:http(s) using a custom
// `lookup` bound to the validated addresses (see pinnedLookup), keeping the
// original hostname for TLS SNI + the Host header. Does NOT auto-follow
// redirects (matches redirect:'manual'): a 3xx is returned to ssrfSafeFetch,
// which re-validates the Location through the same gate. The body is a
// streamed ReadableStream so readCappedBytes/readCappedText enforce the byte
// cap without the response ever being fully buffered; cancelling the stream
// (on cap-exceed or redirect) destroys the socket.
async function pinnedRequest(
  url: URL,
  addresses: readonly string[],
  options: SsrfSafeFetchOptions,
): Promise<Response> {
  const init = options.init ?? {};
  const requestOptions: RequestOptions = {
    method: (init.method ?? 'GET').toUpperCase(),
    headers: toNodeHeaders(init.headers),
    lookup: pinnedLookup(addresses),
    ...(options.signal ? { signal: options.signal } : {}),
  };

  return new Promise<Response>((resolve, reject) => {
    const onResponse = (res: IncomingMessage): void => {
      resolve(nodeResponseToWeb(res));
    };
    const req =
      url.protocol === 'https:'
        ? httpsRequest(url, requestOptions, onResponse)
        : httpRequest(url, requestOptions, onResponse);
    req.on('error', reject);
    // Production callers (scraper GET, recording download GET) send no body;
    // support a string body for completeness and end the request otherwise.
    if (typeof init.body === 'string') req.write(init.body);
    req.end();
  });
}

// Convert a fetch-style HeadersInit to node's OutgoingHttpHeaders. node sets
// Host itself from the URL; SNI defaults to the hostname — both stay the
// original name even though the socket dials the pinned IP.
function toNodeHeaders(headersInit: HeadersInit | undefined): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  if (headersInit !== undefined) {
    new Headers(headersInit).forEach((value, key) => {
      out[key] = value;
    });
  }
  return out;
}

// Wrap a node IncomingMessage as a web Response with a streamed body so the
// existing readCapped* helpers can cap it. cancel() destroys the socket.
function nodeResponseToWeb(res: IncomingMessage): Response {
  const status = res.statusCode ?? 502;
  const headers = new Headers();
  for (const [key, value] of Object.entries(res.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const v of value) headers.append(key, v);
    } else {
      headers.append(key, value);
    }
  }

  if (NULL_BODY_STATUSES.has(status)) {
    res.resume();
    return new Response(null, { status, headers });
  }

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      res.on('data', (chunk: Buffer) => {
        controller.enqueue(new Uint8Array(chunk));
        if ((controller.desiredSize ?? 1) <= 0) res.pause();
      });
      res.on('end', () => controller.close());
      res.on('error', (err) => controller.error(err));
    },
    pull() {
      res.resume();
    },
    cancel() {
      res.destroy();
    },
  });
  return new Response(body, { status, headers });
}

export interface ReadCappedOptions {
  // 'throw' (default) rejects with ResponseTooLargeError once maxBytes is
  // passed; 'truncate' returns the first maxBytes and drops the rest.
  readonly onExceed?: 'throw' | 'truncate';
}

// Stream a response body, stopping at maxBytes. Never buffers more than
// maxBytes (+ one chunk) in memory, unlike response.arrayBuffer()/text().
export async function readCappedBytes(
  response: Response,
  maxBytes: number,
  options: ReadCappedOptions = {},
): Promise<Uint8Array> {
  const onExceed = options.onExceed ?? 'throw';
  const body = response.body;
  if (!body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      if (onExceed === 'throw') throw new ResponseTooLargeError(maxBytes);
      return buf.subarray(0, maxBytes);
    }
    return buf;
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let exceeded = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        if (onExceed === 'throw') {
          exceeded = true;
          break;
        }
        const remaining = maxBytes - total;
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (exceeded) throw new ResponseTooLargeError(maxBytes);

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

// Stream a response body to a UTF-8 string, capped at maxBytes. Defaults
// to 'truncate' (a giant page yields the first maxBytes rather than an
// error) to match text-scrape semantics.
export async function readCappedText(
  response: Response,
  maxBytes: number,
  options: ReadCappedOptions = {},
): Promise<string> {
  const bytes = await readCappedBytes(response, maxBytes, {
    onExceed: options.onExceed ?? 'truncate',
  });
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}
