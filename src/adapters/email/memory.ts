// In-memory email sender for tests. Captures sent messages so test bodies
// can inspect them.

import type { EmailMessage, EmailSender } from './interface.js';

export class MemoryEmailSender implements EmailSender {
  readonly sent: EmailMessage[] = [];

  async send(msg: EmailMessage): Promise<void> {
    this.sent.push(msg);
  }

  reset(): void {
    this.sent.length = 0;
  }

  // Convenience: find the most recent message to a particular recipient.
  findLastTo(recipient: string): EmailMessage | undefined {
    for (let i = this.sent.length - 1; i >= 0; i--) {
      if (this.sent[i]?.to === recipient) return this.sent[i];
    }
    return undefined;
  }
}
