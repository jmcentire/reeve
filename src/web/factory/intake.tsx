// Software-factory intake wizard (plan 06, Phase 1; WSF §7.1 no-JS wizard).
//
// A multi-step PRG wizard that completes with JavaScript DISABLED. Each step
// is a GET that renders a plain server-rendered form; each POST carries a CSRF
// token, updates the persisted draft, and 303-redirects (Post/Redirect/Get)
// to the next step. State lives in a persisted draft row keyed by id in the
// URL — never in required client JS. Server-side validation is authoritative;
// the codified comprehensiveness gate (src/domain/factory/comprehensiveness.ts)
// runs on final submit and its verdict is rendered.
//
// WHO IS THE USER (plan open-question 3): DEFAULT = the authenticated
// OWNER/operator surface, owner-only. This reuses the existing operator
// session middleware (requireRole(['owner'])) and does NOT open a public
// unauthenticated surface. Flagged for Jeremy.
//
// Progressive enhancement: a client validator MAY draw from the same
// comprehensiveness ruleset, but is never required — this wizard is fully
// functional over plain HTTP with no script executing.

import { Hono } from 'hono';
import type { FC } from 'hono/jsx';
import {
  FACTORY_SUBMISSION_KINDS,
  type FactoryInfoQuestion,
  type FactorySubmissionKind,
} from '../../domain/factory/types.js';
import { runComprehensivenessRound } from '../../factory/comprehensiveness-loop.js';
import { logger } from '../../observability/logger.js';
import {
  type FactoryReviewRecord,
  type FactorySubmissionId,
  type FactorySubmissionRecord,
  type SubmissionFieldPatch,
  createSubmission,
  factorySubmissionId,
  getSubmission,
  listInfoRequests,
  listReviews,
  listSubmissions,
  updateSubmissionFields,
} from '../../persistence/factory-submissions.js';
import { readSessionCookie } from '../auth/cookies.js';
import { requireRole } from '../auth/middleware.js';
import { Shell as PageShell } from '../design/shell.js';
import { factoryCsrfToken, verifyFactoryCsrf } from './csrf.js';

// Only the owner may drive the factory intake (who-is-user default).
const FACTORY_ROLES = ['owner'] as const;

interface StepDef {
  readonly key: string;
  readonly patchKey: keyof SubmissionFieldPatch;
  readonly label: string;
  readonly prompt: string;
  readonly placeholder: string;
  readonly multiline: boolean;
  // The wizard's minimal presence guard to advance. NOT the comprehensiveness
  // gate — that runs on final submit. tech_spec is never required.
  readonly required: boolean;
}

const STEPS: readonly StepDef[] = [
  {
    key: 'title',
    patchKey: 'title',
    label: 'Title',
    prompt: 'A short name for this submission.',
    placeholder: 'Add SMS opt-out keyword handling',
    multiline: false,
    required: true,
  },
  {
    key: 'problem_statement',
    patchKey: 'problemStatement',
    label: 'Problem statement',
    prompt: 'What is wrong or missing today, and for whom?',
    placeholder: 'Customers who text STOP still receive messages because…',
    multiline: true,
    required: true,
  },
  {
    key: 'acceptance_criteria',
    patchKey: 'acceptanceCriteria',
    label: 'Acceptance criteria',
    prompt: 'How will we know this is done? The observable conditions to accept it.',
    placeholder: 'A customer who replies STOP is suppressed within one message cycle and…',
    multiline: true,
    required: true,
  },
  {
    key: 'affected_surface',
    patchKey: 'affectedSurface',
    label: 'Affected surface',
    prompt: 'Which surface does this touch — a screen, endpoint, job, or module?',
    placeholder: 'the outbound SMS shipper',
    multiline: false,
    required: true,
  },
  {
    key: 'concrete_example',
    patchKey: 'concreteExample',
    label: 'Concrete example',
    prompt: 'A specific scenario (for a bug: reproduction steps + actual vs expected).',
    placeholder: 'Customer +1555… texts STOP at 9:00; at 9:05 the reminder job still sends…',
    multiline: true,
    required: true,
  },
  {
    key: 'additive_scope',
    patchKey: 'additiveScope',
    label: 'Additive scope',
    prompt: 'What is ADDED (new module/fields/UI) without changing existing core behavior?',
    placeholder: 'A new suppression-list module + a check in the shipper; no core files changed.',
    multiline: true,
    required: true,
  },
  {
    key: 'tech_spec',
    patchKey: 'techSpec',
    label: 'Tech spec (optional)',
    prompt: 'Optional implementation notes. You can skip this step.',
    placeholder: 'Store suppressions in a namespaced table; consult it in the shipper pre-send.',
    multiline: true,
    required: false,
  },
];

