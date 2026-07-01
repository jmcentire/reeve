// Fail-closed Segregation-of-Duties (SoD) merge gate for the software factory
// (plan 06 Phase 4 items 2-3; WSF SOFTWARE-FACTORY-PLAYBOOK §1, §2, §7.3).
//
// `decideMerge` is a PURE decision function: given a content-addressed SoD
// manifest, the digest claimed for it, and the human roster, it returns whether
// the module PR MAY merge — and NEVER performs a merge. Default-DENY: the
// decision is `allowed` only when EVERY condition is affirmatively satisfied;
// any missing input, tamper, failed gate, or SoD violation denies.
//
// Conditions (all must hold):
//   (a) the SoD manifest is present AND its digest matches (verifyManifestDigest
//       — tamper-evidence);
//   (b) every required hermetic gate is present and GREEN (check-additive-only,
//       validate-manifest, tests, build) — a missing or failed gate denies;
//   (c) the SoD invariant holds for each approver (buildSegregationPolicy):
//       implementer ≠ approver (no self-approval), verifier ≠ approver,
//       verifier ≠ implementer, and every approver resolves to an ENROLLED
//       HUMAN — never an agent (DENY-wins in identity.ts, by construction);
//   (d) the count of DISTINCT enrolled-human approvers meets the requirement.
//
// THE AUTO-MERGE BOUNDARY (plan 06 Phase 4.3, OPEN QUESTION 1 — flagged, not
// settled): a T0 additive-only module with all hermetic gates green requires
// ONE enrolled-human approval — the mechanical gates ARE the second reviewer. A
// CONSEQUENTIAL module — effective tier T1/T2 (already reflecting the plugin-
// manifest tier auto-promotion) OR one declaring a restricted/financial action
// category — requires ≥2 DISTINCT enrolled-human approvers. This reconciles the
// product promise ("on approval the PR merges") with the WSF rule ("no agent
// does a consequential action"); if Jeremy wants a second human on EVERY merge,
// only `T0_MIN_APPROVERS` changes (and the product copy). Surfaced to Jeremy.
//
// Module boundary: factory/ imports domain/persistence/jobs/adapters, never
// web/. This module imports only its factory siblings (identity, evidence-
// manifest), so it stays a pure leaf of the factory plane — hermetically
// testable with no git/network/DB.

import {
  type FactorySodManifest,
  REQUIRED_SOD_GATE_IDS,
  verifyManifestDigest,
} from './evidence-manifest.js';
import { type HumanRoster, buildSegregationPolicy, normalizeEmail } from './identity.js';

// The auto-merge boundary (OPEN-Q1). A T0 additive-only module needs one human;
// a consequential module needs two. Named constants so the policy is legible and
// a single edit re-tunes it if the open question resolves to "always two humans".
export const T0_MIN_APPROVERS = 1;
export const CONSEQUENTIAL_MIN_APPROVERS = 2;

// Documentation handle for the open question (plan 06 Phase 4.3). Referenced in
// the decision reasons so a reviewer can trace WHY one approval sufficed.
export const AUTO_MERGE_BOUNDARY_OPEN_Q1 =
  'plan-06-phase-4.3-open-q1: T0-additive-only=1 human (gates are the 2nd reviewer); consequential(T1/T2/restricted/financial)>=2 humans';

// Action categories that make a module consequential regardless of its tier.
const CONSEQUENTIAL_ACTION_CATEGORIES: ReadonlySet<string> = new Set(['restricted', 'financial']);

export interface MergeGateInput {
  // The content-addressed SoD manifest, or null when absent (which denies).
  readonly manifest: FactorySodManifest | null;
  // The digest claimed for the manifest (e.g. from a signed side-record / the
  // PR). Null/empty denies — a manifest with no claimed digest is unverifiable.
  readonly claimedDigest: string | null;
  readonly roster: HumanRoster;
}

export interface MergeDecision {
  // Fail-closed: true only when `reasons` is empty.
  readonly allowed: boolean;
  // Every unmet condition, de-duplicated. Non-empty ⇒ denied.
  readonly reasons: readonly string[];
  readonly requiredApprovers: number;
  readonly approverCount: number;
}

