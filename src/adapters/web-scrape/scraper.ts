// Minimal website scraper for the pricing-bootstrap agent.
//
// Bounded, polite, and intentionally narrow in scope: fetch the
// landing page, find the handful of links that look like pricing /
// services / rates / book pages, and follow them up to a hard cap.
// Returns plain-text content with HTML tags stripped. Real DOM-aware
// parsing is overkill for v0; the LLM tolerates messy text just fine
// and adding cheerio for one consumer is a footprint hit we don't
// need yet.
//
// Caveats — these are deliberate v0 limits, not bugs:
//   - JavaScript-rendered content (SPAs) won't be visible. Most
//     small-business sites are server-rendered or static.
//   - robots.txt is not consulted. The operator owns the site they're
//     pointing us at; we're scraping on their behalf with their consent.
//   - We do not normalize URLs aggressively (no canonical-link parsing,
//     no trailing-slash dedup beyond the obvious). Cap on max pages
//     means worst case is "we scraped the same page twice."

import type {
  ScrapeArgs,
  ScrapeError,
  ScrapeResult,
  ScrapedPage,
} from '../../domain/web-scrape.js';
import { readCappedText, ssrfSafeFetch } from '../net/ssrf-safe-fetch.js';

// Re-export the pure types from domain/ so existing importers of the
// adapter (which historically owned these types) keep working. The
// canonical definitions now live in src/domain/web-scrape.ts so the
// pricing-bootstrap agent can depend on them without importing adapters/
// (GAP-F-010 module boundary).
export type {
  ScrapeArgs,
  ScrapeError,
  ScrapeResult,
  ScrapedPage,
  Scraper,
} from '../../domain/web-scrape.js';

const DEFAULT_MAX_PAGES = 5;
const DEFAULT_MAX_BYTES_PER_PAGE = 200_000;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_USER_AGENT = 'reeve.tools/0.0 (+https://reeve.tools)';

// Hint patterns — link text or URL path containing these tokens is a
// candidate to follow. Conservative on purpose: we'd rather miss a
// pricing page than crawl the whole site.
const PRICING_LINK_HINTS: readonly string[] = [
  'pric',
  'rate',
  'service',
  'book',
  'quote',
  'estimate',
  'fee',
  'cost',
];

export async function scrapeWebsite(args: ScrapeArgs): Promise<ScrapeResult> {
  const maxPages = args.maxPages ?? DEFAULT_MAX_PAGES;
  const maxBytes = args.maxBytesPerPage ?? DEFAULT_MAX_BYTES_PER_PAGE;
  const timeoutMs = args.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const userAgent = args.userAgent ?? DEFAULT_USER_AGENT;

  const startUrl = normalizeUrl(args.startUrl);
  const visited = new Set<string>();
  const pages: ScrapedPage[] = [];
  const errors: ScrapeError[] = [];

  // Production (no injected transport) uses ssrfSafeFetch's pinned
  // node:http(s) path with the real-DNS guard on. Only a caller that injects
  // its own transport (tests/dev) forwards fetchImpl + skipDnsGuard, so no
  // real DNS is attempted there. The DNS guard is NEVER disabled in
  // production, regardless of transport injection.
  const deps: FetchPageDeps = {
    ...(args.fetchImpl ? { fetchImpl: args.fetchImpl } : {}),
    userAgent,
    timeoutMs,
    maxBytes,
  };

  // Step 1: fetch the start page.
  const startPage = await fetchPage(startUrl, deps);
  if (startPage.kind === 'ok') {
    pages.push(startPage.page);
    visited.add(startUrl);
  } else {
    errors.push({ url: startUrl, error: startPage.error });
    return { pages, errors };
  }

  // Step 2: discover candidate links from the start page.
  const candidates = extractCandidateLinks(startPage.html, startUrl)
    .filter((u) => !visited.has(u))
    .slice(0, maxPages - 1);

  // Step 3: fetch each candidate. Sequential — small N, polite rate.
  for (const url of candidates) {
    if (pages.length >= maxPages) break;
    const result = await fetchPage(url, deps);
    if (result.kind === 'ok') {
      pages.push(result.page);
      visited.add(url);
    } else {
      errors.push({ url, error: result.error });
    }
  }

  return { pages, errors };
}

interface FetchPageDeps {
  // Injected transport (tests/dev). Absent → ssrfSafeFetch's pinned
  // production path with the real-DNS guard. Present → skipDnsGuard is
  // forwarded so no real DNS is attempted.
  readonly fetchImpl?: typeof fetch;
  readonly userAgent: string;
  readonly timeoutMs: number;
  readonly maxBytes: number;
}

type FetchPageResult =
  | { kind: 'ok'; page: ScrapedPage; html: string }
  | { kind: 'err'; error: string };

