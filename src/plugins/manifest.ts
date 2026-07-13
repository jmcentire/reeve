// Plugin manifest schema. The contract every plugin ships in its
// manifest.json. Mirrors docs/marketplace-threat-model.md §
// "Manifest contract" but as types reeve actually loads from disk.
//
// The manifest is the security boundary: anything not declared is
// denied. The loader (./loader.ts) validates the manifest and
// dispatches to the appropriate register* primitive; the runtime
// enforcement layer (./egress.ts, ./projections/) consults the
// manifest on every plugin invocation.
//
// v0 marketplace status: first-party plugins only. The signature /
// author-verification fields are present in the schema but
// unenforced — we read them, store them, but accept any value. T0
// gate (manual approval) lands when external developers are
// onboarded.
//
// Reading this module: the types are written for the *loader's*
// perspective (already-validated, already-parsed). The validator
// below converts a JSON-parsed unknown into one of these.

import type { ComplianceComponentSpec } from '../domain/compliance.js';
import type { ActionCategory } from '../domain/operator-authority.js';
import type { CatalogReviewClass } from '../domain/role-catalog.js';
import { logger } from '../observability/logger.js';
import { getProjection } from './projections/registry.js';

// Tier per the threat model. Auto-promotion rules (any payment-
// touching capability → T2; any message-body access → T1) are
// enforced in validateManifest below.
export type PluginTier = 'T0' | 'T1' | 'T2';

// What the plugin contributes to the running registries. A plugin
// can contribute one or many of these — a "compliance component"
// plugin contributes the component spec; an "extra action type"
// plugin contributes review-class entries + an action handler; a
// "policy rule" plugin contributes a rule key implementation.
export interface ManifestContributions {
  // Action types the plugin proposes. The loader registers each
  // entry with registerActionTypeReviewClass + registerActionHandler.
  // Action types not listed here are denied at proposal time.
  readonly actionTypes?: readonly ManifestActionTypeContribution[];
  // Tenant-policy rule keys the plugin implements. The loader
  // registers each with registerPolicyRule.
  readonly policyRules?: readonly ManifestPolicyRuleContribution[];
  // Compliance components the plugin contributes. The loader
  // registers each with registerComplianceComponent.
  readonly complianceComponents?: readonly ComplianceComponentSpec[];
  // Read-only projections the plugin queries. Each entry is a
  // projection name from the projection registry; the runtime
  // refuses queries against projections not listed here.
  readonly projections?: readonly string[];
}

export interface ManifestActionTypeContribution {
  readonly type: string;
  readonly reviewClass: CatalogReviewClass;
  // Optional operator-authority category the contributed action touches
  // ('financial' = payment surface, 'work' = customer-facing/message-body
  // write, etc.). Declared so tier auto-promotion (deriveMinimumTier) can
  // read the payment / message-body capability DIRECTLY rather than only
  // inferring it from the reviewClass proxy. Omitted → the runtime resolves
  // the action to the fail-closed 'unclassified' category (owner-only).
  readonly category?: ActionCategory;
  // Reference to the handler module exported by the plugin. The
  // loader resolves this against the plugin's directory at load
  // time. Shape: 'handler#functionName' so multiple handlers can
  // live in one file.
  readonly handler: string;
}

export interface ManifestPolicyRuleContribution {
  readonly key: string;
  readonly handler: string;
  // Reference to the policy-value schema exported by the plugin, resolved
  // against the plugin's directory like `handler` (shape:
  // 'modulePath#exportName'). The export MUST be a Zod schema. Required:
  // a policy rule without a value schema is a manifest error. The loader
  // registers the rule (registerPolicyRule) AND the schema
  // (registerPolicySchema) atomically — a rule without a schema would be a
  // 'known'-at-enforcement no-op fail-open (SEQ11), and a schema without a
  // rule would be a schema-valid ENABLED policy that no-ops at applyRule
  // (F-013). Both halves ship together or the plugin fails to load.
  readonly schema: string;
}

// Egress allowlist. Plugins can only call hosts listed here; the
// runtime's wrapped fetch refuses anything else. Empty array means
// the plugin makes zero outbound calls — the strictest, most
// auditable posture.
export type EgressHosts = readonly string[];

// Scheduled-work declaration. The plugin's loader registers a cron
// callback against the pg-boss scheduler with the declared cron
// expression and a max duration. Out-of-budget runs are killed.
export interface ManifestScheduledWork {
  readonly name: string;
  // Cron expression in pg-boss form. Validated at load time.
  readonly cron: string;
  readonly maxDurationSeconds: number;
  readonly handler: string;
}

