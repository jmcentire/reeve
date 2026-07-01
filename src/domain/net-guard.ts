// Pure network-address guard (SSRF classifier). No I/O — given a string
// address or hostname, decide whether it is safe to fetch from a
// server-side context. The DNS resolution and the actual fetch live in
// the adapter (src/adapters/net/ssrf-safe-fetch.ts); this module only
// classifies addresses, so it stays pure and testable and can be shared
// by layers that must not import adapters (agents/, plugins/).
//
// Blocked ranges (SEQ2/SEQ8 remediation):
//   IPv4  127.0.0.0/8 (loopback), 10/8 · 172.16/12 · 192.168/16
//         (private), 169.254/16 (link-local, incl. 169.254.169.254
//         cloud metadata), 100.64/10 (CGNAT), 0.0.0.0/8 (unspecified),
//         240/4 (reserved / broadcast).
//   IPv6  ::1 (loopback), :: (unspecified), fc00::/7 (unique-local),
//         fe80::/10 (link-local), and any address that EMBEDS an internal
//         IPv4 — IPv4-mapped ::ffff:a.b.c.d, IPv4-compatible ::a.b.c.d,
//         NAT64 64:ff9b::/96, and 6to4 2002::/16 (classified by the
//         embedded IPv4 address).
//   Names localhost / *.localhost / *.local / *.internal,
//         metadata.google.internal (GCP), and any host that is itself a
//         blocked IP literal. A single trailing FQDN dot is stripped first
//         (WHATWG keeps it), so 'localhost.' / 'metadata.google.internal.'
//         cannot evade the name checks.
//
// Numeric-host normalization (octal/hex/decimal IPv4 forms like
// http://0177.0.0.1 or http://2130706433) is handled by the WHATWG URL
// parser BEFORE this classifier sees the host: callers must always pass
// `new URL(x).hostname`, which the parser normalizes to dotted-decimal.

export type AddressCategory =
  | 'loopback'
  | 'private'
  | 'link-local'
  | 'cgnat'
  | 'unspecified'
  | 'unique-local'
  | 'reserved'
  | 'public';

const BLOCKED_HOSTNAME_EXACT: ReadonlySet<string> = new Set([
  'localhost',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
]);

// Parse a dotted-decimal IPv4 literal into its four octets, or null if
// the string is not a well-formed IPv4 address.
function parseIpv4(input: string): readonly [number, number, number, number] | null {
  const parts = input.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^[0-9]{1,3}$/.test(part)) return null;
    const n = Number.parseInt(part, 10);
    if (n > 255) return null;
    nums.push(n);
  }
  const [a, b, c, d] = nums;
  if (a === undefined || b === undefined || c === undefined || d === undefined) return null;
  return [a, b, c, d];
}

function classifyIpv4(octets: readonly [number, number, number, number]): AddressCategory {
  const [a, b] = octets;
  if (a === 127) return 'loopback';
  if (a === 0) return 'unspecified';
  if (a === 10) return 'private';
  if (a === 172 && b >= 16 && b <= 31) return 'private';
  if (a === 192 && b === 168) return 'private';
  if (a === 169 && b === 254) return 'link-local';
  if (a === 100 && b >= 64 && b <= 127) return 'cgnat';
  if (a >= 240) return 'reserved';
  return 'public';
}

// Parse an IPv6 literal (with optional embedded IPv4 suffix) into its
// eight 16-bit groups, or null if malformed.
function parseIpv6(input: string): number[] | null {
  let str = input;
  if (str.length === 0) return null;

  // Pull off an embedded IPv4 suffix (e.g. ::ffff:127.0.0.1).
  let v4Tail: number[] = [];
  if (str.includes('.')) {
    const lastColon = str.lastIndexOf(':');
    if (lastColon === -1) return null;
    const v4 = parseIpv4(str.slice(lastColon + 1));
    if (!v4) return null;
    v4Tail = [(v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]];
    str = str.slice(0, lastColon + 1);
    if (str.endsWith(':') && !str.endsWith('::')) str = str.slice(0, -1);
  }

  const halves = str.split('::');
  if (halves.length > 2) return null;

  const parseGroups = (segment: string): number[] | null => {
    if (segment === '') return [];
    const groups: number[] = [];
    for (const g of segment.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      groups.push(Number.parseInt(g, 16));
    }
    return groups;
  };

  const head = parseGroups(halves[0] ?? '');
  if (head === null) return null;

  let groups: number[];
  if (halves.length === 2) {
    const tail = parseGroups(halves[1] ?? '');
    if (tail === null) return null;
    const known = head.length + tail.length + v4Tail.length;
    const missing = 8 - known;
    if (missing < 0) return null;
    groups = [...head, ...new Array<number>(missing).fill(0), ...tail, ...v4Tail];
  } else {
    groups = [...head, ...v4Tail];
  }

  return groups.length === 8 ? groups : null;
}

// Extract the IPv4 address embedded across two consecutive 16-bit groups
// (used by IPv4-mapped, IPv4-compatible, NAT64, and 6to4 forms).
function embeddedIpv4(hi: number, lo: number): readonly [number, number, number, number] {
  return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
}

