// Tenant provisioning. Mints the Telnyx-side resources a new tenant
// needs to receive SMS and voice on a reeve number, and writes the
// resulting phone number into the signet vault so the rest of the
// app (sendSms, the webhooks, etc.) can find it.
//
// Concretely, per-tenant Telnyx setup is:
//
//   1. A Messaging Profile with the inbound SMS webhook URL pointing
//      at /webhooks/telnyx/<tenantId>/sms.
//   2. A Call Control Application with the inbound Voice webhook URL
//      pointing at /webhooks/telnyx/<tenantId>/voice.
//   3. An available US phone number searched + ordered.
//   4. The number assigned to the tenant's Messaging Profile (for SMS)
//      and Call Control Application (for voice).
//   5. The number written to (tenant, 'telnyx', 'sender_number') in
//      the signet vault.
//
// Idempotent: if the tenant already has a sender_number in the vault,
// the script reports "already provisioned" and exits without ordering
// a second number. Telnyx-side resources (profiles, applications) are
// looked up by name and reused if present.
//
// We do NOT add the Telnyx SDK as a dependency. The REST surface we
// hit is small and stable; a fetch-injectable client mirrors the same
// pattern as the TelnyxAdapter and lets tests substitute fakes.

import type { TenantId } from '../domain/types.js';
import { logger } from '../observability/logger.js';
import {
  type OperationExecutionContext,
  OperationOwnershipLost,
  RecoverableDispatchError,
  type RecoveryProbeOutcome,
  recordOperation,
  registerOperation,
} from '../observability/operations/index.js';
import type { SignetClient } from '../signet/interface.js';

const VENDOR = 'telnyx';
const SENDER_NUMBER_KEY = 'sender_number';
const DEFAULT_API_BASE = 'https://api.telnyx.com';

// GAP-F-006/F-007d: op kind under which the irreversible number-order +
// vault-write is recorded. opId = provision:<tenantId>, so a concurrent
// run or a re-run after a mid-window crash (ordered the number, crashed
// before the vault write) LOSES the manifest claim instead of ordering a
// SECOND, billed number.
//
// GAP-F-014: recovery is vendor-backed `reconcile`. The probe asks the
// authoritative sources whether the number already landed: the vault
// sender_number key (the local "this tenant is wired" signal), Telnyx
// assignment state, or the persisted ordered phone cursor. Either present
// → a safe continuation that never orders again. Absent before any order
// cursor → 'not_started'. A post-order state that cannot be proven is
// 'unknown' and quarantines rather than buying another number.
export const PROVISION_NUMBER_OP_KIND = 'reeve.tenant.provision.number';

function provisionOpId(tenantId: TenantId): string {
  return `provision:${tenantId}`;
}

function readProvisionPayload(
  payload: Readonly<Record<string, unknown>>,
): { tenantId: TenantId; messagingProfileId: string } | null {
  const tenantId = payload.tenantId;
  const messagingProfileId = payload.messagingProfileId;
  if (typeof tenantId !== 'string') return null;
  if (typeof messagingProfileId !== 'string') return null;
  return { tenantId: tenantId as TenantId, messagingProfileId };
}

type ProvisionOrderCursor = {
  readonly candidatePhoneNumber?: string;
  readonly orderedPhoneNumber?: string;
  readonly orderedPhoneNumberId?: string;
  readonly orderPhase?: 'order_requested' | 'ordered';
};

function readProvisionOrderCursor(
  payload: Readonly<Record<string, unknown>>,
): ProvisionOrderCursor {
  const cursor: {
    candidatePhoneNumber?: string;
    orderedPhoneNumber?: string;
    orderedPhoneNumberId?: string;
    orderPhase?: 'order_requested' | 'ordered';
  } = {};
  if (typeof payload.candidatePhoneNumber === 'string') {
    cursor.candidatePhoneNumber = payload.candidatePhoneNumber;
  }
  if (typeof payload.orderedPhoneNumber === 'string') {
    cursor.orderedPhoneNumber = payload.orderedPhoneNumber;
  }
  if (typeof payload.orderedPhoneNumberId === 'string') {
    cursor.orderedPhoneNumberId = payload.orderedPhoneNumberId;
  }
  if (payload.orderPhase === 'order_requested' || payload.orderPhase === 'ordered') {
    cursor.orderPhase = payload.orderPhase;
  }
  return cursor;
}

