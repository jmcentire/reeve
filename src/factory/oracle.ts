// The SPEC-FROZEN acceptance-test ORACLE for the software factory
// (docs/plans/06-software-factory-pipeline.md Phase 2; SOFTWARE-FACTORY.md
// §"the gate keys on oracle adequacy, not blast radius"; AGENT-DIRECTIVES.md
// the Test-role directive). This module closes reconciliation gap #2 — the
// merge gate keyed on tier/category (a blast-RADIUS proxy) rather than on
// whether the oracle COMPREHENDS the surfaces the change disturbs.
//
// THE ORACLE IS DERIVED FROM THE SIGNED SPEC AND FROZEN BEFORE CODE. Its ONLY
// input is a FactoryLockedSpec (PRD acceptance criteria + agreed architecture
// surfaces/data-deltas/integrations). It never sees, and cannot be derived
// from, the eventual implementation — that is the whole point (SOFTWARE-FACTORY
// §"what is shared vs independent": the spec is shared, the ORACLE is
// independent; an expectation inferred from what the code does is worthless as
// evidence). `generateOracle` stamps the oracle's `specDigest` by re-hashing the
// spec via computeSpecDigest, so the binding cannot be forged: regenerating from
// the SAME signed spec is deterministic and yields the SAME oracle digest.
//
// CONCEPTUAL MIRROR OF factory_core (Python) — re-implemented in TS, never
// imported (the doctrine's completeness-lattice + contract-diff shapes):
//   * contract.py forward/reverse diff — the declared ARCHITECTURE surfaces
//     (module surfaces, data-model deltas, integrations) are the "providers"
//     that must each be exercised; the acceptance CHECKS derived from the PRD's
//     acceptance criteria are the "callers". A surface no check exercises is an
//     ORPHAN (an uncovered surface) — the reverse-contract gap.
//   * completeness.py lattice — every surface is an inventory ROW whose status
//     is covered (≈ PROVED), excused (≈ EXCUSED, terminal off-ramp), or
//     uncovered (≈ GAP, the least-complete rung). `measureAdequacy` is the
//     launch_ready predicate: adequate only when EVERY row is covered or
//     excused, and RED-BY-DEFAULT on the vacuous case (an empty oracle is NOT
//     adequate — "nothing to prove" almost always means "nothing enumerated").
//   * The FAIL-CLOSED RAILS both siblings carry, ported here: an unclassified /
//     consequential orphan is NEVER silently excused (contract.py
//     UNCLASSIFIED_LABEL excused=False), and an absolute floor overrides the
//     ordinary excuse (the playbook's "SEV-1 floor overrides percentiles"): a
//     CONSEQUENTIAL surface (payment / money-movement / irreversible / privacy)
//     can never be excused — it must be covered by a check or the oracle is
//     inadequate. A payment surface with no financial-behavior check fails.
//
// PURE + hermetic (same posture as factory_core: stdlib only, side-effect-free
// at import, no clock, no disk, no target contact). Imports only node:crypto,
// the shared domain value-types, and the pure spec-digest sibling. All coverage
// matching is STRUCTURAL string/token logic — never a semantic/LLM judgement —
// which is what keeps the oracle deterministic and injection-resistant.
//
// Module boundary: factory/ imports domain/ + its own siblings; never agents/ or
// web/. This is a pure leaf of the factory plane.

import { createHash } from 'node:crypto';
import type {
  FactoryArchitectureDoc,
  FactoryLockedSpec,
  FactoryPrdSummary,
} from '../domain/factory/types.js';
import { computeSpecDigest } from './spec-version.js';

// ── the neutral surface-status lattice (≈ completeness.py RowStatus) ─────────

// A surface is COVERED (a check exercises it — the completing rung, ≈ PROVED),
// EXCUSED (intentionally out of scope — a composed, non-consequential reuse, the
// terminal off-ramp ≈ EXCUSED), or UNCOVERED (no check exercises it — the
// least-complete rung ≈ GAP). There is deliberately no PARTIAL/DECLARED rung:
// in this domain a check either targets a surface or it does not.
export type OracleSurfaceStatus = 'uncovered' | 'excused' | 'covered';

