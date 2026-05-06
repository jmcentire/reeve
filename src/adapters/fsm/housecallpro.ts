// Housecall Pro FSM adapter. Public help docs describe MAX-plan API-key
// access; partner OAuth and exact production headers must be verified against
// a real account before this adapter is wired into tenant runtime.
//
// REST API base assumed at https://api.housecallpro.com.
// V1 endpoints used:
//   GET    /customers           (list)
//   GET    /customers/:id       (get)
//   POST   /customers           (create)
//   GET    /jobs                (list, supports customer_id filter)
//   GET    /jobs/:id            (get)
//   POST   /jobs                (create)
//   PATCH  /jobs/:id            (update)
//   POST   /jobs/:id/cancel     (cancel)
//
// Webhooks: HCP signs the request body with HMAC-SHA256 using a per-
// app signing secret. Header: `X-Housecall-Signature: sha256=<hex>`.
// Reeve verifies the signature before parsing.

import { createHmac, timingSafeEqual } from 'node:crypto';
import { withResourceBudget } from '@stack/aegis';
import { FsmAdapterError, type FsmAuth, type FsmProvider } from './interface.js';
import type {
  CreateCustomerArgs,
  CreateJobArgs,
  FsmCustomer,
  FsmCustomerId,
  FsmJob,
  FsmJobId,
  JobStatus,
  ListJobsFilter,
  UpdateJobArgs,
  WebhookEvent,
  WebhookEventKind,
} from './types.js';

const API_BASE = 'https://api.housecallpro.com';

// HCP job status values seen in the wild, mapped to Reeve canonical.
const HCP_STATUS_MAP: Readonly<Record<string, JobStatus>> = {
  unscheduled: 'scheduled',
  scheduled: 'scheduled',
  on_my_way: 'in_progress',
  in_progress: 'in_progress',
  completed: 'completed',
  cancelled: 'cancelled',
  pro_canceled: 'cancelled',
  customer_canceled: 'cancelled',
  needs_scheduling: 'scheduled',
};

function mapStatus(raw: string): JobStatus {
  return HCP_STATUS_MAP[raw.toLowerCase()] ?? 'scheduled';
}

type HcpCustomerJson = {
  readonly id: string;
  readonly first_name?: string;
  readonly last_name?: string;
  readonly company?: string;
  readonly email?: string;
  readonly mobile_number?: string;
  readonly home_number?: string;
  readonly work_number?: string;
  readonly addresses?: ReadonlyArray<{
    readonly street?: string;
    readonly city?: string;
    readonly state?: string;
    readonly zip?: string;
  }>;
};

type HcpJobJson = {
  readonly id: string;
  readonly customer?: { readonly id?: string };
  readonly customer_id?: string;
  readonly description?: string;
  readonly schedule?: {
    readonly scheduled_start?: string;
    readonly scheduled_end?: string;
  };
  readonly assigned_employees?: ReadonlyArray<{
    readonly first_name?: string;
    readonly last_name?: string;
  }>;
  readonly address?: {
    readonly street?: string;
    readonly city?: string;
    readonly state?: string;
    readonly zip?: string;
  };
  readonly note?: string;
  readonly work_status?: string;
  readonly created_at?: string;
  readonly updated_at?: string;
};