// Author identity. v0: free-form fields, no verification. v1+: a
// verified_id tied to an Anthropic-style developer-platform identity
// or a SOC 2 attestation reference; the loader rejects T2 manifests
// without a verified_id.
export interface ManifestAuthor {
  readonly name: string;
  readonly email?: string;
  readonly verifiedId?: string;
}

// A declared dependency on another plugin (F3, Shopify-esque composability).
// `id` is another plugin's id; `version`, when present, is a constraint the
// PRESENT dependency's version must satisfy (see satisfiesVersion): an exact
// 'x.y.z' or a caret '^x.y.z'. The loader wires every dependency BEFORE its
// dependents (topological order) and fails on a missing id, a dependency
// cycle, or a version mismatch.
export interface PluginDependency {
  readonly id: string;
  readonly version?: string;
}

export interface PluginManifest {
  // Globally unique plugin id. Snake_case, namespace-prefixed:
  // 'reeve.tcpa', 'acme.healthcare-billing'. The 'reeve.' prefix is
  // reserved for first-party plugins.
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly version: string;
  readonly tier: PluginTier;
  readonly author: ManifestAuthor;
  readonly contributions: ManifestContributions;
  readonly egress: EgressHosts;
  // Other plugins this plugin depends on. Optional; absent means no
  // dependencies (loaded in the default order). See PluginDependency.
  readonly dependencies?: readonly PluginDependency[];
  readonly scheduledWork?: readonly ManifestScheduledWork[];
  // Whether the plugin uses any UI surface (a dashboard tile, an
  // operator-facing page). Free-form for v0; renders in the install
  // screen so the operator knows the plugin will surface in their UI.
  readonly ui?: readonly string[];
  // Per-plugin retention policy. v0 honors this for plugin-keyspace
  // data only; tenant data retention is governed by reeve core.
  readonly retentionDays?: number;
}

// Validation errors collected during validateManifest. A manifest
// with any errors is rejected; the loader does not try to load a
// partially-valid manifest.
export class ManifestValidationError extends Error {
  constructor(public readonly issues: readonly string[]) {
    super(`manifest validation failed:\n  - ${issues.join('\n  - ')}`);
    this.name = 'ManifestValidationError';
  }
}

// A well-formed plugin id: 'namespace.name' in snake_case. Shared by the
// id validation and the F3 dependency-id validation so both stay in lockstep.
const PLUGIN_ID_RE = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_-]*$/;

// A supported dependency version constraint: exact 'x.y.z' or caret '^x.y.z'.
// The manifest validator constrains the format up front so a malformed
// constraint fails loudly rather than silently never-satisfying at load time.
const VERSION_CONSTRAINT_RE = /^\^?\d+\.\d+\.\d+$/;

// Tier ordering: T0 < T1 < T2. Used to take the max of the declared and the
// derived tier (F2 auto-promotion).
const TIER_RANK: Record<PluginTier, number> = { T0: 0, T1: 1, T2: 2 };

function maxTier(a: PluginTier, b: PluginTier): PluginTier {
  return TIER_RANK[a] >= TIER_RANK[b] ? a : b;
}

// Categories a plugin may DECLARE on a contributed action type. The
// fail-closed internal default 'unclassified' is NOT declarable (declaring
// it would be meaningless — it is the fallback the runtime assigns to an
// UNrecognized type). A payment / money-moving ('financial') or irreversible
// ('restricted_op') action promotes to T2; a customer-facing / message-body
// write ('work') or data-access action promotes to ≥T1.
const DECLARABLE_ACTION_CATEGORIES: ReadonlySet<ActionCategory> = new Set<ActionCategory>([
  'work',
  'financial',
  'policy',
  'restricted_op',
  'data_access',
]);

// Resolves the minimum tier a DECLARED projection name requires (F2, the
// message-body / payment read lever).
export type ProjectionTierResolver = (name: string) => PluginTier | undefined;

// Default projection-tier resolver: the registered projection's declared
// minimumTier. Per docs/marketplace-threat-model.md §Tier + the projection
// registry, a metadata view is T0, a message-BODY view is T1, and a financial
// view is T2. An unknown / not-yet-registered projection resolves to undefined
// (contributes nothing to the derived tier here); the runtime readProjection()
// gate independently rejects an unknown or over-tier read.
const defaultProjectionTierResolver: ProjectionTierResolver = (name) =>
  getProjection(name)?.minimumTier;