// GAP-F-014: deps the reconciler can't build from a payload. Injected by
// the scheduler/provision caller at startup via
// registerProvisionNumberReconciler. When unset (tests not wiring it),
// the probe still works off the vault alone (no Telnyx client → vault-only
// check), and execute() refuses to re-order (safe: a 'not_started' with no
// client cannot order; it marks failed rather than guessing).
let provisionReconcileClient: TelnyxProvisioningClient | undefined;
let provisionReconcileSignet: SignetClient | undefined;
let provisionReconcileBaseUrl: string | undefined;

export function registerProvisionNumberReconciler(deps: {
  client: TelnyxProvisioningClient;
  signet: SignetClient;
  baseUrl: string;
}): void {
  provisionReconcileClient = deps.client;
  provisionReconcileSignet = deps.signet;
  provisionReconcileBaseUrl = deps.baseUrl;
}

// The check_then_retry probe. Vault first (cheap, authoritative for "wired"),
// then Telnyx (catches ordered-but-not-vaulted crash window). 'done' when
// either says provisioned; 'not_started' when neither does; 'unknown' on a
// malformed payload or when we can't probe at all.
export async function probeProvisionRecovery(
  payload: Readonly<Record<string, unknown>>,
): Promise<RecoveryProbeOutcome> {
  const parsed = readProvisionPayload(payload);
  if (!parsed) return 'unknown';
  const cursor = readProvisionOrderCursor(payload);
  const signet = provisionReconcileSignet;
  if (signet) {
    const existing = await signet.get(parsed.tenantId, VENDOR, SENDER_NUMBER_KEY);
    if (existing) return 'done';
  }
  const client = provisionReconcileClient;
  if (client) {
    const assigned = await client.findAssignedNumber({
      messagingProfileId: parsed.messagingProfileId,
    });
    if (assigned) {
      // Ordered + assigned but the crash was before the vault write.
      // Re-running provisionTenantNumber reuses it via check-then-order;
      // report not_started so the reconciler completes the vault write.
      return 'not_started';
    }
    if (cursor.orderedPhoneNumberId && cursor.orderedPhoneNumber) {
      // The order response was durably recorded before assignment. The
      // reconciler can safely resume assign -> vault without another order.
      return 'not_started';
    }
    if (cursor.candidatePhoneNumber) {
      const owned = await client.findOwnedNumberByPhoneNumber({
        phoneNumber: cursor.candidatePhoneNumber,
      });
      if (owned) {
        // We crashed after the vendor accepted the order but before the
        // returned id was persisted. The candidate is now owned by this
        // account, so the executor can persist/use the id and continue.
        return 'not_started';
      }
    }
  }
  if (!signet && !client) return 'unknown';
  // A cursor means we crossed the order boundary (or were about to). If
  // Telnyx cannot prove the candidate now, do not buy another number.
  if (
    cursor.orderPhase ||
    cursor.candidatePhoneNumber ||
    cursor.orderedPhoneNumber ||
    cursor.orderedPhoneNumberId
  ) {
    return 'unknown';
  }
  // Vault empty and Telnyx has nothing assigned, with no order cursor:
  // the order never happened. Safe to re-run.
  return 'not_started';
}

let provisionOpRegistered = false;