// A surface is COMPLETE iff covered or excused (≈ completeness.py is_complete:
// DECLARED-without-proof is not complete; here UNCOVERED is not complete).
export function isSurfaceComplete(status: OracleSurfaceStatus): boolean {
  return status === 'covered' || status === 'excused';
}

// The dimension a surface belongs to (≈ completeness.py InventoryRow.dimension).
// Opaque grouping for the per-dimension summary; the gate treats them uniformly.
export type OracleSurfaceDimension =
  | 'acceptance-criterion'
  | 'module-surface'
  | 'data-delta'
  | 'integration';

// ── the check + surface records ──────────────────────────────────────────────

// One acceptance CHECK derived from a spec acceptance-criterion. This is the
// Test-role's spec-derived acceptance test, FROZEN before code. For this slice a
// check is a structured, executable-LATER assertion spec (a name + target
// surfaces + given/when/then + the criterion it satisfies); emitting the actual
// vitest *.test.ts file is a DECLARED SEAM (see docs at top of this file and the
// module note in oracle-freeze.ts). The adequacy measure, the frozen check set,
// and the digest binding are REAL; the file emission is not built.
export interface OracleCheck {
  // Stable id, positional within the spec ('ac-1', 'ac-2', …) — deterministic.
  readonly id: string;
  // Human-readable name (the criterion, trimmed to a title-ish length).
  readonly name: string;
  // The verbatim spec acceptance-criterion this check asserts (the shared
  // contract; never inferred from code).
  readonly criterion: string;
  // A structured, executable-later assertion (a seam for real test emission).
  // Named given/when/`expected` (not `then`) so the record is not a thenable.
  readonly given: string;
  readonly when: string;
  readonly expected: string;
  // The surface ids this check exercises (the "caller → provider" edges). A
  // check may exercise several surfaces; a surface may be exercised by several
  // checks. Derived structurally (token/keyword match), never semantically.
  readonly coversSurfaceIds: readonly string[];
}

// One SURFACE the architecture (or the acceptance set) says the change
// disturbs — an inventory row (≈ completeness.py InventoryRow + contract.py
// Endpoint). `status` is the lattice rung the coverage analysis assigned.
export interface OracleSurface {
  readonly id: string;
  readonly dimension: OracleSurfaceDimension;
  readonly name: string;
  readonly detail: string;
  // True when the surface touches a consequential concern (payment / money
  // movement / irreversible op / privacy / security). A consequential surface
  // can NEVER be excused — the fail-closed floor.
  readonly consequential: boolean;
  // The consequential keywords found in the surface text (the specific concerns
  // that classified it). A consequential surface is only covered by a check
  // whose criterion mentions one of THESE — a "financial-behavior check".
  readonly consequentialKeywords: readonly string[];
  // For a module surface: whether it reuses an approved component ('composed')
  // or is net-new ('new'). Only a composed, non-consequential surface may be
  // excused. Undefined for non-module surfaces.
  readonly disposition?: 'composed' | 'new';
  readonly status: OracleSurfaceStatus;
}

// The frozen ORACLE: the check set + the surface inventory, bound to the spec
// digest. Content-addressed (see computeOracleDigest). schemaVersion guards a
// future shape change.
export interface FactoryOracle {
  readonly schemaVersion: 1;
  // sha256 of the SIGNED spec (PRD + agreed architecture) the oracle was frozen
  // from — the freeze-before-code binding. Stamped by generateOracle itself.
  readonly specDigest: string;
  readonly checks: readonly OracleCheck[];
  readonly surfaces: readonly OracleSurface[];
}

// ── adequacy verdict (≈ completeness.py LaunchReadiness) ─────────────────────

export interface OracleDimensionSummary {
  readonly dimension: OracleSurfaceDimension;
  readonly total: number;
  readonly covered: number;
  readonly excused: number;
  readonly uncovered: number;
}

