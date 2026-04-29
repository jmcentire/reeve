// Inbound-voice orchestrator integration. Real Postgres for voice_calls,
// customers, conversations, messages. The MemoryTelephony captures
// answerWithVoicemail calls; the MemoryObjectStorage captures recording
// uploads.

import { afterAll, describe, expect, it } from 'vitest';
import { MemoryTelephony } from '../../../src/adapters/telephony/memory.js';
import {
  DefaultGreetingProvider,
  type VoicemailGreetingProvider,
  ingestCallInitiated,
  ingestRecordingSaved,
  ingestTranscriptionSaved,
} from '../../../src/jobs/inbound-voice.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { findConversationByExternalThread } from '../../../src/persistence/conversations.js';
import { findCustomerByPhone } from '../../../src/persistence/customer-phones.js';
import { withTenant } from '../../../src/persistence/tenant-context.js';
import { findVoiceCall } from '../../../src/persistence/voice-calls.js';
import { MemoryObjectStorage } from '../../../src/storage/r2.js';
import {
  closeAllPools,
  createTestTenant,
  registerTestHooks,
} from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

class StubGreeting implements VoicemailGreetingProvider {
  async greetingFor(): Promise<string> {
    return "Hi, you've reached Test Co. Leave a message.";
  }
}

function callInitiatedEvent(overrides: Partial<{ callId: string; from: string }> = {}) {
  return {
    kind: 'call_initiated' as const,
    callId: overrides.callId ?? 'call_001',
    callControlId: 'cc_001',
    fromNumber: overrides.from ?? '+15555550199',
    toNumber: '+15555550100',
    initiatedAt: new Date('2026-04-29T01:00:00Z'),
    raw: {},
  };
}

describe('ingestCallInitiated', () => {
  it('finds-or-creates customer + conversation, records voice_calls, and answers via the adapter', async () => {
    const tenant = await createTestTenant();
    const adapter = new MemoryTelephony();
    const greeting = new StubGreeting();

    const result = await ingestCallInitiated({
      tenantId: tenant.id,
      adapter,
      greetingProvider: greeting,
      event: callInitiatedEvent(),
    });

    expect(result.kind).toBe('answered');
    if (result.kind !== 'answered') throw new Error('expected answered');
    expect(result.call.callControlId).toBe('cc_001');
    expect(result.call.fromNumber).toBe('+15555550199');

    // Customer + conversation exist and are linked.
    const cust = await findCustomerByPhone(tenant.id, '+15555550199');
    expect(cust).not.toBeNull();
    const conv = await findConversationByExternalThread(tenant.id, 'memory', '+15555550199');
    expect(conv?.customerId).toBe(cust?.customerId);

    // Adapter saw exactly one answerWithVoicemail call with our greeting.
    expect(adapter.answerCalls).toHaveLength(1);
    expect(adapter.answerCalls[0]?.callControlId).toBe('cc_001');
    expect(adapter.answerCalls[0]?.greeting).toContain('Test Co');
  });

  it('a duplicate call.initiated does NOT re-answer the call', async () => {
    const tenant = await createTestTenant();
    const adapter = new MemoryTelephony();
    const greeting = new StubGreeting();

    const first = await ingestCallInitiated({
      tenantId: tenant.id,
      adapter,
      greetingProvider: greeting,
      event: callInitiatedEvent(),
    });
    expect(first.kind).toBe('answered');

    const second = await ingestCallInitiated({
      tenantId: tenant.id,
      adapter,
      greetingProvider: greeting,
      event: callInitiatedEvent(),
    });
    expect(second.kind).toBe('duplicate');
    expect(adapter.answerCalls).toHaveLength(1); // unchanged
  });
});

describe('DefaultGreetingProvider', () => {
  it("uses the voicemail prompt when voice_mode='voicemail'", async () => {
    const provider = new DefaultGreetingProvider(async () => ({
      name: "Mary's Plumbing",
      voiceMode: 'voicemail',
    }));
    const greeting = await provider.greetingFor('any' as never);
    expect(greeting).toContain("Mary's Plumbing");
    expect(greeting).toMatch(/leave a message/i);
  });

  it("uses the open-ended prompt when voice_mode='live'", async () => {
    const provider = new DefaultGreetingProvider(async () => ({
      name: "Mary's Plumbing",
      voiceMode: 'live',
    }));
    const greeting = await provider.greetingFor('any' as never);
    expect(greeting).toContain("Mary's Plumbing");
    expect(greeting).toMatch(/tell me what you need/i);
    expect(greeting).not.toMatch(/leave a message/i);
  });
});

