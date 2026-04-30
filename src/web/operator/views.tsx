// View renderers for the operator chat. Each agent rendering tool
// produces a structured payload that lands on the chat turn's payload
// field; the chat UI maps payload.kind → a JSX component here.
//
// The agent never produces HTML directly. The agent produces structured
// data; this module owns the markup. That separation matters because:
//   - the data is auditable and can be re-rendered when the markup changes;
//   - the agent can't inject arbitrary HTML by gaming a tool argument;
//   - tests can assert on the data shape, not on string-matching markup.

import type { FC } from 'hono/jsx';

// Discriminated union of every view kind reeve can render. Add new
// kinds here when new rendering tools land in operator.ts.
export type ViewPayload =
  | CustomerProfileViewPayload
  | EligibleOperatorsViewPayload
  | OnboardingStepCompleteViewPayload
  | UnknownViewPayload;

export interface OnboardingStepCompleteViewPayload {
  readonly kind: 'onboarding_step_complete';
  readonly step: number;
  readonly nextStep: number;
  readonly detail?: Readonly<Record<string, unknown>>;
}

export interface CustomerProfileViewPayload {
  readonly kind: 'customer_profile';
  readonly customerProfile: SerializedCustomerProfile;
}

export interface EligibleOperatorsViewPayload {
  readonly kind: 'eligible_operators';
  readonly candidates: readonly EligibleOperatorCandidate[];
}

export interface EligibleOperatorCandidate {
  readonly operatorId: string;
  readonly operatorName: string;
  readonly eligible: boolean;
  readonly score: number;
  readonly reasons: readonly string[];
}

interface UnknownViewPayload {
  readonly kind: string;
  readonly [key: string]: unknown;
}

// Wire-format mirror of CustomerProfile from src/persistence. Dates are
// ISO strings since the payload roundtrips through JSONB.
export interface SerializedCustomerProfile {
  readonly customer: {
    readonly id: string;
    readonly displayName: string | null;
    readonly notes: string | null;
    readonly status: string;
    readonly createdAt: string;
  };
  readonly emails: readonly string[];
  readonly phones: readonly string[];
  readonly messageCount: number;
  readonly firstSeenAt: string | null;
  readonly pendingActionCount: number;
  readonly recentTimeline: readonly SerializedTimelineItem[];
}

type SerializedTimelineItem =
  | {
      readonly type: 'message';
      readonly occurredAt: string;
      readonly direction: 'inbound' | 'outbound';
      readonly channel: string;
      readonly subject: string | null;
      readonly preview: string | null;
    }
  | {
      readonly type: 'calendar_event';
      readonly occurredAt: string;
      readonly summary: string | null;
      readonly startsAt: string;
      readonly endsAt: string;
      readonly status: 'confirmed' | 'tentative' | 'cancelled';
    };

// Top-level entry point: takes whatever the chat layer found in
// payload.view and returns the right component, or a soft fallback when
// the kind is unknown (forward compat with future renderers we haven't
// shipped to this client yet).
export const ViewRenderer: FC<{ view: unknown }> = ({ view }) => {
  if (!view || typeof view !== 'object') return null;
  const kind = (view as { kind?: unknown }).kind;
  if (kind === 'customer_profile') {
    const profile = (view as CustomerProfileViewPayload).customerProfile;
    if (!profile) return <UnknownView />;
    return <CustomerProfileCard profile={profile} />;
  }
  if (kind === 'eligible_operators') {
    const candidates = (view as EligibleOperatorsViewPayload).candidates;
    if (!Array.isArray(candidates)) return <UnknownView />;
    return <EligibleOperatorsCard candidates={candidates} />;
  }
  if (kind === 'onboarding_step_complete') {
    const v = view as OnboardingStepCompleteViewPayload;
    return <OnboardingStepCompleteCard step={v.step} nextStep={v.nextStep} />;
  }
  return <UnknownView />;
};

const OnboardingStepCompleteCard: FC<{ step: number; nextStep: number }> = ({ step, nextStep }) => (
  <article class="mt-2 rounded-md border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-900">
    <span class="font-medium">Step {step} done.</span>
    <span class="ml-2 text-emerald-800">Next: step {nextStep} of 8.</span>
  </article>
);