// The launch_ready-style verdict over an oracle. `adequate` is true iff every
// surface is covered/excused AND the oracle is non-empty (≥1 acceptance check)
// AND no consequential surface is uncovered. `uncoveredSurfaces` are the named
// GAPS — the exact reasons it is inadequate (never a silent pass).
export interface OracleAdequacyResult {
  readonly adequate: boolean;
  readonly totalSurfaces: number;
  readonly coveredSurfaces: number;
  // covered / total, rounded to 4 dp — INFORMATIONAL. The boolean `adequate` is
  // the authoritative gate signal, never the score (a high score with one
  // uncovered consequential surface is still inadequate — the O-ring trap).
  readonly score: number;
  // The uncovered surface ids (the falsification set). Empty iff adequate w.r.t.
  // coverage. Each is a named gap the gate reports.
  readonly uncoveredSurfaces: readonly string[];
  // The uncovered CONSEQUENTIAL surfaces — the fail-closed floor violations,
  // surfaced separately so the gate/operator sees the money/privacy gaps first.
  readonly uncoveredConsequentialSurfaces: readonly string[];
  readonly byDimension: readonly OracleDimensionSummary[];
  // Why it is inadequate, in plain machine-stable reasons (empty iff adequate).
  readonly reasons: readonly string[];
}

// ── the compact summary the merge gate consumes (defined in merge-gate.ts) ───
// merge-gate.ts stays a pure leaf that does NOT import this module; it declares
// its own `OracleGateInput` shape and the caller (merge-executor) bridges an
// OracleAdequacyResult + oracle digest into it. See toOracleGateFields below.

export interface OracleGateFields {
  readonly oracleDigest: string;
  readonly specDigest: string;
  readonly adequate: boolean;
  readonly uncoveredSurfaces: readonly string[];
}

// ── typed error ──────────────────────────────────────────────────────────────

export class FactoryOracleError extends Error {
  constructor(
    readonly code: 'empty-acceptance' | 'spec-digest-mismatch',
    message: string,
  ) {
    super(message);
    this.name = 'FactoryOracleError';
  }
}

// ── structural text helpers (no semantics — the injection-resistant core) ────

// Word-like tokens (letters/digits), lowercased. The one tokenizer the whole
// module shares, so coverage is a pure set operation over comparable tokens.
function tokenize(text: string): string[] {
  const matches = text.toLowerCase().match(/[\p{L}\p{N}]+/gu);
  return matches ?? [];
}

// A slug for a stable surface id: lowercased, non-alnum → '-', collapsed.
function slug(text: string): string {
  const s = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
  return s.length > 0 ? s : 'unnamed';
}

// Common words that carry no discriminating signal for coverage matching. A
// surface whose only name tokens are these falls back to substring matching.
const STOPWORDS: ReadonlySet<string> = new Set([
  'the',
  'a',
  'an',
  'and',
  'or',
  'of',
  'to',
  'for',
  'in',
  'on',
  'with',
  'new',
  'add',
  'update',
  'change',
  'surface',
  'module',
  'page',
  'view',
  'data',
  'model',
  'field',
  'table',
  'api',
  'endpoint',
]);

// The distinctive (non-stopword, length ≥ 3) tokens of a surface name.
function distinctiveTokens(name: string): string[] {
  return tokenize(name).filter((t) => t.length >= 3 && !STOPWORDS.has(t));
}

// Consequential-concern keywords. A surface whose text contains any of these is
// consequential (payment / money movement / irreversible op / privacy /
// security) and can never be excused. Curated + structural — matched as whole
// tokens, so it never fires on an unrelated substring. Mirrors the doctrine's
// "consequential surfaces" list (authz, money movement, retention/deletion,
// safety, the control plane) and the plugin-tier auto-promotion signals.
const CONSEQUENTIAL_KEYWORDS: ReadonlySet<string> = new Set([
  // money / payment
  'payment',
  'payments',
  'pay',
  'charge',
  'charges',
  'refund',
  'refunds',
  'invoice',
  'invoices',
  'billing',
  'money',
  'financial',
  'price',
  'pricing',
  'payout',
  'payouts',
  'card',
  'stripe',
  'wire',
  'transfer',
  'disburse',
  'disbursement',
  'settlement',
  // irreversible / destructive
  'delete',
  'deletion',
  'erase',
  'purge',
  'destroy',
  'irreversible',
  'retention',
  // privacy / regulated data
  'pii',
  'ssn',
  'gdpr',
  'ccpa',
  'consent',
  // security / authorization
  'credential',
  'credentials',
  'password',
  'secret',
  'secrets',
  'auth',
  'authorization',
  'authentication',
  'permission',
  'permissions',
  'privilege',
  'encrypt',
  'decrypt',
  'token',
  'key',
]);