describe('ingestRecordingSaved', () => {
  it('downloads from Telnyx, uploads to storage, attaches recording metadata', async () => {
    const tenant = await createTestTenant();
    const adapter = new MemoryTelephony();
    const greeting = new StubGreeting();
    await ingestCallInitiated({
      tenantId: tenant.id,
      adapter,
      greetingProvider: greeting,
      event: callInitiatedEvent({ callId: 'call_rec' }),
    });

    const storage = new MemoryObjectStorage();
    const recordingBytes = new Uint8Array([0xfe, 0xed, 0xfa, 0xce]);
    const fakeFetch: typeof fetch = (async () =>
      new Response(recordingBytes, {
        status: 200,
        headers: { 'content-type': 'audio/mpeg' },
      })) as typeof fetch;

    const result = await ingestRecordingSaved({
      tenantId: tenant.id,
      adapter,
      storage,
      fetchImpl: fakeFetch,
      event: {
        kind: 'recording_saved',
        callId: 'call_rec',
        recordingId: 'rec_1',
        recordingUrl: 'https://telnyx.example/rec/1.mp3',
        format: 'mp3',
        durationSeconds: 17,
        raw: {},
      },
    });

    expect(result.kind).toBe('stored');
    if (result.kind !== 'stored') throw new Error('expected stored');
    // Key includes tenant and customer ids — not just tenant — so
    // SAR/delete enumeration works by customer prefix.
    expect(result.objectKey).toMatch(
      new RegExp(`^recordings/${tenant.id}/[0-9a-f-]+/call_rec\\.mp3$`),
    );

    const customerId = (await findCustomerByPhone(tenant.id, '+15555550199'))?.customerId;
    if (!customerId) throw new Error('expected customer');
    const stored = await storage.getRecording({
      tenantId: tenant.id,
      customerId,
      callId: 'call_rec',
      extension: 'mp3',
    });
    expect(Array.from(stored)).toEqual([0xfe, 0xed, 0xfa, 0xce]);

    const call = await findVoiceCall(tenant.id, 'call_rec');
    expect(call?.recordingObjectKey).toBe(result.objectKey);
    expect(call?.recordingFormat).toBe('mp3');
    expect(call?.recordingDurationSeconds).toBe(17);
    expect(call?.recordingSavedAt).toBeInstanceOf(Date);
  });

  it('a duplicate recording.saved is a no-op (object key already set)', async () => {
    const tenant = await createTestTenant();
    const adapter = new MemoryTelephony();
    const greeting = new StubGreeting();
    await ingestCallInitiated({
      tenantId: tenant.id,
      adapter,
      greetingProvider: greeting,
      event: callInitiatedEvent({ callId: 'call_dup' }),
    });

    const storage = new MemoryObjectStorage();
    const fakeFetch: typeof fetch = (async () =>
      new Response(new Uint8Array([1]), {
        status: 200,
        headers: { 'content-type': 'audio/mpeg' },
      })) as typeof fetch;

    await ingestRecordingSaved({
      tenantId: tenant.id,
      adapter,
      storage,
      fetchImpl: fakeFetch,
      event: {
        kind: 'recording_saved',
        callId: 'call_dup',
        recordingId: 'r',
        recordingUrl: 'https://x',
        format: 'mp3',
        durationSeconds: 5,
        raw: {},
      },
    });

    let secondFetchCalled = false;
    const secondFetch: typeof fetch = (async () => {
      secondFetchCalled = true;
      return new Response(new Uint8Array([9]), { status: 200 });
    }) as typeof fetch;

    const second = await ingestRecordingSaved({
      tenantId: tenant.id,
      adapter,
      storage,
      fetchImpl: secondFetch,
      event: {
        kind: 'recording_saved',
        callId: 'call_dup',
        recordingId: 'r',
        recordingUrl: 'https://x',
        format: 'mp3',
        durationSeconds: 5,
        raw: {},
      },
    });
    expect(second.kind).toBe('duplicate');
    expect(secondFetchCalled).toBe(false);
  });

  it('returns unknown_call when recording.saved arrives for a never-initiated call', async () => {
    const tenant = await createTestTenant();
    const adapter = new MemoryTelephony();
    const storage = new MemoryObjectStorage();
    const result = await ingestRecordingSaved({
      tenantId: tenant.id,
      adapter,
      storage,
      event: {
        kind: 'recording_saved',
        callId: 'never_initiated',
        recordingId: 'r',
        recordingUrl: 'https://x',
        format: 'mp3',
        durationSeconds: 5,
        raw: {},
      },
    });
    expect(result.kind).toBe('unknown_call');
  });
});

