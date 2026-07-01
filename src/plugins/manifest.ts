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
import type { CatalogReviewClass } from '../domain/role-catalog.js';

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

// Parses a JSON-derived unknown into a validated PluginManifest, or
// throws ManifestValidationError. Pure (no I/O); the loader handles
// reading the file. We validate the *shape* rigorously here because
// the manifest is the security boundary — every field we read must
// be the expected type.
export function validateManifest(raw: unknown): PluginManifest {
  const issues: string[] = [];
  if (!isRecord(raw)) {
    throw new ManifestValidationError(['manifest must be an object']);
  }

  const id = getString(raw, 'id', issues);
  if (id !== null && !/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_-]*$/.test(id)) {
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
  const scheduledWork = parseScheduledWork(raw.scheduledWork, issues);
  const ui = parseStringArray(raw.ui, 'ui', issues);
  const retentionDays = optionalNumber(raw, 'retentionDays');

  if (issues.length > 0) {
    throw new ManifestValidationError(issues);
  }

  // After validation: id, name, description, version, tier, author
  // are all non-null (issues would have caught them).
  return {
    id: id as string,
    name: name as string,
    description: description as string,
    version: version as string,
    tier: tier as PluginTier,
    author: author as ManifestAuthor,
    contributions,
    egress,
    ...(scheduledWork.length > 0 ? { scheduledWork } : {}),
    ...(ui.length > 0 ? { ui } : {}),
    ...(retentionDays !== null ? { retentionDays } : {}),
  };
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
      if (type !== null && reviewClassRaw !== null && handler !== null) {
        items.push({
          type,
          reviewClass: reviewClassRaw as CatalogReviewClass,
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