// The consequential keywords present in a piece of spec text (as whole tokens).
function consequentialKeywordsIn(text: string): string[] {
  const seen = new Set<string>();
  for (const token of tokenize(text)) {
    if (CONSEQUENTIAL_KEYWORDS.has(token)) seen.add(token);
  }
  return [...seen];
}

// ── acceptance-criterion splitting (deterministic) ───────────────────────────

// Split the PRD's single acceptance-criteria field into discrete criterion
// items. Deterministic: split on newlines and sentence/clause enders, strip
// common list bullets, drop items that are not substantive (≥ 8 chars AND ≥ 2
// tokens). Order is preserved so ids are stable ('ac-1' … 'ac-n').
export function splitAcceptanceCriteria(acceptanceCriteria: string | null): string[] {
  if (typeof acceptanceCriteria !== 'string') return [];
  const raw = acceptanceCriteria
    .split(/\r?\n|(?<=[.;])\s+/)
    .map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim())
    .filter((line) => line.length > 0);
  const out: string[] = [];
  for (const item of raw) {
    if (item.length >= 8 && tokenize(item).length >= 2) {
      out.push(item);
    }
  }
  return out;
}

// ── coverage matching (structural; the "caller → provider" resolution) ───────

// Whether an acceptance criterion COVERS (exercises) a surface. Purely
// structural, and STRICTER for consequential surfaces:
//   * consequential surface: covered only when the criterion mentions at least
//     one of the surface's OWN consequential keywords — a criterion that
//     actually asserts the financial/privacy/irreversible BEHAVIOR. (A payment
//     surface is not "covered" by a criterion that merely shares an incidental
//     word — it needs a financial-behavior assertion.)
//   * ordinary surface: covered when the criterion contains at least one of the
//     surface name's distinctive tokens, or (when the name has none) the whole
//     normalized surface name appears as a substring of the criterion.
function criterionCoversSurface(criterion: string, surface: OracleSurface): boolean {
  const criterionTokens = new Set(tokenize(criterion));
  if (surface.consequential) {
    return surface.consequentialKeywords.some((kw) => criterionTokens.has(kw));
  }
  const distinctive = distinctiveTokens(surface.name);
  if (distinctive.length > 0) {
    return distinctive.some((t) => criterionTokens.has(t));
  }
  // No distinctive tokens: fall back to a normalized substring match.
  const nameNorm = tokenize(surface.name).join(' ');
  const critNorm = tokenize(criterion).join(' ');
  return nameNorm.length > 0 && critNorm.includes(nameNorm);
}

// ── surface enumeration (the inventory) ──────────────────────────────────────

// Build the architecture surfaces (module surfaces + data deltas + integrations)
// with their consequence classification. Status is assigned later by the
// coverage pass. Ids are stable and de-duplicated by appending a positional
// suffix on a slug collision.
function enumerateArchitectureSurfaces(
  architecture: FactoryArchitectureDoc,
): Omit<OracleSurface, 'status'>[] {
  const surfaces: Omit<OracleSurface, 'status'>[] = [];
  const usedIds = new Set<string>();
  const claim = (prefix: string, name: string): string => {
    const base = `${prefix}:${slug(name)}`;
    let id = base;
    let n = 2;
    while (usedIds.has(id)) {
      id = `${base}-${n}`;
      n += 1;
    }
    usedIds.add(id);
    return id;
  };

  for (const m of architecture.moduleSurfaces) {
    const text = `${m.name} ${m.description}`;
    const keywords = consequentialKeywordsIn(text);
    surfaces.push({
      id: claim('module', m.name),
      dimension: 'module-surface',
      name: m.name,
      detail: m.description,
      consequential: keywords.length > 0,
      consequentialKeywords: keywords,
      disposition: m.disposition,
    });
  }
  for (const d of architecture.dataModelDeltas) {
    const text = `${d.change} ${d.detail}`;
    const keywords = consequentialKeywordsIn(text);
    surfaces.push({
      id: claim('data', d.change),
      dimension: 'data-delta',
      name: d.change,
      detail: d.detail,
      consequential: keywords.length > 0,
      consequentialKeywords: keywords,
    });
  }
  for (const i of architecture.integrations) {
    const text = `${i.name} ${i.detail}`;
    const keywords = consequentialKeywordsIn(text);
    surfaces.push({
      id: claim('integration', i.name),
      dimension: 'integration',
      name: i.name,
      detail: i.detail,
      consequential: keywords.length > 0,
      consequentialKeywords: keywords,
    });
  }
  return surfaces;
}