describe('ingestTranscriptionSaved', () => {
  it('inserts a voice message and links it via voice_calls.message_id', async () => {
    const tenant = await createTestTenant();
    const adapter = new MemoryTelephony();
    const greeting = new StubGreeting();
    await ingestCallInitiated({
      tenantId: tenant.id,
      adapter,
      greetingProvider: greeting,
      event: callInitiatedEvent({ callId: 'call_t' }),
    });

    const result = await ingestTranscriptionSaved({
      tenantId: tenant.id,
      adapter,
      event: {
        kind: 'transcription_saved',
        callId: 'call_t',
        transcriptionId: 't_1',
        transcript: 'Hi this is Bob, please call me back about Tuesday.',
        language: 'en',
        raw: {},
      },
    });
    expect(result.kind).toBe('inserted');

    // The voice message landed in messages with channel='voice'.
    const message = await withTenant(tenant.id, async (client) => {
      const r = await client.query<{
        id: string;
        channel: string;
        body: string;
        external_id: string;
        external_vendor: string;
      }>(
        "SELECT id, channel, body, external_id, external_vendor FROM messages WHERE channel = 'voice'",
      );
      return r.rows[0] ?? null;
    });
    expect(message).not.toBeNull();
    expect(message?.body).toContain('Bob');
    expect(message?.external_id).toBe('call_t');
    expect(message?.external_vendor).toBe('memory');

    // voice_calls now points to the message.
    const call = await findVoiceCall(tenant.id, 'call_t');
    expect(call?.messageId).toBe(message?.id);
    expect(call?.transcribedAt).toBeInstanceOf(Date);
  });

  it('a duplicate transcription is a no-op (message_id already set)', async () => {
    const tenant = await createTestTenant();
    const adapter = new MemoryTelephony();
    const greeting = new StubGreeting();
    await ingestCallInitiated({
      tenantId: tenant.id,
      adapter,
      greetingProvider: greeting,
      event: callInitiatedEvent({ callId: 'call_t2' }),
    });
    const first = await ingestTranscriptionSaved({
      tenantId: tenant.id,
      adapter,
      event: {
        kind: 'transcription_saved',
        callId: 'call_t2',
        transcriptionId: 't',
        transcript: 'first',
        language: 'en',
        raw: {},
      },
    });
    expect(first.kind).toBe('inserted');

    const second = await ingestTranscriptionSaved({
      tenantId: tenant.id,
      adapter,
      event: {
        kind: 'transcription_saved',
        callId: 'call_t2',
        transcriptionId: 't',
        transcript: 'second (should not overwrite)',
        language: 'en',
        raw: {},
      },
    });
    expect(second.kind).toBe('duplicate');

    const count = await withTenant(tenant.id, async (client) => {
      const r = await client.query<{ count: string }>(
        "SELECT COUNT(*) AS count FROM messages WHERE channel = 'voice'",
      );
      return Number(r.rows[0]?.count ?? '0');
    });
    expect(count).toBe(1);
  });

  it('returns unknown_call when transcription arrives for a never-initiated call', async () => {
    const tenant = await createTestTenant();
    const adapter = new MemoryTelephony();
    const result = await ingestTranscriptionSaved({
      tenantId: tenant.id,
      adapter,
      event: {
        kind: 'transcription_saved',
        callId: 'never_initiated',
        transcriptionId: 't',
        transcript: 'x',
        language: 'en',
        raw: {},
      },
    });
    expect(result.kind).toBe('unknown_call');
  });
});
