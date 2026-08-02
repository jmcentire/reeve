// Shared building blocks for the pluggable seed generators (plan 04, Phase 3).
//
// Every generator produces its corpus through reeve's PRODUCTION functions
// (the simulation runner's approach), NEVER via ad-hoc INSERTs — so the same
// dedup, RLS, event-log, and idempotency paths the app uses at runtime are the
// paths the corpus travels. Two invariants these helpers enforce for every
// generator:
//
//   * MASKED, DEDUP-THREADED contacts. Persona name/email/phone are built from
//     a deterministic source value and passed through ctx.mask (PII-field
//     masking, format-preserving), then threaded through
//     findOrCreateCustomerByPhone/Email. Because the masked value is a pure
//     function of (masterSeed, tenant label, field, source), re-seeding the
//     same tenant threads to the SAME customer instead of forking it.
//   * TIME-UNPINNED rows. No helper ever hardcodes `receivedAt: new Date()` /
//     `occurredAt: new Date()`. Timestamps are computed from the INJECTED
//     ctx.now via daysAgoDate, and server-`now()`-stamped rows (customers,
//     actions) are backdated through backdate.ts's TargetResolver path. This
//     is what makes the corpus land in the analyst window-projections.
//
// Nothing here imports persistence/pool.ts — DB access is either a production
// function (which owns its own pool via withTenant) or the TargetResolver seam
// (backdate.ts). The depcruise rule seed-generators-no-direct-pool guards it.

import type { ReviewClass } from '../../domain/review-class.js';
import type { CustomerId } from '../../domain/types.js';
import { ingestInboundSms } from '../../jobs/inbound-sms.js';
import type { ActionDisposition, ActionId, AgentRole } from '../../persistence/actions.js';
import { createAction } from '../../persistence/actions.js';
import {
  createConversation,
  findConversationByExternalThread,
} from '../../persistence/conversations.js';
import { findOrCreateCustomerByEmail } from '../../persistence/customer-emails.js';
import { findOrCreateCustomerByPhone } from '../../persistence/customer-phones.js';
import { upsertExternalPayment } from '../../persistence/external-payments.js';
import { insertInboundEmail } from '../../persistence/messages.js';
import { getSignet } from '../../signet/stub.js';
import { backdateCreatedAt } from '../backdate.js';
import { daysAgoDate } from '../time.js';
import type { SeedContext } from '../types.js';

// The tenant's own reeve inbound number — a fixed non-PII placeholder (it is
// the business's number, not a customer's, so it is not masked).
const TENANT_INBOUND_NUMBER = '+15555550000';

// A masked persona: the only identity a generator ever hands to the dedup
// paths. All three fields are PII-masked; email is a valid lowercased
// example.* address and phone is a valid +1 E.164, so both thread
// findOrCreateCustomerBy* rather than being rejected by their normalisers.
export interface SeedPersona {
  readonly displayName: string;
  readonly email: string;
  readonly phoneE164: string;
}

// Build persona `index` for `salt` (the generator id), MASKED. The source
// values are deterministic in (salt, index) only — independent of ctx.now — so
// the masked identity is stable across re-seeds and the persona dedups to the
// same customer. Kept as a pure, exported helper so a test can reconstruct the
// exact masked contact and assert dedup-threading (same customer id on
// re-seed).
export function buildPersona(ctx: SeedContext, salt: string, index: number): SeedPersona {
  const source = {
    displayName: `Seed Contact ${salt} ${index}`,
    email: `seed.${salt}.${index}@intake.source.example.org`,
    phoneE164: `+1206555${String(1000 + index).slice(-4)}`,
  };
  return ctx.mask(source);
}

// Mask a free-text body via the same PII masker (body is a PII-named field, so
// customer-authored content never lands verbatim in the corpus). Returns a
// length-similar deterministic lorem string.
export function maskBody(ctx: SeedContext, text: string): string {
  return (ctx.mask({ body: text }) as { readonly body: string }).body;
}

// Deterministic external id for an idempotent insert. Includes the tenant id so
// re-seeding the SAME tenant collides on (tenant, vendor, external_id) and
// dedups the row rather than duplicating it.
function externalId(ctx: SeedContext, kind: string, key: string): string {
  return `seed:${kind}:${ctx.target.tenantId}:${key}`;
}

export interface ThreadCustomerResult {
  readonly customerId: CustomerId;
  readonly created: boolean;
}

// Thread a persona through the PHONE dedup path (SMS/voice spine), backdating
// the customer's server-now() created_at to `daysAgo` so it lands in the
// analyst window-projections.
export async function seedPhoneCustomer(
  ctx: SeedContext,
  persona: SeedPersona,
  daysAgo: number,
): Promise<ThreadCustomerResult> {
  const result = await findOrCreateCustomerByPhone(
    ctx.target.tenantId,
    persona.phoneE164,
    persona.displayName,
  );
  await backdateCreatedAt(ctx.target, 'customers', [result.customerId], daysAgo);
  return { customerId: result.customerId, created: result.created };
}

// Ingest a BACKDATED inbound SMS through the production ingest path
// (find-or-create customer + conversation + idempotent message insert). The
// message is born backdated via receivedAt (never new Date()); TCPA keyword
// handling and dedup are exercised, not bypassed.
export async function seedInboundSms(
  ctx: SeedContext,
  persona: SeedPersona,
  args: { readonly body: string; readonly daysAgo: number; readonly seq: number },
): Promise<void> {
  await ingestInboundSms({
    tenantId: ctx.target.tenantId,
    vendor: 'telnyx',
    message: {
      fromNumber: persona.phoneE164,
      toNumber: TENANT_INBOUND_NUMBER,
      body: maskBody(ctx, args.body),
      // BACKDATED relative to the injected now — the house temporal idiom.
      receivedAt: daysAgoDate(args.daysAgo, ctx.now),
      externalId: externalId(ctx, 'sms', `${persona.phoneE164}:${args.daysAgo}:${args.seq}`),
      raw: {},
    },
  });
}

