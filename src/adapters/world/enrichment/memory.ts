// Memory enrichment adapter. Tests inject (email/phone/domain →
// enrichment) mappings. Production wires Apollo/PDL/Clearbit
// behind the same interface; the swap is a config change, not a
// code change.

import type {
  CompanyEnrichment,
  EnrichmentAdapter,
  PersonEnrichment,
} from './interface.js';

export class MemoryEnrichmentAdapter implements EnrichmentAdapter {
  readonly #byEmail = new Map<string, PersonEnrichment>();
  readonly #byPhone = new Map<string, PersonEnrichment>();
  readonly #byDomain = new Map<string, CompanyEnrichment>();

  __setPersonByEmail(email: string, person: PersonEnrichment): void {
    this.#byEmail.set(email.toLowerCase(), person);
  }
  __setPersonByPhone(phoneE164: string, person: PersonEnrichment): void {
    this.#byPhone.set(phoneE164, person);
  }
  __setCompanyByDomain(domain: string, company: CompanyEnrichment): void {
    this.#byDomain.set(domain.toLowerCase(), company);
  }
  __reset(): void {
    this.#byEmail.clear();
    this.#byPhone.clear();
    this.#byDomain.clear();
  }

  async byEmail(email: string): Promise<PersonEnrichment | null> {
    return this.#byEmail.get(email.toLowerCase()) ?? null;
  }

  async byPhone(phoneE164: string): Promise<PersonEnrichment | null> {
    return this.#byPhone.get(phoneE164) ?? null;
  }

  async byDomain(domain: string): Promise<CompanyEnrichment | null> {
    return this.#byDomain.get(domain.toLowerCase()) ?? null;
  }
}

// Stub adapter for production — surfaces a typed null until a real
// provider is wired. Existing callers handle null gracefully (the
// receptionist's commercial-vs-residential disposition just defaults
// to the conservative branch when enrichment is absent).
export class UnconfiguredEnrichmentAdapter implements EnrichmentAdapter {
  async byEmail(_email: string): Promise<null> {
    return null;
  }
  async byPhone(_phoneE164: string): Promise<null> {
    return null;
  }
  async byDomain(_domain: string): Promise<null> {
    return null;
  }
}