function stepIndexOf(key: string): number {
  return STEPS.findIndex((s) => s.key === key);
}

function readString(v: FormDataEntryValue | null | undefined): string {
  return v == null ? '' : v.toString();
}

// Resolve the raw session token for CSRF derivation. Present by construction
// on these owner-gated routes; treated as an authorization failure if absent.
function rawSessionOr403(c: Parameters<typeof readSessionCookie>[0]): string | null {
  return readSessionCookie(c) ?? null;
}

export function factoryIntakeRoutes(): Hono {
  const app = new Hono();

  // GET /operator/factory — landing: list this tenant's submissions.
  app.get('/operator/factory', async (c) => {
    const auth = requireRole(c, FACTORY_ROLES);
    if (auth instanceof Response) return auth;
    const submissions = await listSubmissions(auth.tenantId, {});
    return c.html(<ListPage operatorName={auth.operator.displayName} submissions={submissions} />);
  });

  // GET /operator/factory/new — step 0: choose the kind.
  app.get('/operator/factory/new', async (c) => {
    const auth = requireRole(c, FACTORY_ROLES);
    if (auth instanceof Response) return auth;
    const raw = rawSessionOr403(c);
    if (!raw) return forbidden(c);
    return c.html(<KindPage csrf={factoryCsrfToken(raw)} />);
  });

  // POST /operator/factory — create the draft from the chosen kind, then PRG
  // to the first field step.
  app.post('/operator/factory', async (c) => {
    const auth = requireRole(c, FACTORY_ROLES);
    if (auth instanceof Response) return auth;
    const raw = rawSessionOr403(c);
    if (!raw) return forbidden(c);
    const form = await c.req.formData();
    if (!verifyFactoryCsrf(raw, readString(form.get('csrf')))) return forbidden(c);

    const kind = readString(form.get('kind'));
    if (!isKind(kind)) {
      return c.html(
        <KindPage csrf={factoryCsrfToken(raw)} error="Choose what you are submitting." />,
        422,
      );
    }
    const submission = await createSubmission(auth.tenantId, {
      kind,
      submittedBy: auth.operator.id,
    });
    return c.redirect(`/operator/factory/${submission.id}/step/${STEPS[0]?.key ?? 'title'}`, 303);
  });

  // GET /operator/factory/:id/step/:step — render one field form.
  app.get('/operator/factory/:id/step/:step', async (c) => {
    const auth = requireRole(c, FACTORY_ROLES);
    if (auth instanceof Response) return auth;
    const raw = rawSessionOr403(c);
    if (!raw) return forbidden(c);
    const id = factorySubmissionId(c.req.param('id'));
    const submission = await getSubmission(auth.tenantId, id);
    if (!submission) return c.html(<NotFoundPage />, 404);
    const idx = stepIndexOf(c.req.param('step'));
    const step = STEPS[idx];
    if (!step) return c.redirect(`/operator/factory/${id}/review`, 303);
    return c.html(
      <StepPage
        submissionId={id}
        step={step}
        stepNumber={idx + 1}
        totalSteps={STEPS.length}
        value={currentValue(submission, step)}
        csrf={factoryCsrfToken(raw)}
      />,
    );
  });

  // POST /operator/factory/:id/step/:step — persist the field, PRG to next.
  app.post('/operator/factory/:id/step/:step', async (c) => {
    const auth = requireRole(c, FACTORY_ROLES);
    if (auth instanceof Response) return auth;
    const raw = rawSessionOr403(c);
    if (!raw) return forbidden(c);
    const id = factorySubmissionId(c.req.param('id'));
    const submission = await getSubmission(auth.tenantId, id);
    if (!submission) return c.html(<NotFoundPage />, 404);
    const idx = stepIndexOf(c.req.param('step'));
    const step = STEPS[idx];
    if (!step) return c.redirect(`/operator/factory/${id}/review`, 303);

    const form = await c.req.formData();
    if (!verifyFactoryCsrf(raw, readString(form.get('csrf')))) return forbidden(c);
    const value = readString(form.get(step.key)).trim();

    if (step.required && value.length === 0) {
      return c.html(
        <StepPage
          submissionId={id}
          step={step}
          stepNumber={idx + 1}
          totalSteps={STEPS.length}
          value={value}
          csrf={factoryCsrfToken(raw)}
          error={`${step.label} is required to continue.`}
        />,
        422,
      );
    }

    // Only persist when there is something to store (an optional step left
    // blank advances without a write).
    if (value.length > 0) {
      const patch: SubmissionFieldPatch = { [step.patchKey]: value };
      await updateSubmissionFields(auth.tenantId, id, patch, auth.operator.id);
    }

    const next = STEPS[idx + 1];
    const target = next
      ? `/operator/factory/${id}/step/${next.key}`
      : `/operator/factory/${id}/review`;
    return c.redirect(target, 303);
  });

  // GET /operator/factory/:id/review — final review before submit.
  app.get('/operator/factory/:id/review', async (c) => {
    const auth = requireRole(c, FACTORY_ROLES);
    if (auth instanceof Response) return auth;
    const raw = rawSessionOr403(c);
    if (!raw) return forbidden(c);
    const id = factorySubmissionId(c.req.param('id'));
    const submission = await getSubmission(auth.tenantId, id);
    if (!submission) return c.html(<NotFoundPage />, 404);
    return c.html(<ReviewPage submission={submission} csrf={factoryCsrfToken(raw)} />);
  });

  // POST /operator/factory/:id/submit — run the codified gate, PRG to result.
  app.post('/operator/factory/:id/submit', async (c) => {
    const auth = requireRole(c, FACTORY_ROLES);
    if (auth instanceof Response) return auth;
    const raw = rawSessionOr403(c);
    if (!raw) return forbidden(c);
    const id = factorySubmissionId(c.req.param('id'));
    const submission = await getSubmission(auth.tenantId, id);
    if (!submission) return c.html(<NotFoundPage />, 404);
    const form = await c.req.formData();
    if (!verifyFactoryCsrf(raw, readString(form.get('csrf')))) return forbidden(c);

    try {
      await runComprehensivenessRound(auth.tenantId, id);
    } catch (err) {
      logger.error(
        { submissionId: id, err: err instanceof Error ? err.message : String(err) },
        'factory comprehensiveness round failed',
      );
      return c.html(
        <ReviewPage
          submission={submission}
          csrf={factoryCsrfToken(raw)}
          error="Something went wrong evaluating this submission. Please try again."
        />,
        500,
      );
    }
    return c.redirect(`/operator/factory/${id}`, 303);
  });

  // GET /operator/factory/:id — result view: status + latest round verdict.
  app.get('/operator/factory/:id', async (c) => {
    const auth = requireRole(c, FACTORY_ROLES);
    if (auth instanceof Response) return auth;
    const id = factorySubmissionId(c.req.param('id'));
    const submission = await getSubmission(auth.tenantId, id);
    if (!submission) return c.html(<NotFoundPage />, 404);
    const reviews = await listReviews(auth.tenantId, id);
    const infoRequests = await listInfoRequests(auth.tenantId, id);
    const latestReview = reviews.length > 0 ? reviews[reviews.length - 1] : undefined;
    const latestQuestions =
      infoRequests.length > 0 ? infoRequests[infoRequests.length - 1]?.questions : undefined;
    return c.html(
      <ResultPage
        submission={submission}
        latestReview={latestReview}
        questions={latestQuestions}
      />,
    );
  });

  return app;
}