function classifyIpv6(groups: number[]): AddressCategory {
  if (groups.every((g) => g === 0)) return 'unspecified';

  const isLoopback =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0 &&
    groups[6] === 0 &&
    groups[7] === 1;
  if (isLoopback) return 'loopback';

  const g0 = groups[0] ?? 0;
  const g1 = groups[1] ?? 0;
  const g2 = groups[2] ?? 0;
  const g6 = groups[6] ?? 0;
  const g7 = groups[7] ?? 0;

  const highZero =
    groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0;

  // IPv4-mapped (::ffff:a.b.c.d) — classify by the embedded IPv4.
  if (highZero && groups[5] === 0xffff) {
    return classifyIpv4(embeddedIpv4(g6, g7));
  }

  // IPv4-compatible (::a.b.c.d, deprecated) — the low 32 bits are the v4.
  // The all-zero (unspecified) and ::1 (loopback) cases were handled above,
  // so anything left with an all-zero top embeds a real v4.
  if (highZero && groups[5] === 0) {
    return classifyIpv4(embeddedIpv4(g6, g7));
  }

  // NAT64 well-known prefix 64:ff9b::/96 — the low 32 bits embed a v4. An
  // internal embedded v4 makes the whole address that category; a public
  // one is a legitimate NAT64 address to a public host (falls through).
  if (
    g0 === 0x0064 &&
    g1 === 0xff9b &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0
  ) {
    const embedded = classifyIpv4(embeddedIpv4(g6, g7));
    if (embedded !== 'public') return embedded;
  }

  // 6to4 2002::/16 — bits 16..47 (groups[1], groups[2]) embed the v4. Same
  // rule: block only when the wrapped v4 is internal.
  if (g0 === 0x2002) {
    const embedded = classifyIpv4(embeddedIpv4(g1, g2));
    if (embedded !== 'public') return embedded;
  }

  if ((g0 & 0xfe00) === 0xfc00) return 'unique-local';
  if ((g0 & 0xffc0) === 0xfe80) return 'link-local';
  return 'public';
}

// Classify an IP-literal address string. Returns null when the input is
// not an IP literal at all (a DNS hostname), so callers can distinguish
// "hostname, resolve it" from "public IP, allowed".
export function classifyAddress(address: string): AddressCategory | null {
  const raw = address.trim().toLowerCase();
  if (raw.length === 0) return null;
  const noZone = raw.includes('%') ? (raw.split('%')[0] ?? raw) : raw;
  const v4 = parseIpv4(noZone);
  if (v4) return classifyIpv4(v4);
  if (noZone.includes(':')) {
    const v6 = parseIpv6(noZone);
    return v6 ? classifyIpv6(v6) : null;
  }
  return null;
}

// True when a resolved IP address falls in a blocked (non-public) range.
export function isBlockedAddress(address: string): boolean {
  const category = classifyAddress(address);
  return category !== null && category !== 'public';
}

// Given the full set of addresses a hostname resolves to, return the
// first one in a blocked range (SSRF rejects if ANY resolved IP is
// internal — a defense against split-horizon / multi-record rebinding).
export function firstBlockedAddress(
  addresses: readonly string[],
): { readonly address: string; readonly category: AddressCategory } | null {
  for (const address of addresses) {
    const category = classifyAddress(address);
    if (category !== null && category !== 'public') return { address, category };
  }
  return null;
}

// Strip a single trailing '.' from a hostname. WHATWG preserves the
// fully-qualified trailing dot (new URL('http://metadata.google.internal./')
// .hostname === 'metadata.google.internal.'), so 'localhost.' and
// 'metadata.google.internal.' would otherwise evade the exact-name /
// suffix / IP-literal checks below. pluginFetch (egress.ts) has no DNS
// backstop, so this normalization is its sole internal-address defense.
function stripTrailingDot(host: string): string {
  return host.endsWith('.') ? host.slice(0, -1) : host;
}

// Syntactic host check (no DNS): blocks known-internal names and any
// host that is itself a blocked IP literal. This is the fast, pure gate
// applied to every URL and every redirect hop; the DNS-resolution gate
// (adapter) catches hostnames that resolve to internal IPs.
export function isBlockedHostname(host: string): boolean {
  const h = stripTrailingDot(host.trim().toLowerCase());
  if (h.length === 0) return true;
  const bare = h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h;
  if (BLOCKED_HOSTNAME_EXACT.has(h) || BLOCKED_HOSTNAME_EXACT.has(bare)) return true;
  if (h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  const category = classifyAddress(bare);
  return category !== null && category !== 'public';
}

// Syntactic validity check for a would-be public website hostname. Used
// where a URL is only being recorded/validated (not yet fetched), e.g.
// the onboarder's normalizeWebsiteUrl. Rejects blocked internal targets,
// bare single-label names, and blocked IP literals; allows public IPs
// and dotted domain names. The authoritative SSRF defense still runs at
// fetch time via ssrfSafeFetch.
export function isPubliclyRoutableHostname(host: string): boolean {
  const h = stripTrailingDot(host.trim().toLowerCase());
  if (h.length === 0) return false;
  if (isBlockedHostname(h)) return false;
  const bare = h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h;
  const category = classifyAddress(bare);
  if (category !== null) {
    // IP literal — only public addresses are acceptable.
    return category === 'public';
  }
  // Hostname — require at least one dot (a registrable domain), rejecting
  // bare single-label names like "intranet".
  return h.includes('.');
}
