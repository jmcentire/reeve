// Ship-time compliance gates — the last guard between an approved
// action and the vendor send. Production calls these from the
// outbound shipper (`src/jobs/outbound-action.ts`); the marketing
// demo at `/demo-chat` calls the same function so that visitors see
// the *real* gates fire rather than a hand-rolled approximation.
//
// The function is read-only over tenant state: it inspects the
// component-activation table to decide whether HIPAA/TCPA gates
// are live for the tenant, then runs payload checks. It does not
// mutate state or call vendors. Callers throw or surface the outcome
// at their discretion.
//
// Why a separate function rather than a method on the shipper:
//   - The same gates need to fire on the demo path, which never
//     reaches the shipper.
//   - The simulation harness exercises gate behavior end-to-end;
//     a single function it can call is cleaner than building a
//     fake action and routing it through the shipper.
//   - Future v1 work moves these gates earlier (proposal time as
//     well as ship time) so that drafts with PHI never even reach
//     the operator review queue. A standalone function makes that
//     migration mechanical.
//
// Scope: today only outbound `send_sms_reply` and `send_email_reply`
// have ship-time gates. Other action types (propose_invoice,
// propose_appointment, set_tenant_policy) have gates at proposal
// time inside the agent, not at ship time. As more verticals add
// ship-time gates (e.g., contractor licensing, financial-advice
// disclosures), they register here.

import {
  HIPAA_COMPONENT_ID,
  detectPhiKeywords,
} from './hipaa.ts';
import { TCPA_COMPONENT_ID } from './tcpa.ts';
import { isComponentActive } from '../persistence/tenant-compliance.ts';
import { getPhoneConsent } from '../persistence/customer-phones.ts';
import type { TenantId } from '../domain/types.ts';

export interface ShipTimeGateInput {
  readonly tenantId: TenantId;
  readonly actionType: string;
  readonly payload: Readonly<{
    readonly to?: string;
    readonly subject?: string;
    readonly body?: string;
    readonly messageClass?: string;
  }>;
}

// Outcome shape: `allowed: true` means the send may proceed. When
// blocked, `gate` identifies which rule fired and `reason` is the
// human-readable explanation. `details` carries the structured
// data callers may want to log or surface (matched PHI terms,
// observed consent state).
export type ShipTimeGateOutcome =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly gate: 'hipaa' | 'tcpa';
      readonly reason: string;
      readonly details: Readonly<Record<string, unknown>>;
    };

export async function evaluateShipTimeGates(
  input: ShipTimeGateInput,
): Promise<ShipTimeGateOutcome> {
  if (input.actionType === 'send_sms_reply') {
    return evaluateSmsGates(input);
  }
  if (input.actionType === 'send_email_reply') {
    return evaluateEmailGates(input);
  }
  // Action types without ship-time gates pass through. New gates
  // register a branch here as they're added.
  return { allowed: true };
}

async function evaluateSmsGates(
  input: ShipTimeGateInput,
): Promise<ShipTimeGateOutcome> {
  const to = input.payload.to ?? '';
  const body = input.payload.body ?? '';
  const messageClass = input.payload.messageClass === 'marketing' ? 'marketing' : 'transactional';

  // TCPA: consent for the recipient phone number. Marketing-class
  // sends require explicit grant; transactional-class sends may
  // proceed unless consent has been actively revoked. The component
  // must be active for this tenant for the gate to run at all.
  if (await isComponentActive(input.tenantId, TCPA_COMPONENT_ID)) {
    const consent = to ? await getPhoneConsent(input.tenantId, to) : null;
    if (consent?.consentState === 'revoked') {
      return {
        allowed: false,
        gate: 'tcpa',
        reason: `recipient ${to} has revoked SMS consent (TCPA); cannot send`,
        details: { to, consentState: 'revoked' },
      };
    }
    if (messageClass === 'marketing' && consent?.consentState !== 'granted') {
      return {
        allowed: false,
        gate: 'tcpa',
        reason: `recipient ${to} has not granted marketing SMS consent (TCPA); current state: ${consent?.consentState ?? 'no record'}`,
        details: { to, consentState: consent?.consentState ?? null, messageClass },
      };
    }
  }

  // HIPAA: clinical content is barred over plain SMS regardless of
  // consent. Only fires when HIPAA mode is active for the tenant.
  if (await isComponentActive(input.tenantId, HIPAA_COMPONENT_ID)) {
    const phi = detectPhiKeywords(body);
    if (phi.hasPhi) {
      return {
        allowed: false,
        gate: 'hipaa',
        reason: `outbound SMS contains PHI keywords (${phi.matchedTerms.join(', ')}); HIPAA mode does not permit clinical content over SMS`,
        details: { matchedTerms: [...phi.matchedTerms] },
      };
    }
  }

  return { allowed: true };
}

async function evaluateEmailGates(
  input: ShipTimeGateInput,
): Promise<ShipTimeGateOutcome> {
  const subject = input.payload.subject ?? '';
  const body = input.payload.body ?? '';

  // HIPAA: same gate as SMS but applied to subject + body. Subject
  // is the higher-leakage surface (visible in notification previews)
  // so it gets checked separately and a hit on either fails the send.
  if (await isComponentActive(input.tenantId, HIPAA_COMPONENT_ID)) {
    const subjectPhi = detectPhiKeywords(subject);
    const bodyPhi = detectPhiKeywords(body);
    if (subjectPhi.hasPhi || bodyPhi.hasPhi) {
      const matched = [...new Set([...subjectPhi.matchedTerms, ...bodyPhi.matchedTerms])].sort();
      return {
        allowed: false,
        gate: 'hipaa',
        reason: `outbound email contains PHI keywords (${matched.join(', ')}); HIPAA mode does not permit clinical content over email`,
        details: { matchedTerms: matched },
      };
    }
  }

  return { allowed: true };
}