export function registerProvisionNumberOpKind(): void {
  if (provisionOpRegistered) return;
  registerOperation({
    opKind: PROVISION_NUMBER_OP_KIND,
    // GAP-F-014: re-run the full provision flow. provisionTenantNumber
    // does check-then-order (findAssignedNumber before searching), so a
    // re-run after a crash reuses the already-ordered number rather than
    // ordering a second. Only reached when probeProvisionRecovery returns
    // 'not_started'.
    execute: async (payload, context) => {
      const parsed = readProvisionPayload(payload);
      if (!parsed) {
        throw new Error('reeve.tenant.provision.number: reconcile payload missing tenantId');
      }
      const client = provisionReconcileClient;
      const signet = provisionReconcileSignet;
      const baseUrl = provisionReconcileBaseUrl;
      if (!client || !signet || !baseUrl) {
        throw new Error(
          'reeve.tenant.provision.number: reconciler not wired (call registerProvisionNumberReconciler); cannot re-provision',
        );
      }
      // Re-run via the lower-level orderAssignAndStore directly — the
      // reconciler ALREADY owns the in_flight manifest row, so going
      // through provisionTenantNumber (which re-claims via recordOperation)
      // would lose the claim. orderAssignAndStore is the same irreversible
      // core, with the same durable order cursor + check-then-order guard.
      if (!context) {
        throw new Error('reeve.tenant.provision.number: reconcile context missing');
      }
      await orderAssignAndStore({
        tenantId: parsed.tenantId,
        areaCode: null,
        client,
        signet,
        messagingProfileId: parsed.messagingProfileId,
        callControlAppId:
          typeof payload.callControlAppId === 'string' ? payload.callControlAppId : '',
        payload,
        context,
      });
    },
    recovery: { kind: 'reconcile', reconcile: probeProvisionRecovery },
  });
  provisionOpRegistered = true;
}

// Test-only reset so a test can re-register against a cleared registry.
export function __test_resetProvisionNumberOpRegistration(): void {
  provisionOpRegistered = false;
  provisionReconcileClient = undefined;
  provisionReconcileSignet = undefined;
  provisionReconcileBaseUrl = undefined;
}

registerProvisionNumberOpKind();

export interface ProvisionTenantArgs {
  readonly tenantId: TenantId;
  // Public base URL of the reeve app, e.g., https://app.reeve.tools.
  // Webhook URLs are formed by appending the tenant-specific path.
  readonly baseUrl: string;
  // Optional NPA (US area code, e.g. '415') to bias the search. If
  // unset, Telnyx picks an available number from anywhere in the US.
  readonly areaCode?: string;
  readonly client: TelnyxProvisioningClient;
  readonly signet: SignetClient;
}

export interface ProvisionTenantResult {
  readonly phoneNumber: string;
  readonly messagingProfileId: string;
  readonly callControlAppId: string;
  readonly phoneNumberId: string;
  readonly alreadyProvisioned: boolean;
}

