// Email adapter interface. Implementations live alongside (resend.ts for
// production, memory.ts for tests). Adapter is consumed by the auth flows
// and (later) by the operator-facing email surfaces — magic-link delivery,
// morning-summary digest, etc.

export interface EmailMessage {
  readonly to: string;
  readonly from?: string; // defaults to a configured sender
  readonly subject: string;
  readonly text: string;
  readonly html?: string;
  // Stable provider-side dedupe key for retryable operational mail. Resend
  // sends this as Idempotency-Key, so a process crash after dispatch can retry
  // without delivering the same page twice.
  readonly idempotencyKey?: string;
}

export interface EmailSender {
  send(msg: EmailMessage): Promise<void>;
}