// Derives the MINIMUM plugin tier the contributions justify, independent of
// what the manifest DECLARES (F2). Tier gates review depth:
//   T2 = money / high-risk (payments, financial/health data), a VERIFIED
//        author is required;
//   T1 = customer-facing effect, message-body access, or networked reach;
//   T0 = inert (compliance metadata / policy brakes only).
// The rule (docs/marketplace-threat-model.md §Tier: "Any payment-touching
// capability auto-promotes to Tier 2. Any access to message bodies (vs
// metadata) auto-promotes to at least Tier 1"), keyed on what the manifest
// actually declares:
//   - a contributed action DECLARING category 'financial' (payment surface)
//     or 'restricted_op' (irreversible ops) ⇒ T2;
//   - a contributed action DECLARING category 'work' (customer-facing /
//     message-body write) or 'data_access' ⇒ ≥T1;
//   - a contributed action whose reviewClass is 'restricted' (strongest
//     human-review class — money-moving / irreversible) ⇒ T2 (the proxy
//     retained for manifests that declare no explicit category);
//   - a contributed action whose reviewClass is 'sensitive'/'standard' ⇒ ≥T1;
//   - a DECLARED projection whose registered minimumTier is T1 (message body)
//     ⇒ ≥T1, or T2 (financial/health data) ⇒ T2;
//   - a non-empty egress allowlist (any outbound network reach) ⇒ ≥T1;
//   - otherwise T0.
// Policy rules and scheduled work do not themselves raise the tier — a policy
// rule is a brake, and a scheduled job's outbound reach is already governed by
// its egress allowlist.
export function deriveMinimumTier(
  contributions: ManifestContributions,
  egress: EgressHosts,
  resolveProjectionTier: ProjectionTierResolver = () => undefined,
): PluginTier {
  let tier: PluginTier = 'T0';
  for (const action of contributions.actionTypes ?? []) {
    // Explicit declared category — the direct payment / message-body signal.
    if (action.category === 'financial' || action.category === 'restricted_op') {
      tier = maxTier(tier, 'T2');
    } else if (action.category === 'work' || action.category === 'data_access') {
      tier = maxTier(tier, 'T1');
    }
    // reviewClass proxy (retained floor) for manifests without a category.
    if (action.reviewClass === 'restricted') {
      tier = maxTier(tier, 'T2');
    } else if (action.reviewClass === 'sensitive' || action.reviewClass === 'standard') {
      tier = maxTier(tier, 'T1');
    }
  }
  // Declared projections: a message-body projection (T1) or financial
  // projection (T2) promotes the tier to at least that projection's minimum.
  for (const name of contributions.projections ?? []) {
    const projectionTier = resolveProjectionTier(name);
    if (projectionTier !== undefined) {
      tier = maxTier(tier, projectionTier);
    }
  }
  if (egress.length > 0) {
    tier = maxTier(tier, 'T1');
  }
  return tier;
}

// Parses the leading 'x.y.z' of a version string into a numeric triple, or
// null if absent. A trailing pre-release/build suffix is ignored.
function parseSemver(v: string): [number, number, number] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v);
  if (m === null) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemver(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i += 1) {
    const ai = a[i] ?? 0;
    const bi = b[i] ?? 0;
    if (ai !== bi) return ai < bi ? -1 : 1;
  }
  return 0;
}

// Checks whether a PRESENT version satisfies a dependency CONSTRAINT (F3).
// reeve ships no semver library, so we support two constraint forms:
//   - exact 'x.y.z'  → present's numeric triple equals the constraint's;
//   - caret '^x.y.z' → npm caret: >= base within the left-most non-zero
//     component. ^1.2.3 ⇒ >=1.2.3 <2.0.0; ^0.2.3 ⇒ >=0.2.3 <0.3.0;
//     ^0.0.3 ⇒ =0.0.3.
// Any other or malformed form returns false (the manifest validator already
// constrains the format, so this is defence in depth).
export function satisfiesVersion(present: string, constraint: string): boolean {
  const p = parseSemver(present);
  if (p === null) return false;
  if (constraint.startsWith('^')) {
    const base = parseSemver(constraint.slice(1));
    if (base === null) return false;
    if (compareSemver(p, base) < 0) return false;
    if (base[0] > 0) return p[0] === base[0];
    if (base[1] > 0) return p[0] === 0 && p[1] === base[1];
    return p[0] === 0 && p[1] === 0 && p[2] === base[2];
  }
  const base = parseSemver(constraint);
  if (base === null) return false;
  return compareSemver(p, base) === 0;
}

