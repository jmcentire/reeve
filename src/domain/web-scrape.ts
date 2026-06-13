// Pure types for the website-scrape capability the pricing-bootstrap
// agent consumes. These live in domain/ (not adapters/) so the agent —
// which the module-boundary rules forbid from importing adapters/ — can
// type its injected scraper dependency without reaching into the
// adapter. The fetch-based implementation (and its re-export of these
// types) lives in src/adapters/web-scrape/.
//
// Boundary note (GAP-F-010): before this split, agents/pricing-bootstrap.ts
// imported the concrete scrapeWebsite VALUE from adapters/web-scrape,
// violating the agents↛adapters rule. The implementation is now injected
// (the jobs layer wires the real scraper); only these pure types cross
// into the agent, and types are domain-legal.

export interface ScrapedPage {
  readonly url: string;
  readonly title: string | null;
  readonly text: string;
  readonly fetchedAt: Date;
  readonly httpStatus: number;
}

export interface ScrapeError {
  readonly url: string;
  readonly error: string;
}

export interface ScrapeArgs {
  readonly startUrl: string;
  readonly maxPages?: number;
  readonly maxBytesPerPage?: number;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly userAgent?: string;
}

export interface ScrapeResult {
  readonly pages: readonly ScrapedPage[];
  readonly errors: readonly ScrapeError[];
}

// Injectable scraper signature. Default uses the real fetch-based scraper
// (wired in the jobs layer); tests pass a function returning a canned
// ScrapeResult.
export type Scraper = (args: ScrapeArgs) => Promise<ScrapeResult>;
