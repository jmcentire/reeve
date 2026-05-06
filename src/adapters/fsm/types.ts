// Common types for FSM (Field Service Management) adapters. Both
// Housecall Pro and Jobber implementations reduce their vendor-
// specific shapes to these for Reeve-facing code.
//
// Where vendors disagree (Jobber has separate Request/Quote/Job;
// HCP merges into Jobs with statuses), the adapter normalizes to
// this common shape and stuffs vendor-specific detail in `extras`.

export type FsmProvider = 'housecallpro' | 'jobber';

// Reeve-canonical job status. Vendor-specific statuses map onto
// this enum at adapter boundaries; the original is preserved in
// extras['vendor_status'] when needed.
export type JobStatus =
  | 'scheduled' // booked but tech hasn't started travel
  | 'in_progress' // tech is en route or on site
  | 'completed' // tech finished work; possibly awaiting review/invoice
  | 'cancelled' // customer or operator cancelled
  | 'rescheduled' // status transition; new job row exists for the new time
  | 'on_hold'; // paused; reason in extras

export type FsmCustomerId = string & { readonly __fsmCustomerIdBrand: 'FsmCustomerId' };
export type FsmJobId = string & { readonly __fsmJobIdBrand: 'FsmJobId' };

export type FsmCustomer = {
  readonly id: FsmCustomerId;
  readonly displayName: string;
  readonly email: string | null;
  readonly phone: string | null;
  readonly addressLine1: string | null;
  readonly city: string | null;
  readonly state: string | null;
  readonly postalCode: string | null;
  readonly extras: Readonly<Record<string, unknown>>;
};

export type FsmJob = {
  readonly id: FsmJobId;
  readonly customerId: FsmCustomerId;
  readonly status: JobStatus;
  readonly summary: string;
  readonly scheduledStart: Date | null;
  readonly scheduledEnd: Date | null;
  readonly assignedTechName: string | null;
  readonly serviceAddress: string | null;
  readonly notes: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly extras: Readonly<Record<string, unknown>>;
};

export type CreateCustomerArgs = {
  readonly displayName: string;
  readonly email?: string;
  readonly phone?: string;
  readonly addressLine1?: string;
  readonly city?: string;
  readonly state?: string;
  readonly postalCode?: string;
};

export type CreateJobArgs = {
  readonly customerId: FsmCustomerId;
  readonly summary: string;
  readonly scheduledStart: Date;
  readonly scheduledEnd?: Date;
  readonly serviceAddress?: string;
  readonly notes?: string;
};

export type UpdateJobArgs = {
  readonly status?: JobStatus;
  readonly scheduledStart?: Date;
  readonly scheduledEnd?: Date;
  readonly notes?: string;
};

export type ListJobsFilter = {
  readonly customerId?: FsmCustomerId;
  readonly status?: JobStatus;
  readonly since?: Date;
  readonly limit?: number;
};

export type WebhookEventKind =
  | 'job.created'
  | 'job.updated'
  | 'job.completed'
  | 'job.cancelled'
  | 'customer.created'
  | 'customer.updated';

export type WebhookEvent = {
  readonly provider: FsmProvider;
  readonly kind: WebhookEventKind;
  readonly fsmJobId: FsmJobId | null;
  readonly fsmCustomerId: FsmCustomerId | null;
  readonly receivedAt: Date;
  readonly payload: Readonly<Record<string, unknown>>;
};
