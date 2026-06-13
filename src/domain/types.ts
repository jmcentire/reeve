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

// SaaS provisioning core: three SEPARATE lifecycle state machines that sit
// alongside the coarse `status` above. Each answers an orthogonal question;
// the legal-transition graphs + authority composition live in
// src/domain/tenant-lifecycle.ts. Mirrors of the SQL CHECK constraints on
// tenants.{provisioning,billing,security}_state.
export type ProvisioningState = 'unprovisioned' | 'provisioning' | 'ready' | 'failed';
export type BillingState = 'none' | 'trialing' | 'active' | 'past_due' | 'canceled';
export type SecurityState = 'healthy' | 'keys_missing' | 'suspended';

// How the tenant wants reeve to answer inbound voice calls.
//   'voicemail' — TTS greeting + record + transcribe (Sprint 3c flow)
//   'live'      — open-ended greeting that captures more context
//                 ("How can I help?" rather than "Leave a message").
//                 v0 still records and transcribes; real-time
//                 turn-taking via Telnyx AI Assistants lands in v0.1
//                 under this same policy value.
export type VoiceMode = 'voicemail' | 'live';

// Receptionist voice profile selector. Drives the receptionist's
// drafting register (salutation conventions, length, formality,
// sign-off). Catalog defined in src/agents/voice-profiles.ts;
// the four valid values mirror the CHECK constraint on
// tenants.receptionist_voice_profile.
export type ReceptionistVoiceProfileId =
  | 'warm_professional'
  | 'direct_transactional'
  | 'boutique_personal'
  | 'formal_dispatch';

export interface Tenant {
  readonly id: TenantId;
  readonly name: string;
  readonly status: TenantStatus;
  readonly timezone: string;
  readonly voiceMode: VoiceMode;
  readonly receptionistVoiceProfile: ReceptionistVoiceProfileId;
  // Canonical hours + contact info. The /p/:slug public profile
  // renders these directly, and the operator edits them on the
  // public-profile editor; storing them here means a hours change
  // shows up on the public page on the very next render — no
  // duplicated state to keep in sync.
  readonly hoursText: string;
  readonly contactEmail: string | null;
  readonly contactPhone: string | null;
  // Operator's chosen vertical archetype id (from
  // src/domain/vertical-catalog.ts). NULL until onboarding step 2
  // records it. Drives public-profile seeding + future surfaces
  // (receptionist tuning, analyst KPI defaults).
  readonly verticalId: string | null;
  // SaaS provisioning core: the three orthogonal lifecycle state machines.
  // effective_external_authority (src/domain/tenant-lifecycle.ts) composes
  // status + these three + the per-system F-008 gate.
  readonly provisioningState: ProvisioningState;
  readonly billingState: BillingState;
  readonly securityState: SecurityState;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

// Operator status. Mirror of the SQL CHECK constraint.
export type OperatorStatus = 'active' | 'invited' | 'suspended' | 'archived';

// Operator role within a tenant. Determines authority (which actions
// they may propose), visibility (which review-queue entries they see),
// and review-class escalation (apprentice-proposed actions queue at a
// higher class than the same action by a journeyman). Mirror of the
// SQL CHECK constraint on operators.role.
//
//   owner      — full authority. Proposes policies. Sees everything.
//   journeyman — independent technician. Proposes work actions; cannot
//                propose policy changes. Sees their own jobs +
//                operations queue.
//   apprentice — supervised technician. Proposed actions queue at a
//                higher review class. Visibility limited to their jobs.
//   bookkeeper — financial-operations only. Sees collections, invoices,
//                payment reconciliation. Not customer messages.
//   read_only  — view-only. Useful for outside accountants or
//                compliance reviewers.
export type OperatorRole = 'owner' | 'journeyman' | 'apprentice' | 'bookkeeper' | 'read_only';

// Skill profile shape. JSONB on the operators table. The Logistics
// agent reads it to score job-tech matches; the Scheduler reads it
// for capacity planning. NULL means "no constraints" (the operator
// takes any job, any time, any place — the v0 single-operator
// default).
export interface OperatorSkillProfile {
  readonly certifications?: readonly string[];
  readonly jobCategories?: readonly string[];
  readonly dailyCapacityHours?: number;
  readonly preferredWindows?: ReadonlyArray<{ start: string; end: string }>;
  readonly serviceRadiusMiles?: number;
}

export interface Operator {
  readonly id: OperatorId;
  readonly tenantId: TenantId;
  readonly email: string;
  readonly displayName: string;
  readonly status: OperatorStatus;
  readonly role: OperatorRole;
  readonly skillProfile: OperatorSkillProfile | null;
  readonly invitedBy: OperatorId | null;
  readonly invitedAt: Date | null;
  readonly joinedAt: Date | null;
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

// Onboarding step number, 1-8. Step semantics live in the migration
// (db/migrations/20260430065057_tenant_onboarding_state.sql) and the
// design doc (docs/onboarding-flow-design.md). The agent and the
// onboarding routes both treat this as the cursor: when an operator
// returns mid-flow, currentStep tells them where to pick up.
export type OnboardingStep = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

export const ONBOARDING_STEPS: readonly OnboardingStep[] = [1, 2, 3, 4, 5, 6, 7, 8] as const;

// Snapshot of one tenant's onboarding progress. step_data is intentionally
// schema-on-read JSON — the conversational flow shape evolves faster than
// migrations want to keep up with. Each step's shape is documented in the
// onboarder agent (src/agents/onboarder.ts, future slice).
export interface TenantOnboardingState {
  readonly id: string;
  readonly tenantId: TenantId;
  readonly currentStep: OnboardingStep;
  readonly stepData: Readonly<Record<string, unknown>>;
  readonly completedSteps: readonly OnboardingStep[];
  readonly completedAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}
