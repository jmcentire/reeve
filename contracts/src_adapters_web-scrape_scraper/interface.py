# === Web Scraper (src_adapters_web-scrape_scraper) v1 ===
# Minimal website scraper for the pricing-bootstrap agent. Fetches a landing page and follows pricing-related links up to a hard cap (default 5 pages). Returns plain-text content with HTML tags stripped. Designed to be bounded, polite, and narrow in scope. Does not handle JavaScript-rendered content, does not consult robots.txt (assumes operator consent), and uses naive URL normalization.

# Module invariants:
#   - DEFAULT_MAX_PAGES = 5
#   - DEFAULT_MAX_BYTES_PER_PAGE = 200000
#   - DEFAULT_TIMEOUT_MS = 10000
#   - DEFAULT_USER_AGENT = 'reeve.tools/0.0 (+https://reeve.tools)'
#   - PRICING_LINK_HINTS = ['pric', 'rate', 'service', 'book', 'quote', 'estimate', 'fee', 'cost']
#   - Scraper does not consult robots.txt (assumes operator consent)
#   - Scraper does not handle JavaScript-rendered content (SPAs)
#   - URL normalization is naive (no canonical-link parsing, basic trailing-slash dedup)
#   - Registered domain detection uses trailing-two-labels heuristic (wrong for ccTLD second-level domains)
#   - Fetches are sequential, not parallel (politeness constraint)
#   - Only http: and https: protocols are allowed for candidate links

class ScrapedPage:
    """A successfully fetched and parsed page"""
    url: string                              # required, The URL that was fetched
    title: string | null                     # required, Extracted page title from <title> tag, null if not found or empty
    text: string                             # required, Plain-text content with HTML tags stripped
    fetchedAt: Date                          # required, Timestamp when the page was fetched
    httpStatus: number                       # required, HTTP status code from the response

class ScrapeError:
    """An error encountered while fetching a URL"""
    url: string                              # required, The URL that failed
    error: string                            # required, Error message describing the failure