function isKind(v: string): v is FactorySubmissionKind {
  return (FACTORY_SUBMISSION_KINDS as readonly string[]).includes(v);
}

function currentValue(submission: FactorySubmissionRecord, step: StepDef): string {
  const raw = submission[step.patchKey as keyof FactorySubmissionRecord];
  return typeof raw === 'string' ? raw : '';
}

function forbidden(c: Parameters<typeof requireRole>[0]): Response {
  return c.html(
    '<!doctype html><meta charset="utf-8"><title>Forbidden</title><p>Request rejected.</p>',
    403,
  );
}

// =====================================================================
// Render
// =====================================================================

const KIND_LABELS: Readonly<Record<FactorySubmissionKind, string>> = {
  spec: 'Spec — a new capability described from scratch',
  feature_request: 'Feature request — an addition to something that exists',
  bug: 'Bug — something behaving incorrectly',
};

const Shell: FC<{ readonly title: string; readonly children?: unknown }> = ({
  title,
  children,
}) => (
  <PageShell title={title} htmx={false} head={<meta name="robots" content="noindex,nofollow" />}>
    <main class="mx-auto max-w-2xl p-6">{children as never}</main>
  </PageShell>
);

const ErrorBanner: FC<{ readonly message?: string | undefined }> = ({ message }) =>
  message ? (
    <div class="mb-4 rounded border border-red-200 bg-red-50 px-4 py-2 text-sm text-red-800">
      {message}
    </div>
  ) : null;

