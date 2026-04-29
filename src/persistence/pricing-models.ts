// Pricing model persistence. Bitemporal: a new approved proposal CLOSEs
// the current active version (sets valid_until) and INSERTs a new one.
// Active version is partial-unique on (tenant_id, currency) WHERE
// valid_until IS NULL (one currently-valid model per currency).
//
// Activation is driven by the action lifecycle: when an operator
// approves or edits a propose_pricing_model action, the web handler
// calls activatePricingModelFromAction. Closed versions are immutable
// history — the audit chain that reconstructs "what model was active
// when did this quote go out" runs through pricing_models.valid_from
// and valid_until, joined back to source_action_id for the proposal
// the version came from.

import type { PricingEntry } from '../domain/pricing.js';
import type { TenantId } from '../domain/types.js';
import type { Action, ActionId } from './actions.js';
import { getActionById } from './actions.js';
import { withTenant } from './tenant-context.js';

declare const pricingModelBrand: unique symbol;
export type PricingModelId = string & { readonly [pricingModelBrand]: 'PricingModelId' };
export const pricingModelId = (s: string): PricingModelId => s as PricingModelId;

export interface PricingModelVersion {
  readonly id: PricingModelId;
  readonly tenantId: TenantId;
  readonly currency: string;
  readonly entries: readonly PricingEntry[];
  readonly notes: string | null;
  readonly sourceActionId: ActionId | null;
  readonly validFrom: Date;
  readonly validUntil: Date | null;
  readonly createdAt: Date;
}

interface Row {
  readonly id: string;
  readonly tenant_id: string;
  readonly currency: string;
  readonly entries: readonly PricingEntry[];
  readonly notes: string | null;
  readonly source_action_id: string | null;
  readonly valid_from: Date;
  readonly valid_until: Date | null;
  readonly created_at: Date;
}

function rowToVersion(row: Row): PricingModelVersion {
  return {
    id: pricingModelId(row.id),
    tenantId: row.tenant_id as TenantId,
    currency: row.currency,
    entries: row.entries,
    notes: row.notes,
    sourceActionId: row.source_action_id ? (row.source_action_id as ActionId) : null,
    validFrom: row.valid_from,
    validUntil: row.valid_until,
    createdAt: row.created_at,
  };
}

export async function getCurrentPricingModel(
  tenantId: TenantId,
  currency = 'USD',
): Promise<PricingModelVersion | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `SELECT id, tenant_id, currency, entries, notes, source_action_id,
              valid_from, valid_until, created_at
         FROM pricing_models
        WHERE currency = $1
          AND valid_until IS NULL`,
      [currency],
    );
    const row = result.rows[0];
    return row ? rowToVersion(row) : null;
  });
}

export async function listPricingModelVersions(
  tenantId: TenantId,
  currency = 'USD',
): Promise<readonly PricingModelVersion[]> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `SELECT id, tenant_id, currency, entries, notes, source_action_id,
              valid_from, valid_until, created_at
         FROM pricing_models
        WHERE currency = $1
        ORDER BY valid_from DESC`,
      [currency],
    );
    return result.rows.map(rowToVersion);
  });
}

export type ActivationResult =
  | { readonly kind: 'activated'; readonly version: PricingModelVersion }
  | { readonly kind: 'noop'; readonly reason: string };

// Activate the model carried by an approved/edited propose_pricing_model
// action. Idempotent in the no-op direction: if the action isn't a
// pricing proposal, isn't approved/edited, or has already been
// activated, returns 'noop' without raising. We detect prior activation
// by looking up source_action_id — once a closed version points to this
// action AND the currently-valid version also points to this action,
// we've already done the work.
export async function activatePricingModelFromAction(
  tenantId: TenantId,
  actionId: ActionId,
): Promise<ActivationResult> {
  const action = await getActionById(tenantId, actionId);
  if (!action) return { kind: 'noop', reason: 'action not found' };
  if (action.actionType !== 'propose_pricing_model') {
    return { kind: 'noop', reason: 'action is not a pricing proposal' };
  }
  if (action.disposition !== 'approved' && action.disposition !== 'edited') {
    return { kind: 'noop', reason: `action disposition is ${action.disposition}` };
  }

  const proposal = extractProposal(action);
  if (!proposal) return { kind: 'noop', reason: 'action payload is not a pricing proposal' };

  // Idempotency: if the currently-active version was already activated
  // from THIS action, do not re-activate.
  const current = await getCurrentPricingModel(tenantId, proposal.currency);
  if (current?.sourceActionId === action.id) {
    return { kind: 'noop', reason: 'already active from this action' };
  }

  const version = await withTenant(tenantId, async (client) => {
    // Close any existing active version for this (tenant, currency).
    // The partial unique index on the active row would otherwise
    // collide with the INSERT below.
    await client.query(
      `UPDATE pricing_models
          SET valid_until = now()
        WHERE currency = $1
          AND valid_until IS NULL`,
      [proposal.currency],
    );
    const inserted = await client.query<Row>(
      `INSERT INTO pricing_models (tenant_id, currency, entries, notes, source_action_id)
       VALUES ($1, $2, $3::jsonb, $4, $5)
       RETURNING id, tenant_id, currency, entries, notes, source_action_id,
                 valid_from, valid_until, created_at`,
      [tenantId, proposal.currency, JSON.stringify(proposal.entries), proposal.notes, action.id],
    );
    const row = inserted.rows[0];
    if (!row) throw new Error('insert pricing_model returned no row');
    return rowToVersion(row);
  });

  return { kind: 'activated', version };
}

// Pulls the proposal shape out of an action payload (or payload_final
// if the operator edited it). Returns null if the payload isn't a
// recognizable proposal — could happen on a manually-injected action
// or a future schema rename. The caller treats null as a no-op rather
// than throwing because the activation hook is opportunistic, not
// authoritative.
interface ExtractedProposal {
  readonly currency: string;
  readonly entries: readonly PricingEntry[];
  readonly notes: string | null;
}

function extractProposal(action: Action): ExtractedProposal | null {
  const source = action.payloadFinal ?? action.payload;
  if (!source || typeof source !== 'object') return null;
  const obj = source as Record<string, unknown>;
  const currency = typeof obj.currency === 'string' ? obj.currency : null;
  if (!currency || !/^[A-Z]{3}$/.test(currency)) return null;
  const entries = Array.isArray(obj.entries) ? (obj.entries as readonly PricingEntry[]) : null;
  if (!entries) return null;
  const notes = typeof obj.notes === 'string' ? obj.notes : null;
  return { currency, entries, notes };
}
