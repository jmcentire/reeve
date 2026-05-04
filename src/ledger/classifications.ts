// Ledger — field-level data classification (#92).
//
// Reeve's domain types carry implicit sensitivity levels: a Customer
// row contains PII; a Message body may contain PHI when the tenant
// has HIPAA mode active; a TenantPolicy is INTERNAL but never
// secret. Today these classifications live as natural-language
// notes in schema_hints.yaml and as ad-hoc redaction lists in
// observability/pii-fields.ts. Ledger formalizes them as a
// machine-readable TS map keyed by (domain_type, field_name) so
// any consumer (plugin egress, projection filters, structured
// log scrubbers) can ask "what's the sensitivity of this field?"
// and get one canonical answer.
//
// Levels (ordered from most to least sensitive — comparison via
// CLASSIFICATION_RANK):
//   - SECRET — credentials, API keys, signing material. Never
//     leaves the tenant boundary, never logs, never reaches a
//     plugin context.
//   - PHI — Protected Health Information per HIPAA. Reeve only
//     processes PHI when a tenant has HIPAA mode active; absent
//     that mode, this level is unused.
//   - PII — Personally Identifiable Information: names, emails,
//     phone numbers, message bodies/subjects.
//   - INTERNAL — Reeve's own state: action types, dispositions,
//     phase, review classes. Visible to the operator and (when
//     manifest-allowed) to T0+ plugins; not customer-facing.
//   - PUBLIC — schema constants, plugin manifests, vertical-
//     archetype names. Safe to publish anywhere.
//
// What this is NOT (yet):
//   - A runtime gate. The Plugin SDK egress filter and the
//     projection registry will consume Ledger to gate field
//     visibility per plugin tier (T0 sees PUBLIC+INTERNAL, T1
//     sees +PII, T2 sees +PHI). Wiring those callsites is the
//     work that closes the loop, planned for Plugin SDK Slice 4+.
//   - A column-level DB classifier. Postgres columns aren't
//     classified directly; Ledger keys on the *domain type*
//     (e.g. `Customer.displayName`) which maps 1:1 to a column
//     in v0.5. If a domain field someday spans multiple columns
//     or aggregates, the domain-level entry is still the
//     authority — the columns inherit.
//   - Tied to the Sentinel sidecar. The eventual Ledger sidecar
//     (~/Code/ledger, Python) consumes this same data via a
//     YAML export; until that lands, the in-process map is the
//     source of truth.

export type Classification = 'PUBLIC' | 'INTERNAL' | 'PII' | 'PHI' | 'SECRET';

// Strict ordering. Higher number = more sensitive. Used by callers
// who want "the highest classification of any field in this object"
// (e.g., when redacting a payload, take max(classifications) and
// blanket-redact the whole thing if it crosses a threshold).
export const CLASSIFICATION_RANK: Readonly<Record<Classification, number>> = {
  PUBLIC: 0,
  INTERNAL: 1,
  PII: 2,
  PHI: 3,
  SECRET: 4,
};

// Compare two classifications. Returns -1 / 0 / 1 like a sort
// comparator. Useful for `Math.max(...classifications)` style
// reductions.
export function compareClassifications(a: Classification, b: Classification): number {
  return CLASSIFICATION_RANK[a] - CLASSIFICATION_RANK[b];
}

// Take the most-sensitive classification from a list. Empty list
// returns 'PUBLIC' (the safe default for "no classification known").
export function mostSensitive(items: readonly Classification[]): Classification {
  let cur: Classification = 'PUBLIC';
  for (const c of items) {
    if (CLASSIFICATION_RANK[c] > CLASSIFICATION_RANK[cur]) cur = c;
  }
  return cur;
}

// Per-(domain type, field) classifications. Mirrors the structure of
// schema_hints.yaml::typescript_models.canonical_models. Domain types
// missing from this map default to INTERNAL — explicit registration
// is the only path to PUBLIC, and PII/PHI/SECRET MUST be declared.
//
// Keep this map sorted alphabetically by domain type to minimize
// merge conflicts as new fields land.
export const FIELD_CLASSIFICATIONS: Readonly<
  Record<string, Readonly<Record<string, Classification>>>