const ListPage: FC<{
  readonly operatorName: string;
  readonly submissions: readonly FactorySubmissionRecord[];
}> = ({ operatorName, submissions }) => (
  <Shell title="Software factory — submissions">
    <header class="mb-6 flex items-center justify-between">
      <div>
        <h1 class="text-2xl font-semibold">Software factory</h1>
        <p class="mt-1 text-sm text-stone-600">Signed in as {operatorName}</p>
      </div>
      <a
        class="rounded bg-stone-900 px-4 py-2 text-sm font-medium text-white hover:bg-stone-800"
        href="/operator/factory/new"
      >
        New submission
      </a>
    </header>
    {submissions.length === 0 ? (
      <p class="text-sm text-stone-600">Nothing submitted yet.</p>
    ) : (
      <ul class="divide-y divide-stone-200 rounded border border-stone-200 bg-white">
        {submissions.map((s) => (
          <li key={s.id} class="flex items-center justify-between px-4 py-3">
            <a class="text-sm font-medium underline" href={`/operator/factory/${s.id}`}>
              {s.title ?? '(untitled)'}
            </a>
            <span class="text-xs uppercase tracking-wide text-stone-500">
              {s.kind} · {s.status}
            </span>
          </li>
        ))}
      </ul>
    )}
  </Shell>
);

const KindPage: FC<{ readonly csrf: string; readonly error?: string }> = ({ csrf, error }) => (
  <Shell title="New submission — software factory">
    <h1 class="text-2xl font-semibold">New submission</h1>
    <p class="mt-1 text-sm text-stone-600">Step 1 — what are you submitting?</p>
    <div class="mt-4">
      <ErrorBanner message={error} />
      <form method="post" action="/operator/factory" class="space-y-4">
        <input type="hidden" name="csrf" value={csrf} />
        <fieldset class="space-y-2">
          {FACTORY_SUBMISSION_KINDS.map((k) => (
            <label
              key={k}
              class="flex items-start gap-2 rounded border border-stone-300 bg-white px-3 py-2 text-sm"
            >
              <input type="radio" name="kind" value={k} class="mt-1" required />
              <span>{KIND_LABELS[k]}</span>
            </label>
          ))}
        </fieldset>
        <button
          type="submit"
          class="rounded bg-stone-900 px-4 py-2 text-sm font-medium text-white hover:bg-stone-800"
        >
          Continue
        </button>
      </form>
    </div>
  </Shell>
);

const StepPage: FC<{
  readonly submissionId: FactorySubmissionId;
  readonly step: StepDef;
  readonly stepNumber: number;
  readonly totalSteps: number;
  readonly value: string;
  readonly csrf: string;
  readonly error?: string;
}> = ({ submissionId, step, stepNumber, totalSteps, value, csrf, error }) => {
  const action = `/operator/factory/${submissionId}/step/${step.key}`;
  return (
    <Shell title={`${step.label} — software factory`}>
      <p class="text-xs uppercase tracking-wide text-stone-500">
        Step {stepNumber + 1} of {totalSteps + 1}
      </p>
      <h1 class="mt-1 text-2xl font-semibold">{step.label}</h1>
      <p class="mt-1 text-sm text-stone-600">{step.prompt}</p>
      <div class="mt-4">
        <ErrorBanner message={error} />
        <form method="post" action={action} class="space-y-4">
          <input type="hidden" name="csrf" value={csrf} />
          {step.multiline ? (
            <textarea
              name={step.key}
              rows={6}
              placeholder={step.placeholder}
              class="w-full rounded border border-stone-300 bg-white px-2 py-1 text-sm"
            >
              {value}
            </textarea>
          ) : (
            <input
              name={step.key}
              value={value}
              placeholder={step.placeholder}
              class="w-full rounded border border-stone-300 bg-white px-2 py-1 text-sm"
            />
          )}
          <div class="flex items-center gap-3">
            <button
              type="submit"
              class="rounded bg-stone-900 px-4 py-2 text-sm font-medium text-white hover:bg-stone-800"
            >
              {step.required ? 'Continue' : 'Continue (skip if blank)'}
            </button>
          </div>
        </form>
      </div>
    </Shell>
  );
};