export async function provisionTenantNumber(
  args: ProvisionTenantArgs,
): Promise<ProvisionTenantResult> {
  const { tenantId, baseUrl, client, signet } = args;

  // Idempotency check. The vault is the authoritative "is this tenant
  // wired" signal in v0; if it has a sender_number, we trust the rest
  // of the Telnyx-side state is consistent.
  const existing = await signet.get(tenantId, VENDOR, SENDER_NUMBER_KEY);
  if (existing) {
    logger.info(
      { tenantId, phoneNumber: existing.value },
      'provisionTenantNumber: already provisioned',
    );
    return {
      phoneNumber: existing.value,
      messagingProfileId: '',
      callControlAppId: '',
      phoneNumberId: '',
      alreadyProvisioned: true,
    };
  }

  const profileName = profileLabel(tenantId);
  const smsWebhookUrl = `${trimTrailingSlash(baseUrl)}/webhooks/telnyx/${tenantId}/sms`;
  const voiceWebhookUrl = `${trimTrailingSlash(baseUrl)}/webhooks/telnyx/${tenantId}/voice`;

  const messagingProfileId = await client.findOrCreateMessagingProfile({
    name: profileName,
    webhookUrl: smsWebhookUrl,
  });
  const callControlAppId = await client.findOrCreateCallControlApplication({
    name: profileName,
    webhookUrl: voiceWebhookUrl,
  });

  // GAP-F-007d + F-006: persist the provisioning intent in the
  // operation_manifest BEFORE the irreversible orderNumber call. The
  // claim is keyed on the tenant, so a concurrent run or a re-run after a
  // mid-window crash (number ordered, crashed before the vault write)
  // LOSES the claim — claimAndStart's INSERT ... ON CONFLICT DO NOTHING
  // returns null → recordOperation throws OperationOwnershipLost — and
  // never orders a SECOND, billed number. The reconciler (F-014) drains
  // the stranded in_flight row.
  try {
    return await recordOperation({
      opId: provisionOpId(tenantId),
      opKind: PROVISION_NUMBER_OP_KIND,
      tenantId,
      payload: { tenantId, messagingProfileId, callControlAppId },
      fn: async (payload, context) =>
        orderAssignAndStore({
          tenantId,
          areaCode: args.areaCode ?? null,
          client,
          signet,
          messagingProfileId,
          callControlAppId,
          payload,
          context,
        }),
    });
  } catch (err) {
    if (err instanceof OperationOwnershipLost) {
      // Another run owns (or owned) this tenant's provisioning. Do NOT
      // order a number. Surface a typed signal so the caller can retry
      // later once the rightful owner finishes (or the reconciler acts).
      logger.warn(
        { tenantId },
        'provisionTenantNumber: provisioning claim lost (concurrent run or prior crash); not ordering',
      );
      throw new ProvisioningInFlightError(tenantId);
    }
    throw err;
  }
}

// Thrown when the provisioning op claim is lost — a concurrent run or a
// prior crashed attempt already owns this tenant's number order. The
// caller must NOT re-order; retry after the in_flight row clears.
export class ProvisioningInFlightError extends Error {
  constructor(readonly tenantId: TenantId) {
    super(
      `provisionTenantNumber: provisioning already in flight for tenant ${tenantId}; not ordering a second number`,
    );
    this.name = 'ProvisioningInFlightError';
  }
}