function parseDate(s: string | undefined | null): Date | null {
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

function toCustomer(j: HcpCustomerJson): FsmCustomer {
  const fullName =
    j.company || [j.first_name, j.last_name].filter(Boolean).join(' ').trim() || 'Unknown';
  const addr = j.addresses?.[0];
  return {
    id: j.id as FsmCustomerId,
    displayName: fullName,
    email: j.email ?? null,
    phone: j.mobile_number ?? j.home_number ?? j.work_number ?? null,
    addressLine1: addr?.street ?? null,
    city: addr?.city ?? null,
    state: addr?.state ?? null,
    postalCode: addr?.zip ?? null,
    extras: { raw: j },
  };
}

function toJob(j: HcpJobJson): FsmJob {
  const addr = j.address;
  const serviceAddress =
    addr?.street && addr?.city
      ? [addr.street, addr.city, addr.state, addr.zip].filter(Boolean).join(', ')
      : null;
  const tech = j.assigned_employees?.[0];
  const techName = tech ? [tech.first_name, tech.last_name].filter(Boolean).join(' ') : null;
  return {
    id: j.id as FsmJobId,
    customerId: (j.customer?.id ?? j.customer_id ?? '') as FsmCustomerId,
    status: mapStatus(j.work_status ?? 'scheduled'),
    summary: j.description ?? '',
    scheduledStart: parseDate(j.schedule?.scheduled_start),
    scheduledEnd: parseDate(j.schedule?.scheduled_end),
    assignedTechName: techName || null,
    serviceAddress,
    notes: j.note ?? null,
    createdAt: parseDate(j.created_at) ?? new Date(),
    updatedAt: parseDate(j.updated_at) ?? new Date(),
    extras: { raw: j, vendor_status: j.work_status ?? null },
  };
}

export interface HousecallProAdapterConfig {
  readonly fetchImpl?: typeof fetch;
}

export class HousecallProAdapter implements FsmProvider {
  readonly vendor = 'housecallpro' as const;
  private readonly fetchImpl: typeof fetch;

  constructor(config: HousecallProAdapterConfig = {}) {
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async listCustomers(auth: FsmAuth, query?: string): Promise<readonly FsmCustomer[]> {
    const url = new URL('/customers', API_BASE);
    if (query) url.searchParams.set('q', query);
    const data = await this.req<{ customers: HcpCustomerJson[] }>(auth, 'GET', url, {
      op: 'list_customers',
    });
    return data.customers.map(toCustomer);
  }

  async getCustomer(auth: FsmAuth, id: FsmCustomerId): Promise<FsmCustomer | null> {
    try {
      const data = await this.req<HcpCustomerJson>(
        auth,
        'GET',
        new URL(`/customers/${encodeURIComponent(id)}`, API_BASE),
        { op: 'get_customer' },
      );
      return toCustomer(data);
    } catch (err) {
      if (err instanceof FsmAdapterError && err.status === 404) return null;
      throw err;
    }
  }

  async createCustomer(auth: FsmAuth, args: CreateCustomerArgs): Promise<FsmCustomer> {
    const body = {
      first_name: args.displayName.split(' ')[0],
      last_name: args.displayName.split(' ').slice(1).join(' ') || undefined,
      mobile_number: args.phone,
      email: args.email,
      addresses: args.addressLine1
        ? [
            {
              street: args.addressLine1,
              city: args.city,
              state: args.state,
              zip: args.postalCode,
            },
          ]
        : undefined,
    };
    const data = await this.req<HcpCustomerJson>(auth, 'POST', new URL('/customers', API_BASE), {
      op: 'create_customer',
      body,
    });
    return toCustomer(data);
  }

  async listJobs(auth: FsmAuth, filter?: ListJobsFilter): Promise<readonly FsmJob[]> {
    const url = new URL('/jobs', API_BASE);
    if (filter?.customerId) url.searchParams.set('customer_id', filter.customerId);
    if (filter?.since) url.searchParams.set('updated_after', filter.since.toISOString());
    if (filter?.limit !== undefined) url.searchParams.set('per_page', String(filter.limit));
    const data = await this.req<{ jobs: HcpJobJson[] }>(auth, 'GET', url, { op: 'list_jobs' });
    let jobs = data.jobs.map(toJob);
    if (filter?.status) {
      jobs = jobs.filter((j) => j.status === filter.status);
    }
    return jobs;
  }

  async getJob(auth: FsmAuth, id: FsmJobId): Promise<FsmJob | null> {
    try {
      const data = await this.req<HcpJobJson>(
        auth,
        'GET',
        new URL(`/jobs/${encodeURIComponent(id)}`, API_BASE),
        { op: 'get_job' },
      );
      return toJob(data);
    } catch (err) {
      if (err instanceof FsmAdapterError && err.status === 404) return null;
      throw err;
    }
  }

  async createJob(auth: FsmAuth, args: CreateJobArgs): Promise<FsmJob> {
    const body = {
      customer_id: args.customerId,
      description: args.summary,
      schedule: {
        scheduled_start: args.scheduledStart.toISOString(),
        scheduled_end: args.scheduledEnd?.toISOString(),
      },
      address: args.serviceAddress ? { street: args.serviceAddress } : undefined,
      note: args.notes,
    };
    const data = await this.req<HcpJobJson>(auth, 'POST', new URL('/jobs', API_BASE), {
      op: 'create_job',
      body,
    });
    return toJob(data);
  }

  async updateJob(auth: FsmAuth, id: FsmJobId, args: UpdateJobArgs): Promise<FsmJob> {
    const body: Record<string, unknown> = {};
    if (args.status) {
      // Reeve canonical → HCP. We only set statuses HCP allows updating.
      const reverse: Partial<Record<JobStatus, string>> = {
        scheduled: 'scheduled',
        in_progress: 'in_progress',
        completed: 'completed',
        on_hold: 'on_hold',
      };
      const v = reverse[args.status];
      if (v) body.work_status = v;
    }
    if (args.scheduledStart || args.scheduledEnd) {
      body.schedule = {
        scheduled_start: args.scheduledStart?.toISOString(),
        scheduled_end: args.scheduledEnd?.toISOString(),
      };
    }
    if (args.notes !== undefined) body.note = args.notes;

    const data = await this.req<HcpJobJson>(
      auth,
      'PATCH',
      new URL(`/jobs/${encodeURIComponent(id)}`, API_BASE),
      { op: 'update_job', body },
    );
    return toJob(data);
  }

  async cancelJob(auth: FsmAuth, id: FsmJobId, reason?: string): Promise<FsmJob> {
    const data = await this.req<HcpJobJson>(
      auth,
      'POST',
      new URL(`/jobs/${encodeURIComponent(id)}/cancel`, API_BASE),
      {
        op: 'cancel_job',
        body: reason ? { reason } : {},
      },
    );
    return toJob(data);
  }

  parseWebhook(args: {
    rawBody: string;
    headers: Readonly<Record<string, string>>;
    signingSecret: string;
  }): WebhookEvent | null {
    const sig = args.headers['x-housecall-signature'] ?? args.headers['X-Housecall-Signature'];
    if (!sig) return null;
    const expected = createHmac('sha256', args.signingSecret).update(args.rawBody).digest('hex');
    const cleaned = sig.replace(/^sha256=/, '');
    const a = Buffer.from(cleaned, 'hex');
    const b = Buffer.from(expected, 'hex');
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

    let parsed: { event?: string; data?: Record<string, unknown> };
    try {
      parsed = JSON.parse(args.rawBody);
    } catch {
      return null;
    }
    const eventKind = (parsed.event ?? '').toLowerCase();
    const known: ReadonlyArray<WebhookEventKind> = [
      'job.created',
      'job.updated',
      'job.completed',
      'job.cancelled',
      'customer.created',
      'customer.updated',
    ];
    if (!known.includes(eventKind as WebhookEventKind)) return null;

    const data = parsed.data ?? {};
    const fsmJobId =
      typeof data.id === 'string' && eventKind.startsWith('job.') ? (data.id as FsmJobId) : null;
    const fsmCustomerId =
      typeof data.id === 'string' && eventKind.startsWith('customer.')
        ? (data.id as FsmCustomerId)
        : null;

    return {
      provider: 'housecallpro',
      kind: eventKind as WebhookEventKind,
      fsmJobId,
      fsmCustomerId,
      receivedAt: new Date(),
      payload: data,
    };
  }

  private async req<T>(
    auth: FsmAuth,
    method: 'GET' | 'POST' | 'PATCH',
    url: URL,
    args: { op: string; body?: unknown; tenantId?: string },
  ): Promise<T> {
    return withResourceBudget(
      {
        budget: { timeoutMs: 8_000, signalRespecting: true },
        tags: {
          component: 'reeve.adapters.fsm.housecallpro',
          op: `http.${args.op}`,
          ...(args.tenantId !== undefined ? { tenantId: args.tenantId } : {}),
        },
        primaryResourceClass: 'io',
      },
      async (signal) => {
        // HCP MAX-plan API: docs describe `Authorization: Token <api_key>`.
        // Partner OAuth (when verified) uses Bearer. The adapter picks
        // based on auth.mode so callers don't leak the choice.
        const authHeader =
          auth.mode === 'api_key' ? `Token ${auth.apiKey}` : `Bearer ${auth.accessToken}`;
        const headers: Record<string, string> = {
          Authorization: authHeader,
          Accept: 'application/json',
        };
        const init: RequestInit = { method, headers, signal };
        if (args.body !== undefined) {
          headers['Content-Type'] = 'application/json';
          init.body = JSON.stringify(args.body);
        }
        const res = await this.fetchImpl(url, init);
        if (!res.ok) {
          const text = await res.text();
          throw new FsmAdapterError(
            'housecallpro',
            res.status,
            text.slice(0, 500),
            `${args.op} failed`,
          );
        }
        return (await res.json()) as T;
      },
    );
  }
}
