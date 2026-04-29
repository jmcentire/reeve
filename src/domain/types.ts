// Foundational domain types. Pure types — no I/O, no vendor SDKs.
// Additional types are added per sprint as their tables come online.

// Branded UUID types so we can distinguish IDs by what they identify.
declare const brand: unique symbol;
type Brand<T, B> = T & { readonly [brand]: B };

export type TenantId = Brand<string, 'TenantId'>;
export type OperatorId = Brand<string, 'OperatorId'>;
export type CustomerId = Brand<string, 'CustomerId'>;

export const tenantId = (s: string): TenantId => s as TenantId;
export const operatorId = (s: string): OperatorId => s as OperatorId;
export const customerId = (s: string): CustomerId => s as CustomerId;

// Tenant lifecycle status. Mirror of the SQL CHECK constraint.
export type TenantStatus = 'pending' | 'active' | 'suspended' | 'archived';

// How the tenant wants reeve to answer inbound voice calls.
//   'voicemail' — TTS greeting + record + transcribe (Sprint 3c flow)
//   'live'      — open-ended greeting that captures more context
//                 ("How can I help?" rather than "Leave a message").
//                 v0 still records and transcribes; real-time
//                 turn-taking via Telnyx AI Assistants lands in v0.1
//                 under this same policy value.
export type VoiceMode = 'voicemail' | 'live';

export interface Tenant {
  readonly id: TenantId;
  readonly name: string;
  readonly status: TenantStatus;
  readonly timezone: string;
  readonly voiceMode: VoiceMode;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

// Operator status. Mirror of the SQL CHECK constraint.
export type OperatorStatus = 'active' | 'invited' | 'suspended' | 'archived';

export interface Operator {
  readonly id: OperatorId;
  readonly tenantId: TenantId;
  readonly email: string;
  readonly displayName: string;
  readonly status: OperatorStatus;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

// Customer status. Mirror of the SQL CHECK constraint.
export type CustomerStatus = 'active' | 'archived' | 'merged';

export interface Customer {
  readonly id: CustomerId;
  readonly tenantId: TenantId;
  readonly displayName: string | null;
  readonly notes: string | null;
  readonly status: CustomerStatus;
  readonly mergedIntoId: CustomerId | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

// Phone number stored in E.164 form.
export interface CustomerPhone {
  readonly id: string;
  readonly tenantId: TenantId;
  readonly customerId: CustomerId;
  readonly phoneE164: string;
  readonly label: string | null;
  readonly verifiedAt: Date | null;
  readonly createdAt: Date;
}

export interface CustomerEmail {
  readonly id: string;
  readonly tenantId: TenantId;
  readonly customerId: CustomerId;
  readonly email: string;
  readonly label: string | null;
  readonly verifiedAt: Date | null;
  readonly createdAt: Date;
}

export interface CustomerAddress {
  readonly id: string;
  readonly tenantId: TenantId;
  readonly customerId: CustomerId;
  readonly line1: string;
  readonly line2: string | null;
  readonly city: string;
  readonly region: string;
  readonly postalCode: string;
  readonly country: string;
  readonly label: string | null;
  readonly geoLat: number | null;
  readonly geoLng: number | null;
  readonly createdAt: Date;
}
