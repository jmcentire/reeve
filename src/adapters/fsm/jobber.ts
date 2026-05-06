// Jobber FSM adapter (stub). GraphQL at https://api.getjobber.com/api/graphql.
//
// V0 ships the surface so the FsmProvider interface is proven against
// two different vendors (HCP=REST, Jobber=GraphQL). Real implementation
// lands when a Jobber-using tenant connects.
//
// Reference: https://developer.getjobber.com/docs/

import { FsmAdapterError, type FsmAuth, type FsmProvider } from './interface.js';
import type {
  CreateCustomerArgs,
  CreateJobArgs,
  FsmCustomer,
  FsmCustomerId,
  FsmJob,
  FsmJobId,
  ListJobsFilter,
  UpdateJobArgs,
  WebhookEvent,
} from './types.js';

export class JobberAdapter implements FsmProvider {
  readonly vendor = 'jobber' as const;

  async listCustomers(_auth: FsmAuth, _query?: string): Promise<readonly FsmCustomer[]> {
    throw new FsmAdapterError(
      'jobber',
      undefined,
      '',
      'Jobber adapter is stubbed. Implementation lands when a Jobber-using tenant connects.',
    );
  }

  async getCustomer(_auth: FsmAuth, _id: FsmCustomerId): Promise<FsmCustomer | null> {
    throw new FsmAdapterError('jobber', undefined, '', 'Jobber adapter is stubbed.');
  }

  async createCustomer(_auth: FsmAuth, _args: CreateCustomerArgs): Promise<FsmCustomer> {
    throw new FsmAdapterError('jobber', undefined, '', 'Jobber adapter is stubbed.');
  }

  async listJobs(_auth: FsmAuth, _filter?: ListJobsFilter): Promise<readonly FsmJob[]> {
    throw new FsmAdapterError('jobber', undefined, '', 'Jobber adapter is stubbed.');
  }

  async getJob(_auth: FsmAuth, _id: FsmJobId): Promise<FsmJob | null> {
    throw new FsmAdapterError('jobber', undefined, '', 'Jobber adapter is stubbed.');
  }

  async createJob(_auth: FsmAuth, _args: CreateJobArgs): Promise<FsmJob> {
    throw new FsmAdapterError('jobber', undefined, '', 'Jobber adapter is stubbed.');
  }

  async updateJob(_auth: FsmAuth, _id: FsmJobId, _args: UpdateJobArgs): Promise<FsmJob> {
    throw new FsmAdapterError('jobber', undefined, '', 'Jobber adapter is stubbed.');
  }

  async cancelJob(_auth: FsmAuth, _id: FsmJobId, _reason?: string): Promise<FsmJob> {
    throw new FsmAdapterError('jobber', undefined, '', 'Jobber adapter is stubbed.');
  }

  parseWebhook(_args: {
    rawBody: string;
    headers: Readonly<Record<string, string>>;
    signingSecret: string;
  }): WebhookEvent | null {
    return null;
  }
}
