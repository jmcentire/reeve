// Apprentice-routed receptionist (#97). Parallel implementation of
// `runReceptionist` that decomposes the Claude tool-use turn into
// two single-shot apprentice skill calls:
//
//   1. `route_inbound_message` — apprentice picks which response shape
//      the receptionist should produce: propose_email_reply,
//      propose_sms_reply, or flag_for_human_review.
//   2. The chosen drafting skill (`send_email_reply` /
//      `send_sms_reply`) — apprentice produces the action payload.
//      `flag_for_human_review` short-circuits step 2; the route
//      itself is the action.
//
// The receptionist code becomes a thin orchestrator over apprentice
// calls. Both calls go through the same per-tenant skill name
// scheme (`${tenantId}:${skillName}`) the existing feedback path
// uses; apprentice's prefix-tolerant registry lookup (apprentice
// commit 80ba814) resolves them against the registered configs in
// `apprentice.conf.d/apprentice.yaml`.
//
// Deployment: opt-in behind `REEVE_RECEPTIONIST_VIA_APPRENTICE=1`.
// When unset, `runReceptionist` keeps the Claude tool-use loop. The
// two paths share persistence helpers, so an action persisted via
// either path is indistinguishable downstream — the operator review
// queue, hypervisor, outbound shipper all behave identically.
//
// Per-call confidence + cost flow into the action's `rationale` so
// the operator dashboard can compare the apprentice path to the
// Claude path side-by-side.
//
// Failure mode: when apprentice is unreachable or returns an
// invalid shape, the function falls back to `flag_for_human_review`
// with a reason describing the failure, so the operator at least
// gets the inbound surfaced rather than dropped. The Claude path
// is NOT tried as a fallback; mixing the two complicates the
// labeled-corpus story (you want every action a tenant generates
// to be attributable to a single source so apprentice's training
// data stays clean).

import { type ApprenticeClient, ApprenticeError, skillNameFor } from '../apprentice/index.js';
import { classifyAction } from '../hypervisor/classifier.js';
import type { Decision } from '../hypervisor/decision.js';
import { decide } from '../hypervisor/decision.js';
import { getCurrentPhase } from '../hypervisor/phase.js';
import type { ReviewClass } from '../hypervisor/review-classes.js';
import { logger } from '../observability/logger.js';
import { withPactKey } from '../observability/sentinel.js';
import { type Action, createAction } from '../persistence/actions.js';
import { getSignet } from '../signet/stub.js';
// GAP-F-010 cycle break: receptionist.ts dynamically imports this module
// (runReceptionist routes here behind the REEVE_RECEPTIONIST_VIA_APPRENTICE
// flag). Importing buildReceptionistSystemPrompt back synchronously closed a
// runtime cycle (receptionist ⇄ receptionist-via-apprentice). The TYPES are
// kept as static type-only imports (compile-erased, no cycle); the one
// VALUE we need (buildReceptionistSystemPrompt) is loaded lazily at its call
// site below, after module init. Both directions are then init-order-safe.
import type { ReceptionistInput, ReceptionistRunResult } from './receptionist.js';

const ALLOWED_TOOL_NAMES = new Set([
  'propose_email_reply',
  'propose_sms_reply',
  'flag_for_human_review',
]);

export interface ReceptionistViaApprenticeArgs {
  readonly apprentice: ApprenticeClient;
  readonly input: ReceptionistInput;
}

export async function runReceptionistViaApprentice(
  args: ReceptionistViaApprenticeArgs,
): Promise<ReceptionistRunResult> {
  return withPactKey('src_agents_receptionist', () => runReceptionistViaApprenticeInner(args));
}

