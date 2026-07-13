// Content-addressed SPEC VERSIONING for the software factory's front half
// (PRD-refinement + architecture-agreement loop; see
// src/agents/factory-analyst.ts).
//
// When the human accepts the agent's proposed architecture, the LOCKED spec is
// PRD + agreed architecture. `computeSpecDigest` produces a sha256 over a
// CANONICAL serialization (object keys sorted at every level — byte-identical
// to persistence/event-chain.ts `canonicalJson` and evidence-manifest.ts) so
// that reordering fields cannot change the digest while ANY value change does.
//
// This is where the spec digest that binds the SoD manifest
// (evidence-manifest.ts `specDigest`) gets its value: the locked spec is no
// longer the PRD fields alone — it is PRD + agreed architecture, hashed. A
// later generation run (plan 06 Phase 2, unbuilt) reads the head spec version's
// digest and passes it as RecordGeneratedModuleArgs.specDigest.
//
// SPEC VERSION LINEAGE (the minimal spec-amendment machinery the gap register
// asked for): each lock mints a monotonic version — v1 has `parentDigest`
// null; a post-lock amendment mints v2 with `parentDigest` set to v1's digest,
// and so on. Because `parentDigest` participates in nothing here (it is stored
// alongside, not hashed into, the spec doc — the digest is over PRD +
// architecture only, so re-agreeing identical content is a detectable no-op),
// the chain is a simple, auditable lineage of what was agreed and when.
//
// PURE + hermetic: imports only node:crypto (+ type-only domain types), so the
// digest logic is testable without git, network, or a database. The canonical
// serializer is re-implemented locally (rather than importing the pg-backed
// persistence graph) to keep this a pure leaf, exactly like evidence-manifest.ts.

import { createHash } from 'node:crypto';
import type { FactoryLockedSpec } from '../domain/factory/types.js';

// Canonical JSON: object keys sorted alphabetically at every level so the byte
// sequence is deterministic regardless of construction order. Array element
// ORDER is preserved (a sequence is semantically meaningful — e.g. the order of
// module surfaces); only OBJECT key order is normalized. Identical in behavior
// to evidence-manifest.ts `canonicalJson`.
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const pairs = keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
  return `{${pairs.join(',')}}`;
}

// The canonical serialization the digest is taken over. Exported so a caller can
// audit exactly what bytes are hashed — tamper-evidence is only as trustworthy
// as the serialization being inspectable.
export function canonicalizeSpec(spec: FactoryLockedSpec): string {
  return canonicalJson(spec);
}

// sha256 (hex) over the canonical serialization of PRD + agreed architecture.
// Deterministic: the same spec — in ANY field order — yields the same digest;
// any value change (a reworded acceptance criterion, an added risk, a surface
// flipped from composed→new) yields a different one.
export function computeSpecDigest(spec: FactoryLockedSpec): string {
  return createHash('sha256').update(canonicalizeSpec(spec)).digest('hex');
}

// A prior spec version's identity for lineage. Only the version number and the
// digest matter to mint the next one.
export interface SpecVersionRef {
  readonly version: number;
  readonly digest: string;
}

export interface NextSpecVersion {
  // Monotonic; the first locked spec is version 1.
  readonly version: number;
  // sha256(canonical(PRD + architecture)).
  readonly digest: string;
  // The prior version's digest, or null for version 1 — the lineage link.
  readonly parentDigest: string | null;
}

// Build the next spec version from the prior head (or null for the first lock)
// and the spec being locked. Pure: no I/O; the caller persists the result.
export function buildNextSpecVersion(
  prior: SpecVersionRef | null,
  spec: FactoryLockedSpec,
): NextSpecVersion {
  const digest = computeSpecDigest(spec);
  return {
    version: prior ? prior.version + 1 : 1,
    digest,
    parentDigest: prior ? prior.digest : null,
  };
}