// A module is CONSEQUENTIAL when its effective tier is T1/T2 OR it declares a
// restricted/financial action category. Consequential modules require ≥2 humans.
export function isConsequential(manifest: FactorySodManifest): boolean {
  if (manifest.moduleTier === 'T1' || manifest.moduleTier === 'T2') {
    return true;
  }
  return manifest.declaredActionCategories.some((category) =>
    CONSEQUENTIAL_ACTION_CATEGORIES.has(category.trim().toLowerCase()),
  );
}

// The number of distinct enrolled-human approvals a module requires (the auto-
// merge boundary). See AUTO_MERGE_BOUNDARY_OPEN_Q1.
export function requiredApproverCount(manifest: FactorySodManifest): number {
  return isConsequential(manifest) ? CONSEQUENTIAL_MIN_APPROVERS : T0_MIN_APPROVERS;
}

// PURE. Produce the merge decision; NEVER perform a merge. Default-deny: only an
// empty reason set allows the merge.
export function decideMerge(input: MergeGateInput): MergeDecision {
  const manifest = input.manifest;

  // (a₀) No manifest at all — nothing to verify. Fail closed to the STRICTEST
  // requirement so the count in the decision is not falsely lenient.
  if (manifest === null) {
    return {
      allowed: false,
      reasons: ['sod-manifest-missing'],
      requiredApprovers: CONSEQUENTIAL_MIN_APPROVERS,
      approverCount: 0,
    };
  }

  const required = requiredApproverCount(manifest);
  const reasons: string[] = [];

  // (a) digest present + matched (tamper-evidence).
  if (input.claimedDigest === null || input.claimedDigest.length === 0) {
    reasons.push('sod-digest-absent');
  } else if (!verifyManifestDigest(manifest, input.claimedDigest)) {
    reasons.push('sod-digest-mismatch');
  }

  // (b) every required hermetic gate present + GREEN.
  for (const id of REQUIRED_SOD_GATE_IDS) {
    const gate = manifest.gates.find((g) => g.id === id);
    if (gate === undefined) {
      reasons.push(`hermetic-gate-missing:${id}`);
    } else if (gate.status !== 'passed') {
      reasons.push(`hermetic-gate-failed:${id}`);
    }
  }

  // (c) SoD invariant. The implementer↔verifier distinctness is independent of
  // approvers, so check it standalone (covers the zero-approver case); the
  // per-approver invariants (enrolled-human, ≠implementer, ≠verifier) come from
  // buildSegregationPolicy. De-dup via a set keyed on the reason string.
  if (normalizeEmail(manifest.verifier) === normalizeEmail(manifest.implementer)) {
    reasons.push('verifier-equals-implementer');
  }

  const distinctApproverHumanIds = new Set<string>();
  for (const approver of manifest.approvers) {
    const policy = buildSegregationPolicy(
      {
        implementer: manifest.implementer,
        verifier: manifest.verifier,
        approver,
      },
      input.roster,
    );
    if (!policy.ok || policy.approver === null) {
      for (const violation of policy.violations) {
        // The implementer↔verifier violation is global (already recorded above);
        // approver-specific violations carry the offending approver identity.
        reasons.push(
          violation.code === 'verifier-equals-implementer'
            ? violation.code
            : `${violation.code}:${normalizeEmail(approver)}`,
        );
      }
      continue;
    }
    // (d) distinctness — a human with multiple emails still counts once.
    distinctApproverHumanIds.add(policy.approver.id);
  }

  const approverCount = distinctApproverHumanIds.size;

  // (d) count meets the auto-merge-boundary requirement.
  if (approverCount < required) {
    reasons.push(`insufficient-approvers:${approverCount}/${required}`);
  }

  const deduped = [...new Set(reasons)];
  return {
    allowed: deduped.length === 0,
    reasons: deduped,
    requiredApprovers: required,
    approverCount,
  };
}