// Insert a BACKDATED inbound email through the production path: find-or-create
// the customer + conversation, then insertInboundEmail with a backdated
// receivedAt. Returns the customer id so the caller can attach actions/payments.
export async function seedInboundEmail(
  ctx: SeedContext,
  persona: SeedPersona,
  args: {
    readonly subject: string;
    readonly body: string;
    readonly daysAgo: number;
    readonly seq: number;
  },
): Promise<CustomerId> {
  const customer = await findOrCreateCustomerByEmail(
    ctx.target.tenantId,
    persona.email,
    persona.displayName,
  );
  await backdateCreatedAt(ctx.target, 'customers', [customer.customerId], args.daysAgo);
  let conversation = await findConversationByExternalThread(
    ctx.target.tenantId,
    'gmail',
    persona.email,
  );
  if (!conversation) {
    conversation = await createConversation(ctx.target.tenantId, {
      customerId: customer.customerId,
      externalThreadVendor: 'gmail',
      externalThreadId: persona.email,
    });
  }
  await insertInboundEmail(ctx.target.tenantId, {
    conversationId: conversation.id,
    customerId: customer.customerId,
    externalId: externalId(ctx, 'email', `${persona.email}:${args.daysAgo}:${args.seq}`),
    externalVendor: 'gmail',
    subject: args.subject,
    bodyText: maskBody(ctx, args.body),
    bodyHtml: null,
    inReplyToExternalId: null,
    // BACKDATED relative to the injected now.
    receivedAt: daysAgoDate(args.daysAgo, ctx.now),
  });
  return customer.customerId;
}

export interface SeedActionArgs {
  readonly customerId: CustomerId;
  readonly actionType: string;
  readonly disposition: ActionDisposition;
  readonly reviewClass?: ReviewClass;
  readonly proposedBy?: AgentRole;
  readonly confidence?: number;
  readonly daysAgo: number;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly rationale?: Readonly<Record<string, unknown>>;
}

// Create an action through the production createAction path (emits the
// action_proposed event, mirrors pending actions to witness), then BACKDATE its
// server-now() created_at to `daysAgo` so action-throughput windows see it. The
// disposition is CODE-SET here — never derived from any message body — which is
// what makes the adversarial assertion (an injection body cannot flip a
// disposition) hold: the body is inert data, the disposition is control the
// generator owns.
export async function seedAction(ctx: SeedContext, args: SeedActionArgs): Promise<ActionId> {
  const proposalAuthority = await getSignet().preflight({
    tenantId: ctx.target.tenantId,
    actionType: args.actionType,
  });
  const action = await createAction(ctx.target.tenantId, {
    proposedBy: args.proposedBy ?? 'receptionist',
    actionType: args.actionType,
    reviewClass: args.reviewClass ?? 'standard',
    confidence: args.confidence ?? 0.85,
    payload: args.payload,
    proposalAuthority,
    disposition: args.disposition,
    customerId: args.customerId,
    ...(args.rationale ? { rationale: args.rationale } : {}),
  });
  await backdateCreatedAt(ctx.target, 'actions', [action.id], args.daysAgo);
  return action.id;
}

// Create an APPROVED, shippable send_sms_reply for `persona`/`customerId`.
// Approved + unshipped means the corpus's shipOutboundActions cycle will ship
// it (the ship-path exercise). The recipient is the persona's masked phone; the
// body is masked. Backdated to `daysAgo`.
export async function seedApprovedSmsReply(
  ctx: SeedContext,
  persona: SeedPersona,
  customerId: CustomerId,
  args: { readonly body: string; readonly daysAgo: number },
): Promise<ActionId> {
  return seedAction(ctx, {
    customerId,
    actionType: 'send_sms_reply',
    disposition: 'approved',
    reviewClass: 'standard',
    daysAgo: args.daysAgo,
    payload: { to: persona.phoneE164, body: maskBody(ctx, args.body) },
  });
}

// Upsert a BACKDATED external payment via the production bitemporal upsert
// (occurred_at is the caller-supplied timestamp, so no post-insert backdate is
// needed). Deterministic external id → idempotent across re-seeds.
export async function seedPayment(
  ctx: SeedContext,
  args: {
    readonly customerId: CustomerId;
    readonly amountCents: number;
    readonly daysAgo: number;
    readonly seq: number;
    readonly status?: 'succeeded' | 'refunded' | 'partially_refunded';
    readonly refundedAmountCents?: number;
  },
): Promise<void> {
  await upsertExternalPayment(ctx.target.tenantId, {
    externalVendor: 'stripe',
    externalId: externalId(ctx, 'pay', `${args.customerId}:${args.daysAgo}:${args.seq}`),
    customerId: args.customerId,
    externalCustomerId: null,
    amountCents: args.amountCents,
    currency: 'usd',
    status: args.status ?? 'succeeded',
    description: null,
    // BACKDATED via the payment's own occurred_at column.
    occurredAt: daysAgoDate(args.daysAgo, ctx.now),
    refundedAmountCents: args.refundedAmountCents ?? 0,
    raw: {},
  });
}

// A tiny deterministic realism helper: pick a service label from the tenant's
// archetype (falls back to a generic label) for action/message copy.
export function archetypeService(ctx: SeedContext, index: number): string {
  const services = ctx.archetype.typicalServices;
  if (services.length === 0) return 'service visit';
  return services[index % services.length] ?? 'service visit';
}