> = {
  Action: {
    actionId: 'INTERNAL',
    tenantId: 'INTERNAL',
    actionType: 'INTERNAL',
    proposedBy: 'INTERNAL',
    reviewClass: 'INTERNAL',
    confidence: 'INTERNAL',
    disposition: 'INTERNAL',
    // payload + payloadFinal vary by actionType; conservative
    // default is PII because most action types embed message
    // body / customer contact / appointment details.
    payload: 'PII',
    payloadFinal: 'PII',
    rationale: 'INTERNAL',
    shippedAt: 'INTERNAL',
    externalSendId: 'INTERNAL',
  },

  Booking: {
    bookingId: 'INTERNAL',
    tenantId: 'INTERNAL',
    customerId: 'INTERNAL',
    scheduledAt: 'PII', // appointment time + customer is identifying
    durationMinutes: 'INTERNAL',
    status: 'INTERNAL',
    notes: 'PII',
  },

  ChatTurn: {
    id: 'INTERNAL',
    tenantId: 'INTERNAL',
    operatorId: 'INTERNAL',
    role: 'INTERNAL',
    content: 'PII', // operator may type customer names, addresses
    payload: 'PII',
    createdAt: 'INTERNAL',
  },

  ComplianceComponent: {
    tenantId: 'INTERNAL',
    componentId: 'INTERNAL',
    active: 'INTERNAL',
    config: 'INTERNAL',
    activatedAt: 'INTERNAL',
  },

  Customer: {
    customerId: 'INTERNAL',
    tenantId: 'INTERNAL',
    displayName: 'PII',
    notes: 'PII',
  },

  CustomerEmail: {
    customerId: 'INTERNAL',
    tenantId: 'INTERNAL',
    email: 'PII',
    verifiedAt: 'INTERNAL',
  },

  CustomerPhone: {
    customerId: 'INTERNAL',
    tenantId: 'INTERNAL',
    phoneE164: 'PII',
    consentState: 'INTERNAL',
    consentChangedAt: 'INTERNAL',
  },

  Event: {
    id: 'INTERNAL',
    tenantId: 'INTERNAL',
    eventType: 'INTERNAL',
    actor: 'INTERNAL',
    correlationId: 'INTERNAL',
    // payload varies by eventType; webhook events embed customer
    // bodies, action_decided embeds the proposed reply text. PII
    // is the conservative default; per-eventType overrides can
    // tighten later when the eventType taxonomy is fully cataloged.
    payload: 'PII',
    occurredAt: 'INTERNAL',
    prevHash: 'INTERNAL',
    thisHash: 'INTERNAL',
  },

  Message: {
    id: 'INTERNAL',
    tenantId: 'INTERNAL',
    conversationId: 'INTERNAL',
    customerId: 'INTERNAL',
    direction: 'INTERNAL',
    channel: 'INTERNAL',
    subject: 'PII',
    // body is PHI when the tenant has HIPAA active. Ledger encodes
    // the *worst case* — callers wanting context-sensitive levels
    // (only PII when HIPAA off) call mostSensitive after consulting
    // the tenant's compliance state.
    body: 'PHI',
    receivedAt: 'INTERNAL',
  },

  Operator: {
    id: 'INTERNAL',
    tenantId: 'INTERNAL',
    role: 'INTERNAL',
    displayName: 'PII',
    email: 'PII',
  },

  PluginManifest: {
    id: 'PUBLIC',
    name: 'PUBLIC',
    description: 'PUBLIC',
    version: 'PUBLIC',
    tier: 'PUBLIC',
    author: 'PUBLIC',
    contributions: 'PUBLIC',
    egress: 'PUBLIC',
  },

  Tenant: {
    id: 'INTERNAL',
    name: 'PII', // operator's business name often = founder's name
    createdAt: 'INTERNAL',
  },

  TenantPolicy: {
    tenantId: 'INTERNAL',
    ruleKey: 'INTERNAL',
    ruleConfig: 'INTERNAL',
    validFrom: 'INTERNAL',
    validUntil: 'INTERNAL',
  },

  Ticket: {
    id: 'INTERNAL',
    tenantId: 'INTERNAL',
    customerId: 'INTERNAL',
    title: 'PII', // titles often quote customer text
    priority: 'INTERNAL',
    status: 'INTERNAL',
    dueDate: 'INTERNAL',
    ownerId: 'INTERNAL',
  },

  // Auth / signet credentials. Anything in this group is SECRET
  // and never leaves the boundary. Listed here defensively so a
  // future contributor adding a credential type is forced to
  // classify it.
  AuthSession: {
    id: 'INTERNAL',
    operatorId: 'INTERNAL',
    tokenHash: 'SECRET',
    expiresAt: 'INTERNAL',
  },

  ApiCredential: {
    id: 'INTERNAL',
    tenantId: 'INTERNAL',
    vendor: 'INTERNAL',
    secret: 'SECRET',
    createdAt: 'INTERNAL',
  },
};

// Look up the classification for a (domain_type, field) pair.
// Unregistered combinations default to INTERNAL — fail-closed
// against accidental over-disclosure; PII/PHI/SECRET MUST be
// explicitly registered for the level to apply.
export function classifyField(domainType: string, fieldName: string): Classification {
  const fields = FIELD_CLASSIFICATIONS[domainType];
  if (!fields) return 'INTERNAL';
  return fields[fieldName] ?? 'INTERNAL';
}

// Compute the most-sensitive classification across every field of a
// known domain type. Used by callers redacting an entire object
// (e.g., audit log entries) — when the most-sensitive field is PHI,
// the whole object earns PHI handling.
export function classifyDomainType(domainType: string): Classification {
  const fields = FIELD_CLASSIFICATIONS[domainType];
  if (!fields) return 'INTERNAL';
  return mostSensitive(Object.values(fields));
}

// Plugin tier visibility model per docs/marketplace-threat-model.md.
// T0 plugins see PUBLIC+INTERNAL only. T1 adds PII. T2 adds PHI.
// SECRET is never visible to any plugin tier. Used by the eventual
// projection-filter wiring (Plugin SDK Slice 4+).
export type PluginTier = 'T0' | 'T1' | 'T2';

export function isVisibleToPluginTier(level: Classification, tier: PluginTier): boolean {
  if (level === 'SECRET') return false;
  if (level === 'PHI') return tier === 'T2';
  if (level === 'PII') return tier === 'T1' || tier === 'T2';
  return true; // PUBLIC + INTERNAL
}
