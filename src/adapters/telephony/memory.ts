// In-memory telephony adapter for tests. Captures every send so a test
// can inspect what would have hit the wire. parseInboundSms is a thin
// passthrough — no signature verification — for tests that exercise
// downstream consumers without re-testing the production verification
// path.

import type { TenantId } from '../../domain/types.js';
import type {
  InboundSmsMessage,
  InboundSmsRequest,
  ParseInboundSmsResult,
  SendSmsArgs,
  SendSmsResult,
  Telephony,
} from './interface.js';

export interface RecordedSend {
  readonly tenantId: TenantId;
  readonly to: string;
  readonly body: string;
  readonly externalId: string;
  readonly fromNumber: string;
  readonly sentAt: Date;
}

export class MemoryTelephony implements Telephony {
  readonly vendor = 'memory';
  readonly sends: RecordedSend[] = [];
  private nextId = 1;

  constructor(private readonly fromNumber = '+15550000000') {}

  async sendSms(args: SendSmsArgs): Promise<SendSmsResult> {
    const externalId = `mem-${this.nextId++}`;
    this.sends.push({
      tenantId: args.tenantId,
      to: args.to,
      body: args.body,
      externalId,
      fromNumber: this.fromNumber,
      sentAt: new Date(),
    });
    return { externalId, fromNumber: this.fromNumber };
  }

  async parseInboundSms(req: InboundSmsRequest): Promise<ParseInboundSmsResult> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(req.body);
    } catch {
      return { kind: 'malformed' };
    }
    if (!parsed || typeof parsed !== 'object') return { kind: 'malformed' };
    const obj = parsed as Partial<InboundSmsMessage> & { received_at?: string };
    if (!obj.externalId || !obj.fromNumber || !obj.toNumber) return { kind: 'malformed' };
    return {
      kind: 'message',
      message: {
        externalId: obj.externalId,
        fromNumber: obj.fromNumber,
        toNumber: obj.toNumber,
        body: obj.body ?? '',
        receivedAt: obj.received_at ? new Date(obj.received_at) : new Date(),
        raw: (obj.raw as Record<string, unknown>) ?? {},
      },
    };
  }

  reset(): void {
    this.sends.length = 0;
    this.nextId = 1;
  }
}
