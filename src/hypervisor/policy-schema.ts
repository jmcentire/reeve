// Per-key tenant-policy value schemas (GAP-F-013).
//
// A tenant policy is a (key, value) pair the operator approves and the
// shipper applies. Before this, the WRITE path (shipTenantPolicy) accepted
// ANY object value for ANY key — a typo'd key ('no_sunday'), a malformed
// value ({ enabled: 'yes' }), or a key this build has no rule for would
// all persist happily, and at ENFORCEMENT time the rule registry would
// silently skip the unrecognized/malformed row (applyRule returned null →
// no violation → SHIP). That is fail-OPEN: a policy the operator believes
// is protecting them does nothing.
//
// This module is the schema authority. Each known key declares a Zod
// schema for its value. The write path validates against it and REJECTS a
// malformed-or-unknown-key set_tenant_policy before it persists. The
// enforcement path (policies.ts) uses isKnownPolicyKey + validatePolicyValue
// to treat an unknown-key or malformed enabled policy as POLICY_UNAVAILABLE
// (queue), never as "no policy".
//
// Plugin-contributed keys (registerPolicyRule, plugins/loader.ts) register
// their schema here too via registerPolicySchema, so a plugin policy is
// validated on the same path.

import { z } from 'zod';

// Shared shape: every policy value has an `enabled` boolean. Specific keys
// extend with their own fields.
const enabledOnly = z.object({ enabled: z.boolean() }).strict();

// pricing_min_amount / refund_max_amount: enabled + a non-negative integer
// cents threshold. (refund cap of 0 is meaningful — "block all positive
// refunds" — so 0 is allowed; negatives are not.)
const enabledWithCents = z
  .object({
    enabled: z.boolean(),
    amountCents: z.number().int().nonnegative(),
  })
  .strict();

// service_area: part of the self-serve commitment-envelope. enabled +
// a free-text radius/region description + an optional remote-allowed
// flag. Descriptive (informational) — there is no action payload to
// gate on yet, so the registered rule is inert; the schema makes the
// key KNOWN so an enabled service_area policy is fail-closed-CLEAN
// (F-013) rather than treated as an unknown-key queue.
const serviceArea = z
  .object({
    enabled: z.boolean(),
    description: z.string().min(1).max(280),
    remoteAllowed: z.boolean().optional(),
  })
  .strict();

// First-party policy-value schemas, keyed by policy key. Mirrors the rule
// registry in policies.ts (one schema per registered rule key).
const firstPartySchemas: Record<string, z.ZodType<Record<string, unknown>>> = {
  no_sundays: enabledOnly,
  pricing_min_amount: enabledWithCents,
  refund_max_amount: enabledWithCents,
  service_area: serviceArea,
};

// Mutable registry so plugins can add their own key schemas at load time
// (parallel to registerPolicyRule). Seeded from the first-party map.
const policySchemas = new Map<string, z.ZodType<Record<string, unknown>>>(
  Object.entries(firstPartySchemas),
);

// Register a policy-value schema under its key. Throws on a duplicate
// (GAP-4 collision guard): a plugin silently overwriting a first-party
// schema (seeded from firstPartySchemas at construction) would let a
// malformed value masquerade as valid, so we fail loudly at load time.
// Mirrors registerProjection / registerRole. The plugin loader's
// assertPluginNamespaced additionally rejects bare/reserved keys.
export function registerPolicySchema(
  key: string,
  schema: z.ZodType<Record<string, unknown>>,
): void {
  if (policySchemas.has(key)) {
    throw new Error(`policy-schema: schema for policy key '${key}' already registered`);
  }
  policySchemas.set(key, schema);
}

// Test-only: reset to the first-party seed.
export function __test_resetPolicySchemas(): void {
  policySchemas.clear();
  for (const [k, v] of Object.entries(firstPartySchemas)) policySchemas.set(k, v);
}

// A key is "known" iff this build has a schema for it. An unknown key on
// the wire is NOT forward-compat at the write boundary (F-013): we reject
// it so a typo can't masquerade as a silently-ignored policy. (The
// enforcement path treats an already-persisted unknown key as
// policy_unavailable rather than crashing.)
export function isKnownPolicyKey(key: string): boolean {
  return policySchemas.has(key);
}

export type PolicyValidation =
  | { readonly ok: true; readonly value: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly reason: string; readonly unknownKey: boolean };

// Validate a (key, value) against the per-key schema. Used at WRITE time
// (reject before persist) and defensively at ENFORCEMENT time (a row that
// predates the write guard).
export function validatePolicyValue(key: string, value: unknown): PolicyValidation {
  const schema = policySchemas.get(key);
  if (!schema) {
    return {
      ok: false,
      unknownKey: true,
      reason: `unknown policy key '${key}' — no schema/rule is registered for it in this build`,
    };
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    return {
      ok: false,
      unknownKey: false,
      reason: `malformed value for policy '${key}': ${detail}`,
    };
  }
  return { ok: true, value: parsed.data };
}

// Exposed for the operator agent / write path to enumerate what's known.
export function knownPolicyKeys(): readonly string[] {
  return Array.from(policySchemas.keys()).sort();
}
