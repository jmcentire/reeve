// SMS opt-out / opt-in keyword detection. Generic helpers for any
// path that needs to recognize STOP / START keywords on inbound SMS;
// not coupled to the TCPA compliance component.
//
// Per CTIA's Common Short Code Handbook, STOP / END / CANCEL /
// UNSUBSCRIBE / QUIT are the canonical opt-out keywords. We accept
// any case and trim surrounding whitespace before matching.
//
// Conservative: a longer message that contains "stop" but means
// something else ("don't stop") does not trigger revocation. The
// trade-off is acceptable: a customer who genuinely wants to opt
// out can text "STOP" and be done.

const STOP_KEYWORDS: ReadonlySet<string> = new Set([
  'stop',
  'stopall',
  'end',
  'cancel',
  'unsubscribe',
  'quit',
]);

const START_KEYWORDS: ReadonlySet<string> = new Set(['start', 'unstop', 'yes']);

export function isStopKeyword(body: string): boolean {
  const normalized = body.trim().toLowerCase();
  return STOP_KEYWORDS.has(normalized);
}

export function isStartKeyword(body: string): boolean {
  const normalized = body.trim().toLowerCase();
  return START_KEYWORDS.has(normalized);
}

// SMS message classification. Drives the consent gate: marketing
// requires an explicit consent grant; transactional rides on the
// implied consent of an already-active conversation.
export type SmsMessageClass = 'transactional' | 'marketing';