// The irreversible core: search → (check-then-order) → assign → vault.
// Runs inside the operation_manifest claim.
async function orderAssignAndStore(args: {
  tenantId: TenantId;
  areaCode: string | null;
  client: TelnyxProvisioningClient;
  signet: SignetClient;
  messagingProfileId: string;
  callControlAppId: string;
  payload: Readonly<Record<string, unknown>>;
  context: OperationExecutionContext;
}): Promise<ProvisionTenantResult> {
  const { tenantId, client, signet, messagingProfileId, callControlAppId, payload, context } = args;
  const cursor = readProvisionOrderCursor(payload);

  // GAP-F-007b: check-then-order. Before searching/ordering a NEW number,
  // ask Telnyx whether this tenant's Messaging Profile already has a
  // number assigned (a prior run ordered+assigned but crashed before the
  // vault write). If so, reuse it instead of ordering a second one.
  const existingAssigned = await client.findAssignedNumber({ messagingProfileId });
  if (existingAssigned) {
    await signet.put({
      tenantId,
      vendor: VENDOR,
      credentialKey: SENDER_NUMBER_KEY,
      value: existingAssigned.phoneNumber,
    });
    logger.info(
      { tenantId, phoneNumber: existingAssigned.phoneNumber },
      'provisionTenantNumber: reused already-ordered number (check-then-order)',
    );
    return {
      phoneNumber: existingAssigned.phoneNumber,
      messagingProfileId,
      callControlAppId,
      phoneNumberId: existingAssigned.phoneNumberId,
      alreadyProvisioned: false,
    };
  }

  let candidate = cursor.orderedPhoneNumber ?? cursor.candidatePhoneNumber;
  let phoneNumberId = cursor.orderedPhoneNumberId;

  if (!candidate) {
    const searched = await client.searchAvailableNumber({
      countryCode: 'US',
      areaCode: args.areaCode,
    });
    if (!searched) {
      throw new Error(
        `provisionTenantNumber: no available numbers found (areaCode=${args.areaCode ?? 'any'})`,
      );
    }
    candidate = searched;
    await context.updatePayload({
      candidatePhoneNumber: candidate,
      orderPhase: 'order_requested',
    });
  }

  if (!phoneNumberId) {
    const owned = await client.findOwnedNumberByPhoneNumber({ phoneNumber: candidate });
    if (owned) {
      phoneNumberId = owned.phoneNumberId;
      await context.updatePayload({
        orderedPhoneNumber: owned.phoneNumber,
        orderedPhoneNumberId: owned.phoneNumberId,
        orderPhase: 'ordered',
      });
    } else if (cursor.orderPhase || cursor.candidatePhoneNumber || cursor.orderedPhoneNumber) {
      throw new Error(
        `provisionTenantNumber: prior order candidate ${candidate} is not visible in Telnyx; refusing to order a second number`,
      );
    } else {
      await context.markDispatchAttempted();
      const ordered = await client.orderNumber({ phoneNumber: candidate });
      phoneNumberId = ordered.phoneNumberId;
      await context.updatePayload({
        orderedPhoneNumber: candidate,
        orderedPhoneNumberId: phoneNumberId,
        orderPhase: 'ordered',
      });
    }
  }

  try {
    await client.assignNumber({
      phoneNumberId,
      messagingProfileId,
      callControlAppId,
    });

    await signet.put({
      tenantId,
      vendor: VENDOR,
      credentialKey: SENDER_NUMBER_KEY,
      value: candidate,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new RecoverableDispatchError(
      `provisionTenantNumber: ordered phone ${candidate} (${phoneNumberId}) is durable but assign/vault step failed: ${message}`,
    );
  }

  logger.info(
    { tenantId, phoneNumber: candidate, messagingProfileId, callControlAppId },
    'provisionTenantNumber: provisioned new Telnyx number',
  );

  return {
    phoneNumber: candidate,
    messagingProfileId,
    callControlAppId,
    phoneNumberId,
    alreadyProvisioned: false,
  };
}

// Deterministic name used for both the Messaging Profile and the Call
// Control Application. Truncated to fit within Telnyx's name limits and
// stable across runs so idempotent lookups work.
function profileLabel(tenantId: TenantId): string {
  return `reeve-${String(tenantId).slice(0, 8)}`;
}

function trimTrailingSlash(url: string): string {
  return url.endsWith('/') ? url.slice(0, -1) : url;
}

// Telnyx provisioning client. Production uses the REST API via fetch;
// tests substitute a fake. Each method is the smallest unit a caller
// could need; the orchestrator above sequences them.
export interface TelnyxProvisioningClient {
  findOrCreateMessagingProfile(args: {
    name: string;
    webhookUrl: string;
  }): Promise<string>; // returns the messaging profile id
  findOrCreateCallControlApplication(args: {
    name: string;
    webhookUrl: string;
  }): Promise<string>;
  searchAvailableNumber(args: {
    countryCode: 'US';
    areaCode: string | null;
  }): Promise<string | null>; // E.164, or null if none found
  // GAP-F-007b: check-then-order probe. Returns a number already assigned
  // to this Messaging Profile (a prior run ordered+assigned before
  // crashing), or null if none. Lets a re-run reuse the already-billed
  // number instead of ordering a second.
  findAssignedNumber(args: {
    messagingProfileId: string;
  }): Promise<{ phoneNumber: string; phoneNumberId: string } | null>;
  // GAP-F-007d: probe a purchased-but-unassigned candidate by E.164 phone
  // number. Used when a process dies after Telnyx accepts an order but
  // before the returned phone id is durably recorded.
  findOwnedNumberByPhoneNumber(args: {
    phoneNumber: string;
  }): Promise<{ phoneNumber: string; phoneNumberId: string } | null>;
  orderNumber(args: { phoneNumber: string }): Promise<{ phoneNumberId: string }>;
  assignNumber(args: {
    phoneNumberId: string;
    messagingProfileId: string;
    callControlAppId: string;
  }): Promise<void>;
}

export interface RestTelnyxProvisioningClientConfig {
  readonly apiKey: string;
  readonly fetchImpl?: typeof fetch;
  readonly apiBase?: string;
}

// Fetch-based REST implementation of the provisioning client. Each
// method maps to one or two Telnyx endpoints. Find-or-create methods
// list the resource by name first and create only on miss.
export class RestTelnyxProvisioningClient implements TelnyxProvisioningClient {
  private readonly apiBase: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly config: RestTelnyxProvisioningClientConfig) {
    this.apiBase = config.apiBase ?? DEFAULT_API_BASE;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async findOrCreateMessagingProfile(args: { name: string; webhookUrl: string }): Promise<string> {
    const existing = await this.findResourceByName('/v2/messaging_profiles', args.name);
    if (existing) return existing;
    // Per-tenant Messaging Profile defaults. The dashboard's outbound
    // settings are not load-bearing on profiles created via API; we
    // intentionally set the two that matter for v0:
    //   smart_encoding — auto-rewrite Unicode lookalikes (smart quotes,
    //     em-dashes from Anthropic-generated text) into GSM-7 so a
    //     single message doesn't silently fan out to multi-segment.
    //   daily_spend_limit / daily_spend_limit_enabled — $5/day per
    //     number (~150 long-code messages). Cheap insurance against a
    //     runaway loop or a customer who floods replies. Operators can
    //     raise this once steady-state usage is observed.
    const created = await this.postJson<{ data: { id: string } }>('/v2/messaging_profiles', {
      name: args.name,
      webhook_url: args.webhookUrl,
      enabled: true,
      smart_encoding: true,
      daily_spend_limit_enabled: true,
      daily_spend_limit: '5',
    });
    return created.data.id;
  }

  async findOrCreateCallControlApplication(args: {
    name: string;
    webhookUrl: string;
  }): Promise<string> {
    const existing = await this.findResourceByName(
      '/v2/call_control_applications',
      args.name,
      'application_name',
    );
    if (existing) return existing;
    // Per-tenant Call Control Application defaults:
    //   anchorsite_override 'Latency' — Telnyx routes voice through
    //     the lowest-latency anchor site for the caller. Slightly more
    //     expensive but better quality, and required for v0.5+ live
    //     receptionist mode where roundtrip latency drives perceived
    //     quality.
    //   inbound.channel_limit 5 — concurrent inbound call cap. One
    //     design partner with low call volume; cheap guard rail
    //     against runaway concurrency.
    //   inbound.shaken_stir_enabled true — caller-ID authentication;
    //     surfaces the verstat result on the inbound webhook so we
    //     can log/score spoofed-caller signals.
    const created = await this.postJson<{ data: { id: string } }>('/v2/call_control_applications', {
      application_name: args.name,
      webhook_event_url: args.webhookUrl,
      active: true,
      anchorsite_override: 'Latency',
      inbound: {
        channel_limit: 5,
        shaken_stir_enabled: true,
      },
    });
    return created.data.id;
  }

  async searchAvailableNumber(args: {
    countryCode: 'US';
    areaCode: string | null;
  }): Promise<string | null> {
    const params = new URLSearchParams();
    params.set('filter[country_code]', args.countryCode);
    params.set('filter[features][]', 'voice');
    params.append('filter[features][]', 'sms');
    if (args.areaCode) params.set('filter[national_destination_code]', args.areaCode);
    params.set('filter[limit]', '1');
    const json = await this.getJson<{
      data: ReadonlyArray<{ phone_number: string }>;
    }>(`/v2/available_phone_numbers?${params.toString()}`);
    return json.data[0]?.phone_number ?? null;
  }

  async findAssignedNumber(args: {
    messagingProfileId: string;
  }): Promise<{ phoneNumber: string; phoneNumberId: string } | null> {
    const params = new URLSearchParams();
    params.set('filter[messaging_profile_id]', args.messagingProfileId);
    params.set('page[size]', '1');
    const json = await this.getJson<{
      data: ReadonlyArray<{ id: string; phone_number: string }>;
    }>(`/v2/phone_numbers?${params.toString()}`);
    const hit = json.data[0];
    return hit ? { phoneNumber: hit.phone_number, phoneNumberId: hit.id } : null;
  }

  async findOwnedNumberByPhoneNumber(args: {
    phoneNumber: string;
  }): Promise<{ phoneNumber: string; phoneNumberId: string } | null> {
    const params = new URLSearchParams();
    params.set('filter[phone_number]', args.phoneNumber);
    params.set('page[size]', '1');
    const json = await this.getJson<{
      data: ReadonlyArray<{ id: string; phone_number: string }>;
    }>(`/v2/phone_numbers?${params.toString()}`);
    const hit = json.data[0];
    return hit ? { phoneNumber: hit.phone_number, phoneNumberId: hit.id } : null;
  }

  async orderNumber(args: { phoneNumber: string }): Promise<{ phoneNumberId: string }> {
    const order = await this.postJson<{
      data: { phone_numbers: ReadonlyArray<{ id: string }> };
    }>('/v2/number_orders', {
      phone_numbers: [{ phone_number: args.phoneNumber }],
    });
    const id = order.data.phone_numbers[0]?.id;
    if (!id) throw new Error('telnyx: number order returned no phone_number id');
    return { phoneNumberId: id };
  }

  async assignNumber(args: {
    phoneNumberId: string;
    messagingProfileId: string;
    callControlAppId: string;
  }): Promise<void> {
    await this.patchJson(`/v2/phone_numbers/${encodeURIComponent(args.phoneNumberId)}`, {
      messaging_profile_id: args.messagingProfileId,
      connection_id: args.callControlAppId,
    });
  }

  private async findResourceByName(
    path: string,
    name: string,
    nameField = 'name',
  ): Promise<string | null> {
    const params = new URLSearchParams();
    params.set(`filter[${nameField}]`, name);
    const json = await this.getJson<{
      data: ReadonlyArray<{ id: string; name?: string; application_name?: string }>;
    }>(`${path}?${params.toString()}`);
    const match = json.data.find((r) => r.name === name || r.application_name === name);
    return match?.id ?? null;
  }

  private async getJson<T>(path: string): Promise<T> {
    const res = await this.fetchImpl(`${this.apiBase}${path}`, {
      method: 'GET',
      headers: this.headers(),
    });
    return this.handleJson<T>(res, 'GET', path);
  }

  private async postJson<T>(path: string, body: unknown): Promise<T> {
    const res = await this.fetchImpl(`${this.apiBase}${path}`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(body),
    });
    return this.handleJson<T>(res, 'POST', path);
  }

  private async patchJson<T = unknown>(path: string, body: unknown): Promise<T> {
    const res = await this.fetchImpl(`${this.apiBase}${path}`, {
      method: 'PATCH',
      headers: this.headers(),
      body: JSON.stringify(body),
    });
    return this.handleJson<T>(res, 'PATCH', path);
  }

  private headers(): Record<string, string> {
    return {
      authorization: `Bearer ${this.config.apiKey}`,
      'content-type': 'application/json',
      accept: 'application/json',
    };
  }

  private async handleJson<T>(res: Response, method: string, path: string): Promise<T> {
    if (!res.ok) {
      const err = await res.text().catch(() => '');
      throw new Error(`telnyx ${method} ${path}: HTTP ${res.status} — ${err.slice(0, 500)}`);
    }
    return (await res.json()) as T;
  }
}
