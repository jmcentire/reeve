// Resend email adapter. Used in staging + production. Sends via the Resend
// HTTP API. The default `from` address comes from configuration; callers
// can override per-message.

import { Resend } from 'resend';
import type { EmailMessage, EmailSender } from './interface.js';

export interface ResendEmailSenderConfig {
  readonly apiKey: string;
  readonly defaultFrom: string; // e.g. 'Reeve <hello@reeve.tools>'
}

export class ResendEmailSender implements EmailSender {
  private readonly client: Resend;
  private readonly defaultFrom: string;

  constructor(config: ResendEmailSenderConfig) {
    this.client = new Resend(config.apiKey);
    this.defaultFrom = config.defaultFrom;
  }

  async send(msg: EmailMessage): Promise<void> {
    const { error } = await this.client.emails.send(
      {
        from: msg.from ?? this.defaultFrom,
        to: msg.to,
        subject: msg.subject,
        text: msg.text,
        ...(msg.html ? { html: msg.html } : {}),
      },
      ...(msg.idempotencyKey ? [{ idempotencyKey: msg.idempotencyKey }] : []),
    );
    if (error) {
      throw new Error(`resend send failed: ${error.message ?? 'unknown error'}`);
    }
  }
}