const FIELD_ROWS: readonly {
  readonly label: string;
  readonly key: keyof FactorySubmissionRecord;
}[] = [
  { label: 'Title', key: 'title' },
  { label: 'Problem statement', key: 'problemStatement' },
  { label: 'Acceptance criteria', key: 'acceptanceCriteria' },
  { label: 'Affected surface', key: 'affectedSurface' },
  { label: 'Concrete example', key: 'concreteExample' },
  { label: 'Additive scope', key: 'additiveScope' },
  { label: 'Tech spec (optional)', key: 'techSpec' },
];

const ReviewPage: FC<{
  readonly submission: FactorySubmissionRecord;
  readonly csrf: string;
  readonly error?: string;
}> = ({ submission, csrf, error }) => (
  <Shell title="Review — software factory">
    <h1 class="text-2xl font-semibold">Review &amp; submit</h1>
    <p class="mt-1 text-sm text-stone-600">
      The factory checks completeness with codified rules when you submit.
    </p>
    <div class="mt-4">
      <ErrorBanner message={error} />
      <dl class="divide-y divide-stone-200 rounded border border-stone-200 bg-white">
        {FIELD_ROWS.map((row) => {
          const raw = submission[row.key];
          const text = typeof raw === 'string' && raw.length > 0 ? raw : '—';
          return (
            <div key={row.key} class="px-4 py-3">
              <dt class="text-xs uppercase tracking-wide text-stone-500">{row.label}</dt>
              <dd class="mt-1 whitespace-pre-wrap text-sm">{text}</dd>
            </div>
          );
        })}
      </dl>
      <form method="post" action={`/operator/factory/${submission.id}/submit`} class="mt-4">
        <input type="hidden" name="csrf" value={csrf} />
        <div class="flex items-center gap-3">
          <button
            type="submit"
            class="rounded bg-stone-900 px-4 py-2 text-sm font-medium text-white hover:bg-stone-800"
          >
            Submit for review
          </button>
          <a
            class="text-sm underline"
            href={`/operator/factory/${submission.id}/step/${STEPS[0]?.key ?? 'title'}`}
          >
            Revise
          </a>
        </div>
      </form>
    </div>
  </Shell>
);

const ResultPage: FC<{
  readonly submission: FactorySubmissionRecord;
  readonly latestReview: FactoryReviewRecord | undefined;
  readonly questions: readonly FactoryInfoQuestion[] | undefined;
}> = ({ submission, latestReview, questions }) => {
  const comprehensive = latestReview?.verdict === 'comprehensive';
  return (
    <Shell title="Submission result — software factory">
      <h1 class="text-2xl font-semibold">{submission.title ?? '(untitled)'}</h1>
      <p class="mt-1 text-xs uppercase tracking-wide text-stone-500">
        {submission.kind} · status {submission.status}
      </p>
      <div class="mt-4">
        {comprehensive ? (
          <div class="rounded border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900">
            <p class="font-medium">This submission is comprehensive.</p>
            <p class="mt-1">The codified gate found no gaps. It is ready to advance.</p>
          </div>
        ) : (
          <div class="rounded border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            <p class="font-medium">More information is needed.</p>
            <ul class="mt-2 list-disc space-y-1 pl-5">
              {(questions && questions.length > 0
                ? questions.map((q) => ({ id: q.ruleId, text: q.question }))
                : (latestReview?.gaps ?? []).map((g) => ({ id: g.ruleId, text: g.detail }))
              ).map((item) => (
                <li key={item.id}>{item.text}</li>
              ))}
            </ul>
            <p class="mt-3">
              <a
                class="underline"
                href={`/operator/factory/${submission.id}/step/${STEPS[0]?.key ?? 'title'}`}
              >
                Revise the submission
              </a>
            </p>
          </div>
        )}
      </div>
      <div class="mt-6 rounded border border-stone-200 bg-white px-4 py-3 text-sm">
        <p class="font-medium">Refine this with the factory analyst</p>
        <p class="mt-1 text-stone-600">
          Talk it through: the agent asks one clarifying question at a time until the PRD is
          well-defined, then proposes an architecture you agree to before the system builds.
        </p>
        <p class="mt-2">
          <a class="underline" href={`/operator/factory/${submission.id}/conversation`}>
            Open the refinement conversation
          </a>
        </p>
      </div>
      <p class="mt-6 text-sm">
        <a class="underline" href="/operator/factory">
          Back to all submissions
        </a>
      </p>
    </Shell>
  );
};

const NotFoundPage: FC = () => (
  <Shell title="Not found">
    <p class="text-sm">No submission is available at this address.</p>
  </Shell>
);