// ── the excuse rule (≈ contract.py ExcuseClassifier, fail-closed) ────────────

// Whether an UNCOVERED surface may be excused (internal-by-design), fail-closed.
// ONLY a composed, NON-consequential module surface is excused (it reuses an
// approved component — the acceptance is inherited). A consequential surface is
// NEVER excused (the O-ring floor). Data deltas and integrations are net-new
// surface area and are never excused by disposition.
function isExcusable(surface: Omit<OracleSurface, 'status'>): boolean {
  return (
    surface.dimension === 'module-surface' &&
    surface.disposition === 'composed' &&
    !surface.consequential
  );
}

// ── oracle generation (the frozen artifact) ──────────────────────────────────

// Build the frozen ORACLE from the SIGNED spec. Deterministic and pure: the
// same spec — in any field order — yields byte-identical checks/surfaces and the
// same oracle digest. Its only input is the spec; it can never be derived from
// the implementation. The specDigest is stamped by re-hashing the spec, so the
// spec→oracle binding cannot be forged.
export function generateOracle(spec: FactoryLockedSpec): FactoryOracle {
  const specDigest = computeSpecDigest(spec);
  const criteria = splitAcceptanceCriteria(spec.prd.acceptanceCriteria);
  const archSurfaces = enumerateArchitectureSurfaces(spec.architecture);

  // First pass: build the acceptance checks and, for each, resolve which
  // architecture surfaces it covers (the caller→provider edges).
  const coveredIds = new Set<string>();
  const checks: OracleCheck[] = criteria.map((criterion, idx) => {
    const covers = archSurfaces
      .filter((s) => criterionCoversSurface(criterion, { ...s, status: 'uncovered' }))
      .map((s) => s.id);
    for (const id of covers) coveredIds.add(id);
    return buildAcceptanceCheck(spec.prd, criterion, idx, covers);
  });

  // The acceptance-criterion surfaces are covered by construction (each has its
  // own check). They make the oracle non-empty and are part of the inventory.
  const criterionSurfaces: OracleSurface[] = criteria.map((criterion, idx) => ({
    id: `criterion:${idx + 1}`,
    dimension: 'acceptance-criterion',
    name: truncate(criterion, 80),
    detail: criterion,
    consequential: consequentialKeywordsIn(criterion).length > 0,
    consequentialKeywords: consequentialKeywordsIn(criterion),
    status: 'covered',
  }));

  // Second pass: assign each architecture surface its lattice rung.
  const architectureSurfaces: OracleSurface[] = archSurfaces.map((s) => {
    let status: OracleSurfaceStatus;
    if (coveredIds.has(s.id)) {
      status = 'covered';
    } else if (isExcusable(s)) {
      status = 'excused';
    } else {
      status = 'uncovered';
    }
    return { ...s, status };
  });

  return {
    schemaVersion: 1,
    specDigest,
    checks,
    surfaces: [...criterionSurfaces, ...architectureSurfaces],
  };
}

function buildAcceptanceCheck(
  prd: FactoryPrdSummary,
  criterion: string,
  idx: number,
  coversSurfaceIds: readonly string[],
): OracleCheck {
  return {
    id: `ac-${idx + 1}`,
    name: truncate(criterion, 80),
    criterion,
    // A structured, executable-LATER assertion. The real vitest body is a seam;
    // this states the intent unambiguously from the spec.
    given: prd.problemStatement.trim().length > 0 ? prd.problemStatement.trim() : prd.title.trim(),
    when: 'the generated module is exercised against this scenario',
    expected: `the observable condition holds: ${criterion}`,
    coversSurfaceIds: [...coversSurfaceIds],
  };
}

function truncate(text: string, max: number): string {
  const t = text.trim();
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
}

// ── adequacy measure (the launch_ready predicate) ────────────────────────────

