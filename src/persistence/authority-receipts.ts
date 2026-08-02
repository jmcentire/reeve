// Append-only authority receipts for the proposal and ship boundaries.
//
// These receipts record permission evaluation only. They bind the verdict to
// the exact action payload and required capability metadata; they never claim
// that a vendor dispatch occurred. Execution/vendor receipts remain separate.

import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { AUTHORITY_RECEIPT_EVENT } from '../domain/security-events.js';
import type { TenantId } from '../domain/types.js';
import { canonicalJson } from './event-chain.js';
import { type DomainEvent, appendEvent, emitEventIn } from './events.js';

export type AuthorityBoundary = 'proposal' | 'ship';
export type AuthorityDecision = 'ALLOWED' | 'DENIED' | 'PARTIAL';

export interface AuthorityReceiptArgs {
  readonly tenantId: TenantId;
  readonly actionId: string;
  readonly actionType: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly boundary: AuthorityBoundary;
  readonly decision: AuthorityDecision;
  readonly source: string;
  readonly reason?: string | null;
  readonly correlationId?: string | null;
  readonly capabilityClassification?: string;
  readonly requiredCapabilities: readonly string[];
  readonly deferredActionType?: string;
  readonly deferredRequiredCapabilities?: readonly string[];
  readonly handlerRegistered?: boolean;
}

function stableUnique(values: readonly string[]): readonly string[] {
  return [...new Set(values)].sort();
}

export function authorityPayloadHash(
  actionType: string,
  payload: Readonly<Record<string, unknown>>,
): string {
  const subject = canonicalJson({ action_type: actionType, payload });
  return `sha256:${createHash('sha256').update(subject).digest('hex')}`;
}

export function buildAuthorityReceiptPayload(args: AuthorityReceiptArgs): Record<string, unknown> {
  return {
    action_id: args.actionId,
    action_type: args.actionType,
    boundary: args.boundary,
    decision: args.decision,
    source: args.source,
    reason: args.reason ?? null,
    payload_hash: authorityPayloadHash(args.actionType, args.payload),
    capability_classification: args.capabilityClassification ?? 'unreported',
    required_capabilities: stableUnique(args.requiredCapabilities),
    deferred_action_type: args.deferredActionType ?? null,
    deferred_required_capabilities: stableUnique(args.deferredRequiredCapabilities ?? []),
    ...(args.handlerRegistered !== undefined ? { handler_registered: args.handlerRegistered } : {}),
  };
}

function actorFor(boundary: AuthorityBoundary): string {
  return `hypervisor:${boundary}_authority`;
}

export async function appendAuthorityReceipt(args: AuthorityReceiptArgs): Promise<DomainEvent> {
  return appendEvent(args.tenantId, {
    eventType: AUTHORITY_RECEIPT_EVENT,
    actor: actorFor(args.boundary),
    correlationId: args.correlationId ?? null,
    payload: buildAuthorityReceiptPayload(args),
  });
}

export async function emitAuthorityReceiptIn(
  client: PoolClient,
  args: AuthorityReceiptArgs,
): Promise<DomainEvent> {
  return emitEventIn(client, args.tenantId, {
    eventType: AUTHORITY_RECEIPT_EVENT,
    actor: actorFor(args.boundary),
    correlationId: args.correlationId ?? null,
    payload: buildAuthorityReceiptPayload(args),
  });
}
