// Pricing model domain types. Used by:
//   - the pricing-bootstrap agent to express its proposal,
//   - the operator review UX to render and edit the model,
//   - the queued action's payload (v0 stores the proposal in
//     actions.payload until 7e introduces a dedicated active table).
//
// Money is integer cents. ISO 4217 currency. We do not represent tax,
// surcharges, or discounts here — those layer on top in the
// operator-configured policy and on individual quotes; this model is
// the *list price* the operator advertises.

export type PricingUnit = 'flat' | 'hourly' | 'per_unit' | 'by_quote';

export interface PricingEntry {
  // Display name as the operator names it ("Drain unclog") — not a SKU.
  readonly serviceName: string;
  // Optional grouping ("Plumbing — repair", "Plumbing — install"). Used
  // for review UI; not load-bearing for matching.
  readonly category: string | null;
  readonly unit: PricingUnit;
  // Single posted price; null for ranges or by_quote.
  readonly amountCents: number | null;
  // Inclusive range bounds when the operator advertises "$150–$300";
  // null if a single price is posted or quote-on-request.
  readonly amountMinCents: number | null;
  readonly amountMaxCents: number | null;
  // Free-form caveats the agent observed: "after-hours surcharge",
  // "parts billed separately", "first hour minimum", etc.
  readonly notes: string | null;
  // Where the agent got this entry — drives operator confidence and
  // is later used as a training signal for the apprentice (v0.5+).
  readonly source: 'website' | 'invoice_history' | 'inferred';
}

export interface PricingProposal {
  readonly entries: readonly PricingEntry[];
  // ISO 4217. Defaults to 'USD' when the agent can't determine it.
  readonly currency: string;
  // Model-level notes the agent surfaces to the operator: "your site
  // doesn't post prices for X; I inferred from invoice history" or
  // "I noticed two services that look like duplicates."
  readonly notes: string | null;
  // The pages the agent considered — operator can verify the source.
  readonly scrapeUrls: readonly string[];
  // How many invoice line items the agent saw (cross-reference signal).
  readonly invoiceSampleSize: number;
  // Self-reported by the agent; v0.5 apprentice replaces this.
  readonly modelConfidence: number;
  // One-paragraph explanation for the operator: "I read the rates page
  // and confirmed against your last 50 invoices; here's what stood out."
  readonly reasoning: string;
}
