// FsmProvider: vendor-agnostic field-service-management adapter.
// Implementations: HousecallProAdapter, JobberAdapter, MemoryStubFsm.
//
// Each adapter wraps its vendor's REST/GraphQL surface and exposes
// the same Reeve-facing operations. Authority + tenant scoping is
// the CALLER's responsibility — the adapter trusts that the access
// credential belongs to the right tenant's connected FSM account.

import type {
  CreateCustomerArgs,
  CreateJobArgs,
  FsmCustomer,
  FsmCustomerId,
  FsmJob,
  FsmJobId,
  FsmProvider as FsmProviderName,
  ListJobsFilter,
  UpdateJobArgs,
  WebhookEvent,
} from './types.js';

// Discriminated union over auth modes vendors actually support. HCP's
// publicly documented surface is MAX-plan API-key access; partner OAuth
// is unverified at the time of writing. Jobber is OAuth 2.0. The
// adapter inspects `mode` and picks the right Authorization header
// without leaking the choice into the caller.
export type FsmAuth =
  | {
      readonly mode: 'api_key';
      readonly apiKey: string;
      readonly extras?: Readonly<Record<string, string>>;
    }
  | {
      readonly mode: 'oauth_bearer';
      readonly accessToken: string;
      readonly extras?: Readonly<Record<string, string>>;
    };

export interface FsmProvider {
  readonly vendor: FsmProviderName;

  // Customers
  listCustomers(auth: FsmAuth, query?: string): Promise<readonly FsmCustomer[]>;
  getCustomer(auth: FsmAuth, id: FsmCustomerId): Promise<FsmCustomer | null>;
  createCustomer(auth: FsmAuth, args: CreateCustomerArgs): Promise<FsmCustomer>;

  // Jobs
  listJobs(auth: FsmAuth, filter?: ListJobsFilter): Promise<readonly FsmJob[]>;
  getJob(auth: FsmAuth, id: FsmJobId): Promise<FsmJob | null>;
  createJob(auth: FsmAuth, args: CreateJobArgs): Promise<FsmJob>;
  updateJob(auth: FsmAuth, id: FsmJobId, args: UpdateJobArgs): Promise<FsmJob>;
  cancelJob(auth: FsmAuth, id: FsmJobId, reason?: string): Promise<FsmJob>;

  // Webhooks
  // Verify the vendor's signature on an incoming webhook body and
  // parse it into a Reeve-canonical WebhookEvent. Returns null if the
  // signature fails or the event type is one we don't surface.
  parseWebhook(args: {
    rawBody: string;
    headers: Readonly<Record<string, string>>;
    signingSecret: string;
  }): WebhookEvent | null;
}

// Common error class. Adapters throw this when the vendor returns
// non-recoverable errors (auth, not-found, validation). Network errors
// surface as the underlying fetch error.
export class FsmAdapterError extends Error {
  override readonly name = 'FsmAdapterError';
  constructor(
    readonly vendor: FsmProviderName,
    readonly status: number | undefined,
    readonly body: string,
    message: string,
  ) {
    super(`fsm.${vendor}: ${message} (status=${status ?? 'n/a'})`);
  }
}