// Options for validateManifest.
export interface ValidateManifestOptions {
  // Resolver for the minimum tier a DECLARED projection requires. Defaults to
  // the live projection registry (defaultProjectionTierResolver); injectable
  // so tests exercise message-body (T1) / financial (T2) promotion
  // deterministically without registering real projections.
  readonly resolveProjectionTier?: ProjectionTierResolver;
}

// Parses a JSON-derived unknown into a validated PluginManifest, or
// throws ManifestValidationError. Near-pure: the only side effect is a
// structured logger.warn when it auto-promotes an under-declared tier (F2);
// the loader handles all file I/O. We validate the *shape* rigorously here
// because the manifest is the security boundary — every field we read must be
// the expected type.
export function validateManifest(
  raw: unknown,
  options: ValidateManifestOptions = {},
): PluginManifest {
  const resolveProjectionTier = options.resolveProjectionTier ?? defaultProjectionTierResolver;
  const issues: string[] = [];
  if (!isRecord(raw)) {
    throw new ManifestValidationError(['manifest must be an object']);
  }

  const id = getString(raw, 'id', issues);
  if (id !== null && !PLUGIN_ID_RE.test(id)) {
    issues.push(`id '${id}' must be 'namespace.name' in snake_case`);
  }
  const name = getString(raw, 'name', issues);
  const description = getString(raw, 'description', issues);
  const version = getString(raw, 'version', issues);
  if (version !== null && !/^\d+\.\d+\.\d+/.test(version)) {
    issues.push(`version '${version}' must be semver-ish (X.Y.Z)`);
  }
  const tier = getString(raw, 'tier', issues);
  if (tier !== null && tier !== 'T0' && tier !== 'T1' && tier !== 'T2') {
    issues.push(`tier '${tier}' must be T0, T1, or T2`);
  }

  const authorRaw = raw.author;
  let author: ManifestAuthor | null = null;
  if (!isRecord(authorRaw)) {
    issues.push("author must be an object with at least 'name'");
  } else {
    const authorName = getString(authorRaw, 'name', issues, 'author.name');
    const authorEmail = optionalString(authorRaw, 'email');
    const authorVerifiedId = optionalString(authorRaw, 'verifiedId');
    if (authorName !== null) {
      author = {
        name: authorName,
        ...(authorEmail !== null ? { email: authorEmail } : {}),
        ...(authorVerifiedId !== null ? { verifiedId: authorVerifiedId } : {}),
      };
    }
  }

  const contributions = parseContributions(raw.contributions, issues);
  const egress = parseEgress(raw.egress, issues);
  const dependencies = parseDependencies(raw.dependencies, issues);
  const scheduledWork = parseScheduledWork(raw.scheduledWork, issues);
  const ui = parseStringArray(raw.ui, 'ui', issues);
  const retentionDays = optionalNumber(raw, 'retentionDays');

  // F2 (tier auto-promotion + T2 verified-id): derive the minimum tier the
  // contributions justify and promote the EFFECTIVE tier if the manifest
  // under-declares — never silently keep the under-declared tier. A T2
  // (money/high-risk) effective tier additionally REQUIRES a verified author
  // id. Only run once the declared tier is itself a valid value; an invalid
  // tier already pushed an issue and we throw below.
  const declaredTier: PluginTier | null =
    tier === 'T0' || tier === 'T1' || tier === 'T2' ? tier : null;
  let effectiveTier = declaredTier;
  if (declaredTier !== null) {
    const derivedTier = deriveMinimumTier(contributions, egress, resolveProjectionTier);
    effectiveTier = maxTier(declaredTier, derivedTier);
    if (effectiveTier !== declaredTier) {
      logger.warn(
        { pluginId: id ?? '(unvalidated)', declaredTier, derivedTier, effectiveTier },
        'plugin manifest under-declared its tier; auto-promoting to the derived minimum',
      );
    }
    if (effectiveTier === 'T2' && (author === null || author.verifiedId === undefined)) {
      issues.push(
        'tier T2 (a money/high-risk contribution derives it) requires author.verifiedId; none was supplied',
      );
    }
  }

  if (issues.length > 0) {
    throw new ManifestValidationError(issues);
  }

  // After validation: id, name, description, version, effectiveTier, author
  // are all non-null (issues would have caught them). We record the EFFECTIVE
  // (possibly auto-promoted) tier, never the under-declared one.
  return {
    id: id as string,
    name: name as string,
    description: description as string,
    version: version as string,
    tier: effectiveTier as PluginTier,
    author: author as ManifestAuthor,
    contributions,
    egress,
    ...(dependencies.length > 0 ? { dependencies } : {}),
    ...(scheduledWork.length > 0 ? { scheduledWork } : {}),
    ...(ui.length > 0 ? { ui } : {}),
    ...(retentionDays !== null ? { retentionDays } : {}),
  };
}

