// Chronicler — event-to-story correlation (#94).
//
// Reeve's event log is the canonical record of every interaction
// with a customer (webhook in, agent draft, operator decision,
// outbound ship, ticket close). Read raw, the log is dense — most
// rows are infrastructure noise. Chronicler is the layer that
// folds the raw stream into one human-readable narrative per
// (tenant, conversation): "On Tuesday Bob asked about a clogged
// drain; receptionist drafted an SMS reply; operator approved at
// 9:14am; SMS shipped via Telnyx at 9:15am." That's the surface
// the operator wants on the morning dashboard, not 30 raw event
// rows.
//
// Today (in-process correlation): consume events from
// listEvents() filtered by tenant, group by correlation_id,
// emit a Story per group.
//
// Tomorrow (eventual sidecar): the chronicler service (~/Code/
// chronicler — a separate Python or Rust process per kindex
// `5646d1a7d480`) consumes the events table via a read-only DB
// user, runs richer LLM-driven summarization, and pushes
// structured stories back into reeve via an HTTP endpoint. The
// in-process function in this file is the v0.6 baseline that
// guarantees the surface exists and the data model is sound
// before standing up another Fly app.

import type { TenantId } from '../domain/types.js';
import type { DomainEvent } from '../persistence/events.js';
import { listEvents } from '../persistence/events.js';

export interface StoryEvent {
  readonly id: string;
  readonly eventType: string;
  readonly actor: string;
  readonly occurredAt: Date;
  // Whitelisted slim payload for the story view — we never carry
  // the full event payload through to the operator UI because
  // most fields are noise (full message bodies are PHI in HIPAA
  // mode and shouldn't show up in a recap). Renderers pick
  // exactly the fields they need from this map.
  readonly summary: Readonly<Record<string, unknown>>;
}

export interface Story {
  // Stories are keyed by correlation_id. When a group of events
  // shares no correlation_id (system-level events like
  // tenant_provisioned), we group them into a single
  // 'unaggregated' story per day.
  readonly correlationId: string | null;
  readonly firstEventAt: Date;
  readonly lastEventAt: Date;
  readonly events: readonly StoryEvent[];
  // Convenience flags computed during correlation so renderers
  // don't have to walk the events list to answer common questions.
  readonly hasShippedAction: boolean;
  readonly hasFailedAction: boolean;
  readonly hasOperatorReview: boolean;
}

interface CorrelateArgs {
  readonly tenantId: TenantId;
  readonly limit?: number; // default 200 raw events scanned
  // When set, only stories with at least this many events are
  // returned. Useful for filtering out single-event noise on the
  // dashboard summary.
  readonly minEventsPerStory?: number;
}

// Pull recent events for the tenant, group by correlation_id,
// project each event into a slim StoryEvent, and emit Stories
// sorted by most recent activity first.
export async function correlateRecentStories(args: CorrelateArgs): Promise<readonly Story[]> {
  const events = await listEvents(args.tenantId, { limit: args.limit ?? 200 });
  return correlateEvents(events, { minEventsPerStory: args.minEventsPerStory ?? 1 });
}

// Pure correlation step. Exposed separately so unit tests can
// drive it with synthetic events without touching Postgres, and
// so the eventual sidecar can call this same function on the
// events it has fetched directly.
export function correlateEvents(
  events: readonly DomainEvent[],
  options: { readonly minEventsPerStory?: number } = {},
): readonly Story[] {
  const minEvents = options.minEventsPerStory ?? 1;
  const groups = new Map<string, DomainEvent[]>();
  for (const e of events) {
    const key = e.correlationId ?? `_unaggregated_${dayBucket(e.occurredAt)}`;
    const list = groups.get(key);
    if (list) {
      list.push(e);
    } else {
      groups.set(key, [e]);
    }
  }

  const stories: Story[] = [];
  for (const [key, group] of groups) {
    if (group.length < minEvents) continue;
    // Sort each group's events oldest-first so the renderer sees
    // them in chronological order regardless of how the source
    // query returned them.
    group.sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
    const first = group[0];
    const last = group[group.length - 1];
    if (!first || !last) continue;
    const correlationId = key.startsWith('_unaggregated_') ? null : key;
    stories.push({
      correlationId,
      firstEventAt: first.occurredAt,
      lastEventAt: last.occurredAt,
      events: group.map(toStoryEvent),
      hasShippedAction: group.some(
        (e) => e.eventType === 'action_shipped' || e.eventType === 'action_shipped_auto',
      ),
      hasFailedAction: group.some((e) => e.eventType === 'action_failed'),
      hasOperatorReview: group.some(
        (e) =>
          e.eventType === 'action_decided' &&
          typeof e.payload.decided_by === 'string' &&
          e.payload.decided_by.startsWith('operator:'),
      ),
    });
  }

  // Most-recent activity first.
  stories.sort((a, b) => b.lastEventAt.getTime() - a.lastEventAt.getTime());
  return stories;
}

// Project an event into the slim StoryEvent shape. Only
// renderable fields make the cut; PII-laden bodies are
// deliberately excluded — the operator clicks through to the
// underlying conversation/action when they want full content.
function toStoryEvent(e: DomainEvent): StoryEvent {
  const summary: Record<string, unknown> = {};
  // Whitelist of safe fields by event type. Anything not enumerated
  // here is dropped — fail-closed against accidentally surfacing
  // sensitive payload through the recap.
  switch (e.eventType) {
    case 'action_proposed':
      pluck(e.payload, summary, ['actionType', 'reviewClass', 'confidence']);
      break;
    case 'action_decided':
      pluck(e.payload, summary, ['actionType', 'disposition', 'decided_by']);
      break;
    case 'action_shipped':
    case 'action_shipped_auto':
      pluck(e.payload, summary, ['actionType', 'externalSendId']);
      break;
    case 'action_failed':
      pluck(e.payload, summary, ['actionType', 'reason']);
      break;
    case 'message_received':
      pluck(e.payload, summary, ['channel', 'direction']);
      break;
    case 'ticket_proposed':
    case 'ticket_completed':
      pluck(e.payload, summary, ['priority', 'status']);
      break;
    default:
      // Unknown event type: leave summary empty. The renderer
      // shows the event_type alone, which is enough for the
      // operator to recognize what happened.
      break;
  }
  return {
    id: e.id,
    eventType: e.eventType,
    actor: e.actor,
    occurredAt: e.occurredAt,
    summary,
  };
}

function pluck(
  source: Readonly<Record<string, unknown>>,
  target: Record<string, unknown>,
  fields: readonly string[],
): void {
  for (const f of fields) {
    if (f in source) target[f] = source[f];
  }
}

// Returns the YYYY-MM-DD bucket for grouping un-correlated events.
// Each day's no-correlation events form a single ambient story
// rather than 50 single-event stories cluttering the dashboard.
function dayBucket(date: Date): string {
  return date.toISOString().slice(0, 10);
}
