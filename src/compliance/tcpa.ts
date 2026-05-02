// TCPA component. The Telephone Consumer Protection Act governs
// commercial telephone solicitation including SMS marketing. The
// $1,500-per-violation private right of action makes this the highest-
// priority compliance regime for any tenant sending SMS.
//
// What this component enforces (v0.5):
//   - **Capability layer**: outbound SMS to a phone whose
//     consent_state is 'revoked' is rejected before the vendor call.
//     Marketing-classed SMS to phones with consent_state='unknown'
//     also rejected; transactional SMS gets implied consent through
//     the customer-initiated thread.
//   - **Onboarding layer**: detection question "do you send marketing
//     texts?" — answering yes activates the component.
//
// Anticipated for v1+ (declared in `layers` for documentation):
//   - **Audit layer**: every consent change emits a structured event.
//     v0.5 already records consent_recorded_at + consent_source.
//   - **Logging layer**: phone numbers redacted in stdout when this
//     is active (currently relies on global pino redaction).
//   - **Retention layer**: consent records retained even after
//     customer deletion for the FTC-suggested 4-year period.
//
// What this component does NOT do today (deferred):
//   - Time-of-day restrictions (8am-9pm local time for marketing).
//     Requires per-tenant timezone awareness in the outbound shipper.
//   - DNC list cross-check. Requires a national DNC subscription;
//     v1+ as the customer base grows.
//   - Quiet-hours per state. Per-customer geo data is sparse in v0.5.

import type { ComplianceComponentSpec } from '../domain/compliance.js';
import { registerComplianceComponent } from './registry.js';

const TCPA_SPEC: ComplianceComponentSpec = {
  id: 'tcpa',
  name: 'TCPA — SMS consent tracking',
  description:
    'Tracks per-customer-phone consent state for SMS. STOP / UNSUBSCRIBE auto-revokes. Outbound to revoked phones is rejected before the vendor call.',
  version: '1.0.0',
  layers: ['capability', 'onboarding', 'audit'],
  requires: [],
  conflicts: [],
  bundles: [],
  detectionQuestions: [
    {
      id: 'sends_marketing_sms',
      prompt:
        'Do you send marketing or promotional SMS — appointment reminders, follow-ups, special offers? (Note: simple replies to a customer text are not "marketing" — TCPA covers texts you initiate.)',
    },
    {
      id: 'has_existing_optin_records',
      prompt:
        'Do you already have records of which customers have agreed to receive SMS from you? If yes, you can import them; if no, reeve will start tracking from now.',
    },
  ],
  // No operator-side action required for v0.5 TCPA — activation flips
  // the component live immediately. v1+ may add a self-attestation
  // step ("I confirm I have a documented opt-in process") for the
  // audit trail.
  operatorActions: [],
};

registerComplianceComponent(TCPA_SPEC);

// Re-exported for callers that want to reference the spec directly
// (e.g., the outbound shipper's enforcement helper).
export const TCPA_COMPONENT_ID = TCPA_SPEC.id;

// SMS message classification. Drives the consent gate: marketing
// requires an explicit consent grant; transactional rides on the
// implied consent of an already-active conversation.
export type SmsMessageClass = 'transactional' | 'marketing';

// Keywords that auto-revoke SMS consent per TCPA / industry standard.
// CTIA's Common Short Code Handbook lists STOP, END, CANCEL, UNSUBSCRIBE,
// QUIT as the canonical opt-out keywords. We accept any case and trim
// surrounding whitespace before matching.
const STOP_KEYWORDS: ReadonlySet<string> = new Set([
  'stop',
  'stopall',
  'end',
  'cancel',
  'unsubscribe',
  'quit',
]);

// Matches a customer-supplied SMS body against the canonical opt-out
// keywords. Returns true on an exact (single-word) match, case- and
// whitespace-insensitive. Conservative: a longer message that
// contains "stop" but means something else ("don't stop") does not
// trigger revocation. The trade-off is acceptable: a customer who
// genuinely wants to opt out can text "STOP" and be done.
export function isStopKeyword(body: string): boolean {
  const normalized = body.trim().toLowerCase();
  return STOP_KEYWORDS.has(normalized);
}

// Optional opt-in confirmation keyword. Some tenants have a flow
// where customers reply "YES" or "START" to confirm a marketing
// subscription. Mirrors the STOP detection.
const START_KEYWORDS: ReadonlySet<string> = new Set(['start', 'unstop', 'yes']);

export function isStartKeyword(body: string): boolean {
  const normalized = body.trim().toLowerCase();
  return START_KEYWORDS.has(normalized);
}