const EligibleOperatorsCard: FC<{ candidates: readonly EligibleOperatorCandidate[] }> = ({
  candidates,
}) => (
  <article class="mt-2 rounded-xl border border-stone-200 bg-white p-4 shadow-sm">
    <header class="flex items-baseline justify-between">
      <h3 class="text-base font-semibold text-stone-900">Candidate ranking</h3>
      <span class="text-xs text-stone-500">
        {candidates.filter((c) => c.eligible).length} eligible · {candidates.length} considered
      </span>
    </header>
    {candidates.length === 0 ? (
      <p class="mt-3 text-sm text-stone-600">No technicians on this tenant yet.</p>
    ) : (
      <ol class="mt-3 flex flex-col gap-2 text-sm">
        {candidates.map((c, idx) => (
          <li
            key={c.operatorId}
            class={`rounded-md border p-2 ${
              c.eligible
                ? 'border-emerald-200 bg-emerald-50'
                : 'border-stone-200 bg-stone-50 text-stone-500'
            }`}
          >
            <div class="flex items-baseline justify-between">
              <span class="font-medium text-stone-900">
                {c.eligible ? `${idx + 1}. ` : ''}
                {c.operatorName}
              </span>
              <span class="font-mono text-xs text-stone-600">
                {c.eligible ? `score ${(c.score * 100).toFixed(0)}` : 'ineligible'}
              </span>
            </div>
            {c.reasons.length > 0 ? (
              <ul class="mt-1 list-disc pl-5 text-xs text-stone-600">
                {c.reasons.map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
            ) : null}
          </li>
        ))}
      </ol>
    )}
  </article>
);

const CustomerProfileCard: FC<{ profile: SerializedCustomerProfile }> = ({ profile }) => (
  <article class="mt-2 rounded-xl border border-stone-200 bg-white p-4 shadow-sm">
    <header class="flex items-baseline justify-between">
      <h3 class="text-base font-semibold text-stone-900">
        {profile.customer.displayName || profile.emails[0] || profile.phones[0] || 'Customer'}
      </h3>
      <span class="text-xs text-stone-500">
        {profile.messageCount} message{profile.messageCount === 1 ? '' : 's'}
        {profile.firstSeenAt ? ` · since ${formatDate(profile.firstSeenAt)}` : ''}
      </span>
    </header>

    {profile.pendingActionCount > 0 ? (
      <p class="mt-2 inline-block rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-900">
        {profile.pendingActionCount} pending action{profile.pendingActionCount === 1 ? '' : 's'} for
        you
      </p>
    ) : null}

    {profile.emails.length > 0 || profile.phones.length > 0 ? (
      <div class="mt-1 flex flex-wrap gap-x-3 font-mono text-xs text-stone-600">
        {profile.emails.length > 0 ? <span>✉ {profile.emails.join(', ')}</span> : null}
        {profile.phones.length > 0 ? <span>☏ {profile.phones.join(', ')}</span> : null}
      </div>
    ) : null}
    {profile.customer.notes ? (
      <p class="mt-2 text-sm text-stone-700">{profile.customer.notes}</p>
    ) : null}

    {profile.recentTimeline.length === 0 ? (
      <p class="mt-3 text-xs text-stone-500">No recent activity.</p>
    ) : (
      <ol class="mt-3 flex flex-col gap-1.5 text-xs text-stone-700">
        {profile.recentTimeline.slice(0, 5).map((item) => (
          <li key={`${item.type}-${item.occurredAt}`}>
            <TimelineRow item={item} />
          </li>
        ))}
      </ol>
    )}
  </article>
);

const TimelineRow: FC<{ item: SerializedTimelineItem }> = ({ item }) => {
  if (item.type === 'message') {
    const arrow = item.direction === 'inbound' ? '←' : '→';
    return (
      <div>
        <span class="text-stone-400">{formatDate(item.occurredAt)}</span>
        <span class="ml-2 font-medium text-stone-600">
          {arrow} {item.channel}
        </span>
        {item.subject ? <span class="ml-2 text-stone-800">{item.subject}</span> : null}
        {item.preview ? (
          <span class="ml-2 text-stone-500">— {truncate(item.preview, 60)}</span>
        ) : null}
      </div>
    );
  }
  const tone =
    item.status === 'cancelled'
      ? 'text-stone-500 line-through'
      : item.status === 'tentative'
        ? 'text-amber-700'
        : 'text-stone-800';
  return (
    <div>
      <span class="text-stone-400">{formatDate(item.startsAt)}</span>
      <span class="ml-2 font-medium text-stone-600">📅</span>
      <span class={`ml-2 ${tone}`}>{item.summary ?? '(no summary)'}</span>
    </div>
  );
};

const UnknownView: FC = () => (
  <article class="mt-2 rounded-md border border-dashed border-stone-300 bg-white p-3 text-xs text-stone-500">
    The agent tried to render a view this client doesn't know how to display yet.
  </article>
);

function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().slice(0, 10);
}

function truncate(s: string, n: number): string {
  if (s.length <= n) return s;
  return `${s.slice(0, n).trimEnd()}…`;
}
