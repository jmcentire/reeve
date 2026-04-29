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
import type { SignetClient } from '../signet/interface.js';

const VENDOR = 'telnyx';
const SENDER_NUMBER_KEY = 'sender_number';
const DEFAULT_API_BASE = 'https://api.telnyx.com';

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

  const candidate = await client.searchAvailableNumber({
    countryCode: 'US',
    areaCode: args.areaCode ?? null,
  });
  if (!candidate) {
    throw new Error(
      `provisionTenantNumber: no available numbers found (areaCode=${args.areaCode ?? 'any'})`,
    );
  }

  const ordered = await client.orderNumber({ phoneNumber: candidate });
  await client.assignNumber({
    phoneNumberId: ordered.phoneNumberId,
    messagingProfileId,
    callControlAppId,
  });

  await signet.put({
    tenantId,
    vendor: VENDOR,
    credentialKey: SENDER_NUMBER_KEY,
    value: candidate,
  });

  logger.info(
    { tenantId, phoneNumber: candidate, messagingProfileId, callControlAppId },
    'provisionTenantNumber: provisioned new Telnyx number',
  );

  return {
    phoneNumber: candidate,
    messagingProfileId,
    callControlAppId,
    phoneNumberId: ordered.phoneNumberId,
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