// Parses the optional `dependencies` array (F3). Each entry is an object with
// a required `id` (another plugin's id, validated to the same 'namespace.name'
// shape) and an optional `version` constraint (exact or caret; see
// VERSION_CONSTRAINT_RE / satisfiesVersion). Collects issues rather than
// throwing, matching the other parse* helpers.
function parseDependencies(raw: unknown, issues: string[]): PluginDependency[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    issues.push('dependencies must be an array');
    return [];
  }
  const out: PluginDependency[] = [];
  for (const [idx, entry] of raw.entries()) {
    if (!isRecord(entry)) {
      issues.push(`dependencies[${idx}] must be an object with a plugin id`);
      continue;
    }
    const depId = getString(entry, 'id', issues, `dependencies[${idx}].id`);
    if (depId !== null && !PLUGIN_ID_RE.test(depId)) {
      issues.push(`dependencies[${idx}].id '${depId}' must be a 'namespace.name' plugin id`);
      continue;
    }
    const versionRaw = entry.version;
    let version: string | undefined;
    if (versionRaw !== undefined) {
      if (typeof versionRaw !== 'string' || !VERSION_CONSTRAINT_RE.test(versionRaw)) {
        issues.push(
          `dependencies[${idx}].version '${String(versionRaw)}' must be an exact ('x.y.z') or caret ('^x.y.z') constraint`,
        );
        continue;
      }
      version = versionRaw;
    }
    if (depId !== null) {
      out.push(version !== undefined ? { id: depId, version } : { id: depId });
    }
  }
  return out;
}

function parseContributions(raw: unknown, issues: string[]): ManifestContributions {
  if (raw === undefined) return {};
  if (!isRecord(raw)) {
    issues.push('contributions must be an object');
    return {};
  }

  const out: {
    actionTypes?: ManifestActionTypeContribution[];
    policyRules?: ManifestPolicyRuleContribution[];
    complianceComponents?: ComplianceComponentSpec[];
    projections?: string[];
  } = {};

  if (Array.isArray(raw.actionTypes)) {
    const items: ManifestActionTypeContribution[] = [];
    for (const [idx, entry] of raw.actionTypes.entries()) {
      if (!isRecord(entry)) {
        issues.push(`contributions.actionTypes[${idx}] must be an object`);
        continue;
      }
      const type = getString(entry, 'type', issues, `contributions.actionTypes[${idx}].type`);
      const reviewClassRaw = getString(
        entry,
        'reviewClass',
        issues,
        `contributions.actionTypes[${idx}].reviewClass`,
      );
      const handler = getString(
        entry,
        'handler',
        issues,
        `contributions.actionTypes[${idx}].handler`,
      );
      if (
        reviewClassRaw !== null &&
        reviewClassRaw !== 'routine' &&
        reviewClassRaw !== 'standard' &&
        reviewClassRaw !== 'sensitive' &&
        reviewClassRaw !== 'restricted'
      ) {
        issues.push(
          `contributions.actionTypes[${idx}].reviewClass '${reviewClassRaw}' must be routine|standard|sensitive|restricted`,
        );
        continue;
      }
      // Optional category. When present it must be one of the declarable
      // operator-authority categories (not the fail-closed 'unclassified').
      // It feeds tier auto-promotion (payment/message-body).
      const categoryRaw = entry.category;
      let category: ActionCategory | null = null;
      if (categoryRaw !== undefined) {
        if (
          typeof categoryRaw !== 'string' ||
          !DECLARABLE_ACTION_CATEGORIES.has(categoryRaw as ActionCategory)
        ) {
          issues.push(
            `contributions.actionTypes[${idx}].category '${String(categoryRaw)}' must be work|financial|policy|restricted_op|data_access`,
          );
          continue;
        }
        category = categoryRaw as ActionCategory;
      }
      if (type !== null && reviewClassRaw !== null && handler !== null) {
        items.push({
          type,
          reviewClass: reviewClassRaw as CatalogReviewClass,
          ...(category !== null ? { category } : {}),
          handler,
        });
      }
    }
    if (items.length > 0) out.actionTypes = items;
  }

  if (Array.isArray(raw.policyRules)) {
    const items: ManifestPolicyRuleContribution[] = [];
    for (const [idx, entry] of raw.policyRules.entries()) {
      if (!isRecord(entry)) {
        issues.push(`contributions.policyRules[${idx}] must be an object`);
        continue;
      }
      const key = getString(entry, 'key', issues, `contributions.policyRules[${idx}].key`);
      const handler = getString(
        entry,
        'handler',
        issues,
        `contributions.policyRules[${idx}].handler`,
      );
      // A policy rule MUST declare its value schema. Without it the loader
      // could register a rule whose enabled policy is enforced against an
      // unvalidated value, or (the SEQ11 split) a schema-less key that reads
      // as unknown at enforcement and holds the guarded action fail-closed
      // forever. Reject the manifest before either can happen.
      const schema = getString(entry, 'schema', issues, `contributions.policyRules[${idx}].schema`);
      if (key !== null && handler !== null && schema !== null) items.push({ key, handler, schema });
    }
    if (items.length > 0) out.policyRules = items;
  }

  if (Array.isArray(raw.complianceComponents)) {
    // ComplianceComponentSpec validation is rich; for v0, trust the
    // shape after a structural shallow check. The spec types in
    // src/domain/compliance.ts are the source of truth; validation
    // beyond "is it a record with an id?" is deferred.
    const items: ComplianceComponentSpec[] = [];
    for (const [idx, entry] of raw.complianceComponents.entries()) {
      if (!isRecord(entry) || typeof entry.id !== 'string') {
        issues.push(
          `contributions.complianceComponents[${idx}] must be an object with a string id`,
        );
        continue;
      }
      // Trust the rest of the shape — the loader's downstream
      // registerComplianceComponent will fail loudly on shape errors.
      items.push(entry as unknown as ComplianceComponentSpec);
    }
    if (items.length > 0) out.complianceComponents = items;
  }

  if (raw.projections !== undefined) {
    out.projections = parseStringArray(raw.projections, 'contributions.projections', issues);
  }

  return out;
}