async function runReceptionistViaApprenticeInner(
  args: ReceptionistViaApprenticeArgs,
): Promise<ReceptionistRunResult> {
  const { apprentice, input } = args;

  // Build the rich receptionist system prompt once per inbound and
  // pass it to both apprentice calls. This is what closes the prompt-
  // parity gap with the Claude tool-use path — without it, apprentice's
  // bare YAML templates produce lower-quality drafts. Constructing
  // once means the second call (drafting) reuses the string in memory.
  const { buildReceptionistSystemPrompt } = await import('./receptionist.js');
  const systemPrompt = await buildReceptionistSystemPrompt({
    tenantId: input.tenantId,
    operatorBusinessName: input.operatorBusinessName,
  });

  // Step 1 — route. Apprentice classifies the inbound into one of
  // three response shapes. When the call fails (timeout, transport
  // down, malformed response), persist as flag_for_human_review
  // with the failure reason so nothing is dropped.
  let toolName: string;
  let routeRationale: Readonly<Record<string, unknown>>;
  try {
    const routeResult = await apprentice.run({
      task_name: skillNameFor(input.tenantId, 'route_inbound_message'),
      input: {
        tenant_id: input.tenantId,
        customer_id: input.customerId,
        system_prompt: systemPrompt,
        inbound_from: input.inboundFrom,
        inbound_subject: input.inboundSubject,
        inbound_body: input.inboundBody,
        channel: input.channel ?? 'email',
      },
    });
    toolName = readString(routeResult.output.tool_name) ?? '';
    routeRationale = {
      route_request_id: routeResult.request_id,
      route_source: routeResult.source,
      route_status: routeResult.status,
      route_duration_ms: routeResult.duration_ms,
      route_cost_usd: routeResult.metadata.cost_usd,
      route_reasoning: readString(routeResult.output.reasoning) ?? null,
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    logger.warn(
      { tenantId: input.tenantId, err: reason },
      'apprentice route_inbound_message failed; flagging for human review',
    );
    return persistFlagged(input, `apprentice route call failed: ${reason}`, {
      route_request_id: null,
      route_error: reason,
    });
  }

  if (!ALLOWED_TOOL_NAMES.has(toolName)) {
    return persistFlagged(
      input,
      `apprentice returned unknown tool_name: ${toolName || '(empty)'}`,
      { ...routeRationale, route_error: 'unknown_tool_name' },
    );
  }

  if (toolName === 'flag_for_human_review') {
    return persistFlagged(input, 'apprentice routed to flag_for_human_review', routeRationale);
  }

  // Step 2 — draft. Apprentice produces the action payload for the
  // chosen tool. Same fallback shape: failures land as flag.
  const draftSkill = toolName === 'propose_email_reply' ? 'send_email_reply' : 'send_sms_reply';
  let draftOutput: Readonly<Record<string, unknown>>;
  let draftRationale: Readonly<Record<string, unknown>>;
  try {
    const draftResult = await apprentice.run({
      task_name: skillNameFor(input.tenantId, draftSkill),
      input: {
        tenant_id: input.tenantId,
        customer_id: input.customerId,
        system_prompt: systemPrompt,
        inbound_from: input.inboundFrom,
        inbound_subject: input.inboundSubject,
        inbound_body: input.inboundBody,
      },
    });
    draftOutput = draftResult.output;
    draftRationale = {
      draft_request_id: draftResult.request_id,
      draft_source: draftResult.source,
      draft_status: draftResult.status,
      draft_duration_ms: draftResult.duration_ms,
      draft_cost_usd: draftResult.metadata.cost_usd,
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    logger.warn(
      { tenantId: input.tenantId, draftSkill, err: reason },
      'apprentice drafting skill failed; flagging for human review',
    );
    return persistFlagged(input, `apprentice draft call failed: ${reason}`, {
      ...routeRationale,
      draft_error: reason,
    });
  }

  // Step 3 — persist. Each action type has the same hypervisor
  // pipeline as the Claude path: classifyAction → getCurrentPhase
  // → decide → createAction. The rationale captures the apprentice
  // request_ids so the dashboard can link back to the apprentice
  // calls that produced this action.
  if (toolName === 'propose_email_reply') {
    return persistEmailFromApprentice(input, draftOutput, {
      ...routeRationale,
      ...draftRationale,
    });
  }
  return persistSmsFromApprentice(input, draftOutput, {
    ...routeRationale,
    ...draftRationale,
  });
}

async function persistEmailFromApprentice(
  input: ReceptionistInput,
  draft: Readonly<Record<string, unknown>>,
  apprenticeRationale: Readonly<Record<string, unknown>>,
): Promise<ReceptionistRunResult> {
  // SEQ7: recipient is derived SERVER-SIDE from the verified inbound sender,
  // never from the apprentice draft. A reply goes to the person who wrote in;
  // honoring a draft-chosen `to` would let a crafted (untrusted) inbound
  // message redirect the reply to an attacker-controlled address. The
  // draft-proposed recipient is recorded for audit but never shipped.
  const to = input.inboundFromAddress;
  const modelProposedTo = readString(draft.to);
  const subject = readString(draft.subject);
  const body = readString(draft.body);
  const reasoning = readString(draft.reasoning) ?? '';

  if (!body || body.length === 0) {
    return persistFlagged(input, 'apprentice produced an email reply with an empty body', {
      ...apprenticeRationale,
      draft_error: 'empty_body',
    });
  }

  const payload = { to, subject: subject ?? '', body };
  const reviewClass: ReviewClass = classifyAction({
    actionType: 'send_email_reply',
    payload,
  });
  const phase = await getCurrentPhase(input.tenantId, 'send_email_reply');
  const signetPreflight = await getSignet().preflight({
    tenantId: input.tenantId,
    actionType: 'send_email_reply',
  });
  const decision = decide({
    actionType: 'send_email_reply',
    reviewClass,
    // Confidence is the apprentice draft's source-determined value:
    // 'local' = high confidence from the trained student model,
    // 'remote' = frontier-model fallback, 'dual' = cross-checked.
    // 0.7 is the receptionist's existing v0 baseline; apprentice
    // overrides only when its own metadata says so. Phase
    // progression of the route + draft skills is what actually
    // varies — confidence stays anchored.
    confidence: 0.7,
    phase,
    signetPreflight,
  });

  const action = await createAction(input.tenantId, {
    proposedBy: 'receptionist',
    actionType: 'send_email_reply',
    reviewClass,
    confidence: 0.7,
    payload,
    rationale: {
      hypervisor_decision: decision.kind,
      hypervisor_reason: decision.reason,
      agent_reasoning: reasoning,
      // SEQ7 audit: draft-proposed recipient vs. the server-derived address.
      model_proposed_recipient: modelProposedTo,
      source: 'apprentice',
      ...apprenticeRationale,
    },
    proposalAuthority: signetPreflight,
    disposition: decision.kind === 'reject' ? 'rejected' : 'pending',
    customerId: input.customerId,
    conversationId: input.conversationId,
    correlationId: input.correlationId,
  });

  return { action, decision };
}

async function persistSmsFromApprentice(
  input: ReceptionistInput,
  draft: Readonly<Record<string, unknown>>,
  apprenticeRationale: Readonly<Record<string, unknown>>,
): Promise<ReceptionistRunResult> {
  // SEQ7: recipient is the verified inbound sender (E.164), never the
  // draft-proposed `to`.
  const to = input.inboundFromAddress;
  const modelProposedTo = readString(draft.to);
  const body = readString(draft.body);
  const reasoning = readString(draft.reasoning) ?? '';

  if (!body || body.length === 0) {
    return persistFlagged(input, 'apprentice produced an SMS reply with an empty body', {
      ...apprenticeRationale,
      draft_error: 'empty_body',
    });
  }

  const payload = { to, body };
  const reviewClass: ReviewClass = classifyAction({
    actionType: 'send_sms_reply',
    payload,
  });
  const phase = await getCurrentPhase(input.tenantId, 'send_sms_reply');
  const signetPreflight = await getSignet().preflight({
    tenantId: input.tenantId,
    actionType: 'send_sms_reply',
  });
  const decision = decide({
    actionType: 'send_sms_reply',
    reviewClass,
    confidence: 0.7,
    phase,
    signetPreflight,
  });

  const action = await createAction(input.tenantId, {
    proposedBy: 'receptionist',
    actionType: 'send_sms_reply',
    reviewClass,
    confidence: 0.7,
    payload,
    rationale: {
      hypervisor_decision: decision.kind,
      hypervisor_reason: decision.reason,
      agent_reasoning: reasoning,
      // SEQ7 audit: draft-proposed recipient vs. the server-derived address.
      model_proposed_recipient: modelProposedTo,
      source: 'apprentice',
      ...apprenticeRationale,
    },
    proposalAuthority: signetPreflight,
    disposition: decision.kind === 'reject' ? 'rejected' : 'pending',
    customerId: input.customerId,
    conversationId: input.conversationId,
    correlationId: input.correlationId,
  });

  return { action, decision };
}

async function persistFlagged(
  input: ReceptionistInput,
  reason: string,
  apprenticeRationale: Readonly<Record<string, unknown>>,
): Promise<ReceptionistRunResult> {
  const reviewClass: ReviewClass = 'sensitive';
  const phase = await getCurrentPhase(input.tenantId, 'flag_for_human_review');
  const signetPreflight = await getSignet().preflight({
    tenantId: input.tenantId,
    actionType: 'flag_for_human_review',
  });
  const decision: Decision = decide({
    actionType: 'flag_for_human_review',
    reviewClass,
    confidence: 0,
    phase,
    signetPreflight,
  });
  const action: Action = await createAction(input.tenantId, {
    proposedBy: 'receptionist',
    actionType: 'flag_for_human_review',
    reviewClass,
    confidence: 0,
    payload: { reason },
    rationale: {
      hypervisor_decision: decision.kind,
      hypervisor_reason: decision.reason,
      flag_reason: reason,
      source: 'apprentice',
      ...apprenticeRationale,
    },
    proposalAuthority: signetPreflight,
    disposition: 'pending',
    customerId: input.customerId,
    conversationId: input.conversationId,
    correlationId: input.correlationId,
  });
  return { action, decision };
}

function readString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

// Re-export so consumers don't have to import ApprenticeError
// separately when they want to special-case transport failures.
export { ApprenticeError };
