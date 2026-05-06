// Chronicler — event-to-story correlation (#94). Unit tests for the
// pure correlator + renderer; integration with listEvents is
// covered indirectly via the operator dashboard surface.

import { describe, expect, it } from 'vitest';
import { correlateEvents } from '../../src/chronicler/correlate.ts';
import { renderStory } from '../../src/chronicler/render.ts';
import type { TenantId } from '../../src/domain/types.ts';
import type { DomainEvent } from '../../src/persistence/events.ts';

const TENANT = '00000000-0000-4000-8000-000000000001' as TenantId;

function evt(
  overrides: Partial<DomainEvent> & {
    eventType: string;
    occurredAt: Date;
  },
): DomainEvent {
  return {
    id: overrides.id ?? cryptoUuid(),
    tenantId: TENANT,
    actor: overrides.actor ?? 'system',
    correlationId: overrides.correlationId ?? null,
    payload: overrides.payload ?? {},
    prevHash: null,
    thisHash: 'unused-in-tests',
    eventType: overrides.eventType,
    occurredAt: overrides.occurredAt,
  };
}

let counter = 0;
function cryptoUuid(): string {
  counter += 1;
  return `00000000-0000-4000-8000-${counter.toString(16).padStart(12, '0')}`;
}

describe('correlateEvents', () => {
  it('groups events by correlation_id and orders chronologically within a group', () => {
    const conv = 'conv-1';
    const events: DomainEvent[] = [
      evt({
        eventType: 'action_decided',
        correlationId: conv,
        occurredAt: new Date('2026-05-04T10:01:00Z'),
        payload: {
          actionType: 'send_email_reply',
          disposition: 'approved',
          decided_by: 'operator:1',
        },
      }),
      evt({
        eventType: 'action_proposed',
        correlationId: conv,
        occurredAt: new Date('2026-05-04T10:00:00Z'),
        payload: { actionType: 'send_email_reply', reviewClass: 'standard', confidence: 0.7 },
      }),
      evt({
        eventType: 'action_shipped',
        correlationId: conv,
        occurredAt: new Date('2026-05-04T10:02:00Z'),
        payload: { actionType: 'send_email_reply', externalSendId: 'ext-1' },
      }),
    ];
    const stories = correlateEvents(events);
    expect(stories).toHaveLength(1);
    const s = stories[0];
    expect(s).toBeDefined();
    if (!s) return;
    expect(s.correlationId).toBe(conv);
    expect(s.events.map((e) => e.eventType)).toEqual([
      'action_proposed',
      'action_decided',
      'action_shipped',
    ]);
    expect(s.hasShippedAction).toBe(true);
    expect(s.hasOperatorReview).toBe(true);
    expect(s.hasFailedAction).toBe(false);
  });

  it('separates events into stories per correlation_id', () => {
    const events: DomainEvent[] = [
      evt({
        eventType: 'action_proposed',
        correlationId: 'a',
        occurredAt: new Date('2026-05-04T10:00:00Z'),
      }),
      evt({
        eventType: 'action_proposed',
        correlationId: 'b',
        occurredAt: new Date('2026-05-04T11:00:00Z'),
      }),
      evt({
        eventType: 'action_decided',
        correlationId: 'a',
        occurredAt: new Date('2026-05-04T10:05:00Z'),
      }),
    ];
    const stories = correlateEvents(events);
    expect(stories).toHaveLength(2);
    const byCid = new Map(stories.map((s) => [s.correlationId, s]));
    expect(byCid.get('a')?.events).toHaveLength(2);
    expect(byCid.get('b')?.events).toHaveLength(1);
  });

  it('groups uncorrelated events into a single per-day story', () => {
    const day = new Date('2026-05-04T12:00:00Z');
    const events: DomainEvent[] = [
      evt({ eventType: 'tenant_provisioned', correlationId: null, occurredAt: day }),
      evt({
        eventType: 'plugin_egress_called',
        correlationId: null,
        occurredAt: new Date(day.getTime() + 60_000),
      }),
    ];
    const stories = correlateEvents(events);
    expect(stories).toHaveLength(1);
    expect(stories[0]?.correlationId).toBeNull();
    expect(stories[0]?.events).toHaveLength(2);
  });

  it('drops singleton stories when minEventsPerStory > 1', () => {
    const events: DomainEvent[] = [
      evt({
        eventType: 'action_proposed',
        correlationId: 'a',
        occurredAt: new Date('2026-05-04T10:00:00Z'),
      }),
      evt({
        eventType: 'action_proposed',
        correlationId: 'b',
        occurredAt: new Date('2026-05-04T11:00:00Z'),
      }),
      evt({
        eventType: 'action_decided',
        correlationId: 'b',
        occurredAt: new Date('2026-05-04T11:05:00Z'),
      }),
    ];
    const stories = correlateEvents(events, { minEventsPerStory: 2 });
    expect(stories).toHaveLength(1);
    expect(stories[0]?.correlationId).toBe('b');
  });

  it('sorts stories by most recent activity first', () => {
    const events: DomainEvent[] = [
      evt({
        eventType: 'action_proposed',
        correlationId: 'older',
        occurredAt: new Date('2026-05-04T08:00:00Z'),
      }),
      evt({
        eventType: 'action_proposed',
        correlationId: 'newer',
        occurredAt: new Date('2026-05-04T20:00:00Z'),
      }),
    ];
    const stories = correlateEvents(events);
    expect(stories[0]?.correlationId).toBe('newer');
    expect(stories[1]?.correlationId).toBe('older');
  });

  it('whitelists payload fields per event type — no PII bleeds through', () => {
    const events: DomainEvent[] = [
      evt({
        eventType: 'action_proposed',
        correlationId: 'a',
        occurredAt: new Date('2026-05-04T10:00:00Z'),
        payload: {
          actionType: 'send_email_reply',
          reviewClass: 'standard',
          confidence: 0.8,
          // these MUST NOT survive into the story event:
          body: 'Hi customer, here is your appointment...',
          to: 'customer@example.com',
          payload_secrets: 'api-key-leak',
        },
      }),
    ];
    const stories = correlateEvents(events);
    const summary = stories[0]?.events[0]?.summary ?? {};
    expect(summary).toEqual({
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.8,
    });
    expect(summary).not.toHaveProperty('body');
    expect(summary).not.toHaveProperty('to');
    expect(summary).not.toHaveProperty('payload_secrets');
  });
});