class ScrapeArgs:
    """Arguments for the scrapeWebsite function"""
    startUrl: string                         # required, The initial URL to begin scraping
    maxPages: number = 5                     # optional, Maximum number of pages to fetch
    maxBytesPerPage: number = 200000         # optional, Maximum bytes to read from each page
    timeoutMs: number = 10000                # optional, Timeout in milliseconds for each fetch
    fetchImpl: typeof fetch = None           # optional, Custom fetch implementation (for testing)
    userAgent: string = reeve.tools/0.0 (+https://reeve.tools) # optional, User-Agent header value

class ScrapeResult:
    """Result of scraping a website"""
    pages: ScrapedPage[]                     # required, Successfully scraped pages
    errors: ScrapeError[]                    # required, Errors encountered during scraping

class FetchPageDeps:
    """Dependencies for fetching a single page"""
    fetchImpl: typeof fetch                  # required
    userAgent: string                        # required
    timeoutMs: number                        # required
    maxBytes: number                         # required

FetchPageResult = { kind: 'ok'; page: ScrapedPage; html: string } | { kind: 'err'; error: string }

async def scrapeWebsite(
    args: ScrapeArgs,
) -> Promise<ScrapeResult>:
    """
    Scrapes a website starting from startUrl, following pricing-related links up to maxPages. Fetches the landing page first; if successful, extracts candidate links matching PRICING_LINK_HINTS and fetches them sequentially. Returns both successful pages and errors encountered.

    Preconditions:
      - args.startUrl must be a valid URL parseable by URL constructor

    Postconditions:
      - Result contains at most maxPages (default 5) scraped pages
      - All returned page URLs are normalized (no fragment)
      - pages array contains unique URLs (visited set prevents duplicates)
      - If start page fails, returns immediately with empty pages array and one error
      - Candidate links are restricted to the same registrable domain (with subdomains allowed)

    Errors:
      - InvalidStartUrl (Error): startUrl cannot be parsed as a URL by normalizeUrl
          message: URL constructor throws
      - StartPageFetchFailure (ScrapeError in errors array): Initial fetch of startUrl fails
          url: startUrl
          error: error message

    Side effects: Makes HTTP GET requests to startUrl and discovered candidate URLs, Sequential network calls (not parallel) for politeness
    Idempotent: no
    """
    ...

async def fetchPage(
    url: string,
    deps: FetchPageDeps,
) -> Promise<FetchPageResult>:
    """
    Fetches a single URL and parses it into a ScrapedPage. Sets up an abort controller with timeout, validates response status and content-type, truncates content to maxBytes, extracts title and converts HTML to plain text. Returns a discriminated union indicating success or failure.

    Preconditions:
      - url is a valid URL string
      - deps.timeoutMs > 0
      - deps.maxBytes >= 0

    Postconditions:
      - If successful, result.kind === 'ok' and result.page contains url, title, text, fetchedAt, httpStatus
      - If successful, result.html contains the raw (possibly truncated) HTML
      - If failed, result.kind === 'err' and result.error contains error message
      - HTML content is truncated to deps.maxBytes if longer
      - Timeout timer is always cleared (in finally block)

    Errors:
      - HttpNonOk (FetchPageResult with kind='err'): response.ok is false
          error: HTTP {status}
      - NonHtmlContentType (FetchPageResult with kind='err'): Content-Type header does not match text/html or application/xhtml+xml
          error: non-html content-type: {contentType}
      - FetchTimeout (FetchPageResult with kind='err'): Fetch exceeds deps.timeoutMs
          error: AbortError message
      - NetworkError (FetchPageResult with kind='err'): Fetch throws (network error, DNS failure, etc.)
          error: err.message or String(err)

    Side effects: Makes HTTP GET request to url with User-Agent and Accept headers, Sets up AbortController and timeout timer
    Idempotent: no
    """
    ...

def htmlToText(
    html: string,
) -> string:
    """
    Strips HTML to plain text by removing comments, script, style, and noscript tags; converting block elements to newlines; stripping all remaining tags; decoding HTML entities; and collapsing whitespace while preserving paragraph breaks.

    Postconditions:
      - Returns trimmed plain text with no HTML tags
      - HTML comments, <script>, <style>, <noscript> are completely removed
      - Block elements (p, div, li, h1-h6, tr, article, section, header, footer, br) are replaced with newlines
      - HTML entities are decoded
      - Multiple spaces/tabs collapsed to single space
      - Multiple newlines (3+) collapsed to double newline
      - Leading and trailing whitespace removed

    Side effects: none
    Idempotent: no
    """
    ...

def decodeEntities(
    s: string,
) -> string:
    """
    Decodes common HTML entities including named entities (nbsp, amp, lt, gt, quot, apos) and numeric entities (decimal and hexadecimal character references).

    Postconditions:
      - Common HTML entities (&nbsp;, &amp;, &lt;, &gt;, &quot;, &#39;, &apos;) are replaced with their characters
      - Decimal numeric entities (&#N;) are converted using String.fromCodePoint
      - Hexadecimal numeric entities (&#xN;) are converted using String.fromCodePoint

    Side effects: none
    Idempotent: no
    """
    ...

def extractTitle(
    html: string,
) -> string | null:
    """
    Extracts and decodes the content of the <title> tag from HTML. Returns null if no title tag found or if the decoded content is empty after trimming.

    Postconditions:
      - Returns null if no <title> tag found or if content is empty after decoding and trimming
      - Returns decoded title with whitespace normalized to single spaces and trimmed
      - Case-insensitive match for <title> tag

    Side effects: none
    Idempotent: no
    """
    ...

def extractCandidateLinks(
    html: string,
    baseUrl: string,
) -> string[]:
    """
    Extracts absolute URLs from HTML anchor tags where the link text or path contains pricing-related hints (pric, rate, service, book, quote, estimate, fee, cost). Restricts results to the same registrable domain (including subdomains). Returns deduplicated normalized URLs (no fragment, trailing slash removed).

    Preconditions:
      - baseUrl must be a valid URL parseable by URL constructor

    Postconditions:
      - Returns only http: or https: URLs
      - All URLs are absolute
      - All URLs are within the same registrable domain as baseUrl (subdomains allowed)
      - All URLs match at least one PRICING_LINK_HINT in path or link text
      - URLs are deduplicated (no fragments, trailing slashes removed)
      - Skips anchor-only (#), mailto:, and tel: links
      - Invalid URLs (URL constructor throws) are skipped

    Side effects: none
    Idempotent: no
    """
    ...

def normalizeUrl(
    input: string,
) -> string:
    """
    Normalizes a URL by removing the fragment identifier (#hash).

    Preconditions:
      - input must be a valid URL parseable by URL constructor

    Postconditions:
      - Returns URL with fragment removed
      - URL.hash is set to empty string

    Errors:
      - InvalidUrl (Error): input cannot be parsed by URL constructor
          message: URL constructor throws

    Side effects: none
    Idempotent: no
    """
    ...

def registrableDomain(
    host: string,
) -> string:
    """
    Extracts the registrable domain using a trailing-two-labels heuristic. Returns the last two labels of the hostname. NOTE: This is incorrect for ccTLD second-level domains like .co.uk, .com.au (v0 limitation documented in code).

    Postconditions:
      - Returns lowercased domain
      - If host has 2 or fewer labels, returns the entire host
      - If host has more than 2 labels, returns the last 2 labels joined by dot

    Side effects: none
    Idempotent: no
    """
    ...

def hostInDomain(
    host: string,
    domain: string,
) -> boolean:
    """
    Checks if a host is within a given domain. Returns true if host exactly matches domain or is a subdomain of domain (ends with .domain).

    Postconditions:
      - Returns true if lowercased host equals domain
      - Returns true if lowercased host ends with '.{domain}'
      - Otherwise returns false

    Side effects: none
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['ScrapedPage', 'ScrapeError', 'ScrapeArgs', 'ScrapeResult', 'FetchPageDeps', 'FetchPageResult', 'scrapeWebsite', 'Error', 'ScrapeError in errors array', 'fetchPage', "FetchPageResult with kind='err'", 'htmlToText', 'decodeEntities', 'extractTitle', 'extractCandidateLinks', 'normalizeUrl', 'registrableDomain', 'hostInDomain']