function parseEgress(raw: unknown, issues: string[]): EgressHosts {
  if (raw === undefined) return [];
  return parseStringArray(raw, 'egress', issues);
}

function parseScheduledWork(raw: unknown, issues: string[]): ManifestScheduledWork[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    issues.push('scheduledWork must be an array');
    return [];
  }
  const items: ManifestScheduledWork[] = [];
  for (const [idx, entry] of raw.entries()) {
    if (!isRecord(entry)) {
      issues.push(`scheduledWork[${idx}] must be an object`);
      continue;
    }
    const name = getString(entry, 'name', issues, `scheduledWork[${idx}].name`);
    const cron = getString(entry, 'cron', issues, `scheduledWork[${idx}].cron`);
    const maxRaw = entry.maxDurationSeconds;
    const handler = getString(entry, 'handler', issues, `scheduledWork[${idx}].handler`);
    if (typeof maxRaw !== 'number' || !Number.isFinite(maxRaw) || maxRaw <= 0) {
      issues.push(`scheduledWork[${idx}].maxDurationSeconds must be a positive number`);
      continue;
    }
    if (name !== null && cron !== null && handler !== null) {
      items.push({ name, cron, maxDurationSeconds: maxRaw, handler });
    }
  }
  return items;
}

function parseStringArray(raw: unknown, path: string, issues: string[]): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    issues.push(`${path} must be an array of strings`);
    return [];
  }
  const out: string[] = [];
  for (const [idx, entry] of raw.entries()) {
    if (typeof entry !== 'string' || entry.length === 0) {
      issues.push(`${path}[${idx}] must be a non-empty string`);
      continue;
    }
    out.push(entry);
  }
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getString(
  obj: Record<string, unknown>,
  key: string,
  issues: string[],
  path = key,
): string | null {
  const v = obj[key];
  if (typeof v !== 'string' || v.length === 0) {
    issues.push(`${path} must be a non-empty string`);
    return null;
  }
  return v;
}

function optionalString(obj: Record<string, unknown>, key: string): string | null {
  const v = obj[key];
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function optionalNumber(obj: Record<string, unknown>, key: string): number | null {
  const v = obj[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
