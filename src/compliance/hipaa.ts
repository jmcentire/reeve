// HIPAA component. The canonical 8-layer compliance component:
// touches every modification layer the framework defines and stress-
// tests the interface. Tenants that handle PHI activate this; the
// component then constrains how reeve handles their customers'
// communications and records.
//
// The Health Insurance Portability and Accountability Act covers
// "covered entities" (healthcare providers, health plans, healthcare
// clearinghouses) and their "business associates" (third parties
// like reeve that process PHI on the covered entity's behalf). When
// a tenant is a covered entity, reeve is a business associate; we
// must operate under a Business Associate Agreement (BAA) and meet
// the Privacy Rule and Security Rule requirements.
//
// What this component enforces (v0.5):
//   - **Onboarding layer**: BAA-signing operator-side action gates
//     activation. Component sits in pending_operator_action until
//     the BAA is signed.
//   - **Capability layer**: outbound SMS/email whose body matches
//     the PHI keyword detector is rejected before vendor dispatch.
//     The agent's draft cannot leak clinical content over a non-
//     compliant channel.
//   - **Review-class layer**: future hook — when active, clinical-
//     content actions escalate one rung. Stub today; planned with
//     the next slice.
//   - **Prompt layer**: future hook — when active, role prompts
//     receive a snippet ("this tenant handles PHI; never discuss
//     specific medical conditions, diagnoses, treatment details, or
//     medications via text"). Stub today.
//
// What this component declares but defers to v1+:
//   - **Logging layer**: redact message bodies from stdout logs for
//     HIPAA-tagged tenants. Pino's global redact list handles much
//     of this today; the per-tenant tag-and-redact extension lands
//     with v1.
//   - **Audit layer**: emit read events on customer/message tables,
//     not just writes. Requires DB triggers; deferred.
//   - **Retention layer**: extend events retention from 12 months to
//     6 years. Configuration-only; deferred until first HIPAA design
//     partner.
//   - **Vendor layer**: route SMS through a HIPAA-compliant Telnyx
//     configuration. Requires reeve to hold a BAA with Telnyx; this
//     is a business activity, not a code change. Deferred.
//
// Cross-reference: docs/compliance-components.md (the framework),
// docs/role-and-scenarios.md (Scenario C: Dr. Reed's therapy
// practice — the canonical HIPAA-mode tenant), docs/risk-register.md
// R-13 (HIPAA-mode design).

import type { ComplianceComponentSpec } from '../domain/compliance.js';
import { registerComplianceComponent } from './registry.js';

const HIPAA_SPEC: ComplianceComponentSpec = {
  id: 'hipaa',
  name: 'HIPAA — protected health information',
  description:
    'For covered-entity tenants (healthcare providers). BAA gates activation; outbound containing PHI keywords is rejected; clinical content escalates for review. Touches all eight compliance layers; v0.5 implements onboarding + capability + review-class hooks.',
  version: '0.1.0',
  layers: [
    'prompt',
    'capability',
    'review_class',
    'logging',
    'audit',
    'retention',
    'onboarding',
    'vendor',
  ],
  requires: [],
  conflicts: [],
  // HIPAA tenants typically also need TCPA (SMS consent) since most
  // patient communication is texted, and state mental-health
  // licensing if applicable. Bundles surface in the onboarding flow
  // so the operator opts into the cluster, not just one component.
  bundles: ['tcpa', 'state_mental_health_licensing'],
  detectionQuestions: [
    {
      id: 'handles_phi',
      prompt:
        'Do you handle protected health information — medical records, treatment notes, diagnoses, medications, billing tied to specific conditions? Yes triggers HIPAA mode (BAA review and stricter handling).',
    },
    {
      id: 'is_covered_entity',
      prompt:
        'Are you a covered entity yourself (a clinician, healthcare facility, health plan), or a business associate of one?',
      followUps: [
        {
          id: 'accepts_insurance',
          prompt:
            'Do you bill insurance directly, or is your practice private-pay only? Insurance billing changes the workflows reeve has to support.',
        },
      ],
    },
  ],
  operatorActions: [
    {
      id: 'sign_baa',
      description:
        "Sign reeve's Business Associate Agreement (BAA). Reeve operates as your business associate and must commit, in writing, to HIPAA's processor obligations: encryption-in-transit and -at-rest, audit logging, breach notification, restricted-use processing.",
      blocks: 'activation',
      resolveVia: 'document_signature',
    },
    {
      id: 'attest_phi_scope',
      description:
        "Confirm the categories of PHI reeve will handle: scheduling and billing only (no clinical content via reeve), or scheduling + billing + non-clinical patient communication. Reeve's data model has no clinical fields and the agent's role prompts redirect clinical questions to your next session — but the operator's attestation memorializes which categories apply.",
      blocks: 'specific_capabilities',
      resolveVia: 'self_attestation',
    },
  ],
};