describe('renderStory', () => {
  it('renders a shipped action with operator review', () => {
    const events: DomainEvent[] = [
      evt({
        eventType: 'action_proposed',
        correlationId: 'a',
        occurredAt: new Date('2026-05-04T10:00:00Z'),
        payload: { actionType: 'send_email_reply' },
      }),
      evt({
        eventType: 'action_decided',
        correlationId: 'a',
        occurredAt: new Date('2026-05-04T10:05:00Z'),
        payload: {
          actionType: 'send_email_reply',
          disposition: 'approved',
          decided_by: 'operator:1',
        },
      }),
      evt({
        eventType: 'action_shipped',
        correlationId: 'a',
        occurredAt: new Date('2026-05-04T10:06:00Z'),
        payload: { actionType: 'send_email_reply' },
      }),
    ];
    const [story] = correlateEvents(events);
    expect(story).toBeDefined();
    if (!story) return;
    const r = renderStory(story);
    expect(r.headline).toMatch(/send email reply.*shipped after operator review/);
    expect(r.details.some((d) => d.includes('from'))).toBe(true);
  });

  it('renders an auto-shipped action distinctly', () => {
    const events: DomainEvent[] = [
      evt({
        eventType: 'action_proposed',
        correlationId: 'a',
        occurredAt: new Date('2026-05-04T10:00:00Z'),
        payload: { actionType: 'send_sms_reply' },
      }),
      evt({
        eventType: 'action_shipped_auto',
        correlationId: 'a',
        occurredAt: new Date('2026-05-04T10:00:30Z'),
        payload: { actionType: 'send_sms_reply' },
      }),
    ];
    const [story] = correlateEvents(events);
    expect(story).toBeDefined();
    if (!story) return;
    const r = renderStory(story);
    expect(r.headline).toMatch(/auto-shipped/);
  });

  it('renders a failed action with reason', () => {
    const events: DomainEvent[] = [
      evt({
        eventType: 'action_proposed',
        correlationId: 'a',
        occurredAt: new Date('2026-05-04T10:00:00Z'),
        payload: { actionType: 'send_email_reply' },
      }),
      evt({
        eventType: 'action_failed',
        correlationId: 'a',
        occurredAt: new Date('2026-05-04T10:01:00Z'),
        payload: { actionType: 'send_email_reply', reason: 'tcpa: recipient revoked consent' },
      }),
    ];
    const [story] = correlateEvents(events);
    expect(story).toBeDefined();
    if (!story) return;
    const r = renderStory(story);
    expect(r.headline).toMatch(/failed at ship time/);
    expect(r.details.join(' ')).toContain('tcpa: recipient revoked consent');
  });

  it('renders a proposed-but-not-decided action as awaiting review', () => {
    const events: DomainEvent[] = [
      evt({
        eventType: 'action_proposed',
        correlationId: 'a',
        occurredAt: new Date('2026-05-04T10:00:00Z'),
        payload: { actionType: 'propose_appointment', reviewClass: 'standard' },
      }),
    ];
    const [story] = correlateEvents(events);
    expect(story).toBeDefined();
    if (!story) return;
    const r = renderStory(story);
    expect(r.headline).toMatch(/propose appointment.*pending operator review/);
  });

  it('falls back to a generic count for unknown shapes', () => {
    const events: DomainEvent[] = [
      evt({
        eventType: 'something_we_dont_render',
        correlationId: 'a',
        occurredAt: new Date('2026-05-04T10:00:00Z'),
      }),
      evt({
        eventType: 'something_else',
        correlationId: 'a',
        occurredAt: new Date('2026-05-04T10:01:00Z'),
      }),
    ];
    const [story] = correlateEvents(events);
    expect(story).toBeDefined();
    if (!story) return;
    const r = renderStory(story);
    expect(r.headline).toMatch(/2 events on this conversation/);
  });
});
