// In-memory telephony adapter for tests. Captures every send so a test
// can inspect what would have hit the wire. parseInboundSms is a thin
// passthrough — no signature verification — for tests that exercise
// downstream consumers without re-testing the production verification
// path.

import type { TenantId } from '../../domain/types.js';
import type {
  AnswerWithVoicemailArgs,
  InboundSmsMessage,
  InboundSmsRequest,
  InboundVoiceEvent,
  ParseInboundSmsResult,
  ParseInboundVoiceResult,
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
  // GAP-F-007: the idempotency key the shipper threaded through, so
  // tests can assert the key reaches the adapter.
  readonly idempotencyKey?: string;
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
      ...(args.idempotencyKey !== undefined ? { idempotencyKey: args.idempotencyKey } : {}),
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

  // Voice surface — the in-memory adapter ignores signature verification
  // entirely and parses the body as a structured InboundVoiceEvent. Tests
  // that need to exercise the production verification path use the real
  // TelnyxAdapter with an injected keypair instead.
  async parseInboundVoice(req: InboundSmsRequest): Promise<ParseInboundVoiceResult> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(req.body);
    } catch {
      return { kind: 'malformed' };
    }
    if (!parsed || typeof parsed !== 'object') return { kind: 'malformed' };
    const obj = parsed as { kind?: unknown };
    if (
      obj.kind === 'call_initiated' ||
      obj.kind === 'recording_saved' ||
      obj.kind === 'transcription_saved'
    ) {
      return { kind: 'event', event: parsed as InboundVoiceEvent };
    }
    return { kind: 'malformed' };
  }

  readonly answerCalls: AnswerWithVoicemailArgs[] = [];

  async answerWithVoicemail(args: AnswerWithVoicemailArgs): Promise<void> {
    this.answerCalls.push(args);
  }

  reset(): void {
    this.sends.length = 0;
    this.answerCalls.length = 0;
    this.nextId = 1;
  }
}
