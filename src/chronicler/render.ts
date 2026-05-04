// Story renderer — turns a Story into a one-paragraph summary.
//
// This is the v0.6 baseline: rule-based, no LLM call. The eventual
// chronicler sidecar runs richer LLM-driven summarization and
// pushes structured prose back via an HTTP endpoint. Until then,
// this renderer captures the high-frequency story shapes
// (proposed → decided → shipped, proposed → failed, message
// received → flagged) using template strings, and falls back to
// "<n> events" for any group it doesn't recognize.

import type { Story } from './correlate.js';

// One-line headline + optional details list. Renderers in the
// operator dashboard consume both: headline as the bold lead,
// details as a bulleted breakdown.
export interface StoryRender {
  readonly headline: string;
  readonly details: readonly string[];
}

export function renderStory(story: Story): StoryRender {
  const eventTypes = story.events.map((e) => e.eventType);
  // Common shapes — match in priority order from most-specific to
  // least so a single story doesn't get rendered twice.
  if (eventTypes.includes('action_failed')) {
    return renderFailed(story);
  }
  if (
    eventTypes.includes('action_shipped') ||
    eventTypes.includes('action_shipped_auto')
  ) {
    return renderShipped(story);
  }
  if (eventTypes.includes('action_decided')) {
    return renderDecided(story);
  }
  if (eventTypes.includes('action_proposed')) {
    return renderProposed(story);
  }
  // Generic fallback: list event types and counts.
  return renderGeneric(story);
}

function renderFailed(story: Story): StoryRender {
  const fail = story.events.find((e) => e.eventType === 'action_failed');
  const proposed = story.events.find((e) => e.eventType === 'action_proposed');
  const actionType =
    typeofActionType(fail?.summary.actionType) ?? typeofActionType(proposed?.summary.actionType);
  const reason = typeof fail?.summary.reason === 'string' ? fail.summary.reason : 'no reason given';
  return {
    headline: `${actionType ?? 'Action'} failed at ship time`,
    details: [
      formatDuration(story.firstEventAt, story.lastEventAt),
      `Reason: ${reason}`,
    ],
  };
}

function renderShipped(story: Story): StoryRender {
  const shipped = story.events.find(
    (e) => e.eventType === 'action_shipped' || e.eventType === 'action_shipped_auto',
  );
  const actionType = typeofActionType(shipped?.summary.actionType);
  const auto = shipped?.eventType === 'action_shipped_auto';
  const operatorReviewed = story.hasOperatorReview;
  const verb = auto ? 'auto-shipped' : operatorReviewed ? 'shipped after operator review' : 'shipped';
  return {
    headline: `${actionType ?? 'Action'} ${verb}`,
    details: [
      formatDuration(story.firstEventAt, story.lastEventAt),
      `${story.events.length} event${story.events.length === 1 ? '' : 's'} recorded`,
    ],
  };
}

function renderDecided(story: Story): StoryRender {
  const decided = story.events.find((e) => e.eventType === 'action_decided');
  const actionType = typeofActionType(decided?.summary.actionType);
  const disposition =
    typeof decided?.summary.disposition === 'string' ? decided.summary.disposition : 'decided';
  return {
    headline: `${actionType ?? 'Action'} ${disposition}; awaiting ship`,
    details: [
      formatDuration(story.firstEventAt, story.lastEventAt),
      `${story.events.length} event${story.events.length === 1 ? '' : 's'} so far`,
    ],
  };
}

function renderProposed(story: Story): StoryRender {
  const proposed = story.events.find((e) => e.eventType === 'action_proposed');
  const actionType = typeofActionType(proposed?.summary.actionType);
  const reviewClass =
    typeof proposed?.summary.reviewClass === 'string' ? proposed.summary.reviewClass : null;
  return {
    headline: `${actionType ?? 'Action'} proposed; pending operator review`,
    details: [
      formatDuration(story.firstEventAt, story.lastEventAt),
      ...(reviewClass ? [`Review class: ${reviewClass}`] : []),
    ],
  };
}

function renderGeneric(story: Story): StoryRender {
  const counts = new Map<string, number>();
  for (const e of story.events) {
    counts.set(e.eventType, (counts.get(e.eventType) ?? 0) + 1);
  }
  const breakdown = [...counts.entries()]
    .map(([type, n]) => `${type} × ${n}`)
    .join(', ');
  return {
    headline: `${story.events.length} event${story.events.length === 1 ? '' : 's'} on this conversation`,
    details: [
      formatDuration(story.firstEventAt, story.lastEventAt),
      breakdown,
    ],
  };
}

function typeofActionType(value: unknown): string | null {
  return typeof value === 'string' ? value.replace(/_/g, ' ') : null;
}

function formatDuration(from: Date, to: Date): string {
  if (from.getTime() === to.getTime()) {
    return `at ${formatTime(from)}`;
  }
  return `from ${formatTime(from)} to ${formatTime(to)}`;
}

function formatTime(d: Date): string {
  // ISO with seconds dropped — operators read times in roughly
  // minute precision; chronicler isn't a debug surface.
  return d.toISOString().slice(0, 16).replace('T', ' ') + 'Z';
}