// Measure whether the oracle COMPREHENDS the change: adequate iff every surface
// is covered or excused, the oracle is non-empty (≥1 acceptance check), and no
// CONSEQUENTIAL surface is uncovered. Red-by-default on the vacuous case (an
// empty oracle is inadequate). Pure function of the oracle content, so it is
// fully determined by the oracle digest.
export function measureAdequacy(oracle: FactoryOracle): OracleAdequacyResult {
  const surfaces = oracle.surfaces;
  const total = surfaces.length;
  const covered = surfaces.filter((s) => s.status === 'covered').length;
  const uncovered = surfaces.filter((s) => s.status === 'uncovered');
  const uncoveredIds = uncovered.map((s) => s.id);
  const uncoveredConsequential = uncovered.filter((s) => s.consequential).map((s) => s.id);
  const acceptanceCheckCount = oracle.checks.length;

  const reasons: string[] = [];
  // The vacuous-truth rail (≈ launch_ready require_nonempty): an oracle with no
  // acceptance checks proves nothing, regardless of how the surfaces look.
  if (acceptanceCheckCount === 0) {
    reasons.push('no-acceptance-checks');
  }
  if (uncoveredConsequential.length > 0) {
    // The O-ring / SEV-1 floor: a consequential surface with no check.
    reasons.push(`uncovered-consequential-surface:${uncoveredConsequential.join(',')}`);
  }
  const uncoveredOrdinary = uncovered.filter((s) => !s.consequential).map((s) => s.id);
  if (uncoveredOrdinary.length > 0) {
    reasons.push(`uncovered-surface:${uncoveredOrdinary.join(',')}`);
  }

  const adequate = reasons.length === 0;
  const score = total > 0 ? Math.round((covered / total) * 10000) / 10000 : 0;

  return {
    adequate,
    totalSurfaces: total,
    coveredSurfaces: covered,
    score,
    uncoveredSurfaces: uncoveredIds,
    uncoveredConsequentialSurfaces: uncoveredConsequential,
    byDimension: summarizeByDimension(surfaces),
    reasons,
  };
}

function summarizeByDimension(surfaces: readonly OracleSurface[]): OracleDimensionSummary[] {
  const dims: OracleSurfaceDimension[] = [
    'acceptance-criterion',
    'module-surface',
    'data-delta',
    'integration',
  ];
  const out: OracleDimensionSummary[] = [];
  for (const dimension of dims) {
    const rows = surfaces.filter((s) => s.dimension === dimension);
    if (rows.length === 0) continue;
    out.push({
      dimension,
      total: rows.length,
      covered: rows.filter((s) => s.status === 'covered').length,
      excused: rows.filter((s) => s.status === 'excused').length,
      uncovered: rows.filter((s) => s.status === 'uncovered').length,
    });
  }
  return out;
}

// ── content-addressing (freeze) ──────────────────────────────────────────────

// Canonical JSON: object keys sorted at every level so the byte sequence is
// deterministic regardless of construction order; array element order preserved
// (a sequence is meaningful). Byte-identical in behavior to
// evidence-manifest.ts / spec-version.ts canonicalJson — kept local so this pure
// leaf never imports the pg-backed persistence graph.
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

// The canonical serialization the oracle digest is taken over. Exported so a
// caller can audit exactly what bytes are hashed.
export function canonicalizeOracle(oracle: FactoryOracle): string {
  return canonicalJson(oracle);
}

// sha256 (hex) over the canonical serialization. Deterministic: the same
// oracle — in any field order — yields the same digest; any value change (an
// added surface, a flipped status, a re-worded check) yields a different one.
export function computeOracleDigest(oracle: FactoryOracle): string {
  return createHash('sha256').update(canonicalizeOracle(oracle)).digest('hex');
}

// Bridge an oracle + its adequacy into the compact fields the merge gate binds
// (see merge-gate.ts OracleGateInput). The gate re-checks these against the SoD
// manifest's recorded oracle binding, so a swapped oracle is caught.
export function toOracleGateFields(
  oracle: FactoryOracle,
  adequacy: OracleAdequacyResult,
): OracleGateFields {
  return {
    oracleDigest: computeOracleDigest(oracle),
    specDigest: oracle.specDigest,
    adequate: adequacy.adequate,
    uncoveredSurfaces: adequacy.uncoveredSurfaces,
  };
}