registerComplianceComponent(HIPAA_SPEC);

export const HIPAA_COMPONENT_ID = HIPAA_SPEC.id;

// PHI keyword detector. Conservative match against terms that have a
// high probability of being clinical content in this domain. False
// positives are a real cost (the agent's draft gets blocked, the
// operator has to handle the message manually); false negatives are
// a worse cost (a clinical detail leaks via a non-compliant channel).
// We err toward conservative blocking on terms that are highly
// clinical and unlikely to surface in scheduling-only conversation.
//
// What this is NOT: a clinical-NLP system. The agent's prompt is the
// primary defense (the role explicitly knows not to discuss clinical
// content). The detector is a structural backstop — even if a draft
// somehow contains a clinical term, the channel is gated.
//
// Important threat-model note: PHI is broadly defined under HIPAA's
// Privacy Rule to include any identifiable health information. The
// keyword detector below catches the most common categories
// (diagnoses, medications, treatment-style language). It does not
// catch, e.g., a patient's name with their appointment time alone —
// that's PHI too, but it's also necessary for scheduling. The
// component's stance: use this to block clinical-detail leakage,
// rely on per-tenant Signet rules and the BAA to handle the broader
// definition.
//
// Detection is case-insensitive, whole-word (so "stress" doesn't
// match "stressful"), and runs on the message body only.
const PHI_KEYWORD_PATTERNS: readonly RegExp[] = [
  // Diagnostic / mental-health categories.
  /\b(depress\w*|anxiet\w*|ptsd|ocd|adhd|bipolar|schizophren\w*|psychos\w*|panic\s*attacks?|trauma|suicidal|self[- ]harm)\b/i,
  // Medication-prescription language.
  /\b(prescription|prescribed|medication|dosage|antidepressant|ssri|snri|benzodiazepine|adderall|xanax|prozac|zoloft|lexapro|wellbutrin|lithium)\b/i,
  // Treatment language indicative of clinical care.
  /\b(diagnos\w*|symptom\w*|therap(y|eutic)|treatment|recovery\s*plan|clinical\s+(note|record))\b/i,
  // Health conditions (broad — pulled in cautiously).
  /\b(diabet\w*|hypertens\w*|hiv|aids|cancer|tumor|chemotherapy|seizure|stroke|alzheimer\w*|dementia)\b/i,
  // Body-system specifics typical of medical messaging.
  /\b(pap\s*smear|colonoscopy|mammogram|biopsy|ekg|mri\s+result|blood\s+test\s+result|lab\s+result)\b/i,
];

export interface PhiDetectionResult {
  readonly hasPhi: boolean;
  // The matched terms, deduplicated and lowercased. Empty array when
  // hasPhi is false. Surfaced in the rejection reason so the operator
  // sees what triggered the block.
  readonly matchedTerms: readonly string[];
}

export function detectPhiKeywords(body: string): PhiDetectionResult {
  if (!body) return { hasPhi: false, matchedTerms: [] };
  const found = new Set<string>();
  for (const pattern of PHI_KEYWORD_PATTERNS) {
    const matches = body.matchAll(new RegExp(pattern.source, `${pattern.flags}g`));
    for (const m of matches) {
      const term = m[0]?.toLowerCase().trim();
      if (term) found.add(term);
    }
  }
  return {
    hasPhi: found.size > 0,
    matchedTerms: [...found].sort(),
  };
}
