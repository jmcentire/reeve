// B2B customer enrichment. Used by the receptionist's commercial-
// vs-residential disposition (a B2B operator's customer who turns
// out to be a Fortune 500 company gets a different draft tone than
// "Jane in apt 3B"), and by the scheduler for enterprise-account
// SLA treatment.
//
// Production adapters (each behind its own implementation file):
//   - Apollo (paid; lookup by email or domain)
//   - People Data Labs (paid; lookup by email/phone/LinkedIn URL)
//   - Clearbit (acquired by HubSpot; via HubSpot API)
//
// Each provider has its own quirks; reeve's interface is the
// minimum common shape. Memory implementation for tests.
//
// PII NOTE: enrichment data is third-party derived and may be
// stale, incorrect, or include data the customer doesn't realize
// is public. Reeve's policy: enrichment is a hint to the agent,
// never user-visible without an operator's explicit display
// consent. Per Ledger field classification, enriched fields are
// INTERNAL — never egressed to T1/T2 plugins.

export interface PersonEnrichment {
  // Inputs that produced this enrichment.
  readonly inputEmail?: string;
  readonly inputPhone?: string;

  readonly fullName?: string;
  readonly firstName?: string;
  readonly lastName?: string;
  readonly title?: string;
  readonly seniority?:
    | 'individual'
    | 'manager'
    | 'director'
    | 'vp'
    | 'c_suite'
    | 'owner'
    | 'unknown';
  readonly linkedinUrl?: string;

  // Company at the time of enrichment (snapshot — may go stale).
  readonly company?: CompanyEnrichment;

  // Provider that generated this record + when.
  readonly source: string;
  readonly fetchedAt: Date;
  // Provider-supplied confidence 0–1, when available.
  readonly confidence?: number;
}

export interface CompanyEnrichment {
  readonly name?: string;
  readonly domain?: string;
  readonly industry?: string;
  readonly employeeCountRange?:
    | '1-10'
    | '11-50'
    | '51-200'
    | '201-500'
    | '501-1000'
    | '1001-5000'
    | '5001-10000'
    | '10000+'
    | 'unknown';
  readonly annualRevenueRangeUsd?:
    | '<1M'
    | '1M-10M'
    | '10M-50M'
    | '50M-200M'
    | '200M-1B'
    | '1B+'
    | 'unknown';
  readonly headquartersCity?: string;
  readonly headquartersState?: string;
  readonly headquartersCountry?: string;
  readonly funding?: {
    readonly totalRaisedUsd?: number;
    readonly latestRoundType?: string;
    readonly latestRoundDate?: string;
  };
}

export interface EnrichmentAdapter {
  // Look up a person by email. Returns null when no enrichment is
  // available (out-of-network, opt-out, paid-tier-required).
  byEmail(email: string): Promise<PersonEnrichment | null>;

  // Look up a person by phone (E.164). Lower hit rate than email;
  // some providers don't support it.
  byPhone(phoneE164: string): Promise<PersonEnrichment | null>;

  // Look up a company by domain. Used for B2B operators that need
  // company-level signal even when the inquiring person isn't
  // resolvable (e.g., a generic info@ address).
  byDomain(domain: string): Promise<CompanyEnrichment | null>;
}