async function fetchPage(url: string, deps: FetchPageDeps): Promise<FetchPageResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs);
  try {
    // SSRF-safe fetch: scheme allowlist, DNS range-deny, and manual
    // redirect re-validation (a 3xx to an internal host is rejected, not
    // followed). Throws SsrfBlockedError on a blocked target, which the
    // catch below turns into a per-URL error so the crawl continues.
    const response = await ssrfSafeFetch(url, {
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl, skipDnsGuard: true } : {}),
      signal: controller.signal,
      init: {
        headers: {
          'user-agent': deps.userAgent,
          accept: 'text/html,application/xhtml+xml',
        },
      },
    });

    if (!response.ok) {
      return { kind: 'err', error: `HTTP ${response.status}` };
    }

    const contentType = response.headers.get('content-type') ?? '';
    if (!/text\/html|application\/xhtml/i.test(contentType)) {
      return { kind: 'err', error: `non-html content-type: ${contentType || 'unknown'}` };
    }

    // Stream the body with a hard byte cap instead of buffering the whole
    // response then slicing — a 50MB page never lands in memory.
    const html = await readCappedText(response, deps.maxBytes, { onExceed: 'truncate' });
    const title = extractTitle(html);
    const text = htmlToText(html);
    return {
      kind: 'ok',
      html,
      page: {
        url,
        title,
        text,
        fetchedAt: new Date(),
        httpStatus: response.status,
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { kind: 'err', error: msg };
  } finally {
    clearTimeout(timer);
  }
}

// Strips HTML to plain text. Drops <script>, <style>, and comments
// entirely; collapses whitespace; preserves paragraph breaks coarsely
// by mapping block elements to newlines.
export function htmlToText(html: string): string {
  let s = html;
  s = s.replace(/<!--[\s\S]*?-->/g, '');
  s = s.replace(/<script[\s\S]*?<\/script>/gi, '');
  s = s.replace(/<style[\s\S]*?<\/style>/gi, '');
  s = s.replace(/<noscript[\s\S]*?<\/noscript>/gi, '');
  // Block boundaries → paragraph breaks. Matters because the LLM uses
  // line breaks as soft structure.
  s = s.replace(/<\/(p|div|li|h[1-6]|tr|article|section|header|footer|br)\s*>/gi, '\n');
  s = s.replace(/<br\s*\/?\s*>/gi, '\n');
  // Strip remaining tags.
  s = s.replace(/<[^>]+>/g, '');
  // Decode the handful of entities that show up most in body copy.
  s = decodeEntities(s);
  // Collapse runs of whitespace but keep paragraph breaks.
  s = s.replace(/[ \t\r\f]+/g, ' ');
  s = s.replace(/[ \t]*\n[ \t]*/g, '\n');
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(Number.parseInt(n, 16)));
}

export function extractTitle(html: string): string | null {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!match?.[1]) return null;
  const decoded = decodeEntities(match[1]).replace(/\s+/g, ' ').trim();
  return decoded.length > 0 ? decoded : null;
}

// Returns absolute URLs whose link text or path matches one of the
// pricing-page hints, restricted to the operator's own site. We
// allow subdomains of the registered domain (e.g., `booking.example.com`
// linked from `example.com`) because small-business sites often
// segregate booking, scheduling, or pricing widgets onto a subdomain.
// We do not allow links into third-party booking providers (Calendly,
// Acuity, Squarespace's hosted domains) — that content can confuse
// the LLM about whose pricing it's reading.
//
// v0 limitation: registered-domain detection uses the trailing-two-labels
// heuristic, which is wrong for ccTLD second-level domains like `.co.uk`.
// In that case the scraper will be over-permissive (allows any
// `*.co.uk` host). Acceptable pre-launch; revisit when we onboard a
// non-US operator. Use of a Public Suffix List is the correct fix.
export function extractCandidateLinks(html: string, baseUrl: string): string[] {
  const found = new Map<string, true>();
  const base = new URL(baseUrl);
  const allowedDomain = registrableDomain(base.host);
  const linkPattern = /<a\s+[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;

  for (const match of html.matchAll(linkPattern)) {
    const href = match[1];
    const inner = match[2] ?? '';
    if (!href || href.startsWith('#') || href.startsWith('mailto:') || href.startsWith('tel:')) {
      continue;
    }
    const linkText = htmlToText(inner).toLowerCase();
    let absolute: URL;
    try {
      absolute = new URL(href, base);
    } catch {
      continue;
    }
    if (absolute.protocol !== 'http:' && absolute.protocol !== 'https:') continue;
    if (!hostInDomain(absolute.host, allowedDomain)) continue;

    const path = absolute.pathname.toLowerCase();
    const matchesPath = PRICING_LINK_HINTS.some((hint) => path.includes(hint));
    const matchesText = PRICING_LINK_HINTS.some((hint) => linkText.includes(hint));
    if (matchesPath || matchesText) {
      // Drop fragment and trailing slash for naive dedup.
      absolute.hash = '';
      const normalized = absolute.href.replace(/\/+$/, '');
      found.set(normalized, true);
    }
  }

  return Array.from(found.keys());
}

function normalizeUrl(input: string): string {
  const u = new URL(input);
  u.hash = '';
  return u.href;
}

// Trailing-two-labels heuristic. Wrong for ccTLD second-level domains
// (`.co.uk`, `.com.au`); correct for `.com`, `.net`, `.org`, `.io`,
// `.business`, etc. — i.e., everything our v0 design partner pool will
// hit.
function registrableDomain(host: string): string {
  const labels = host.toLowerCase().split('.');
  if (labels.length <= 2) return labels.join('.');
  return labels.slice(-2).join('.');
}

function hostInDomain(host: string, domain: string): boolean {
  const h = host.toLowerCase();
  return h === domain || h.endsWith(`.${domain}`);
}
