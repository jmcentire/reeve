# === Domain Types (src_domain_types) v1 ===
# Foundational domain type definitions for the Reeve system. Pure TypeScript types with no I/O or vendor SDK dependencies. Defines branded ID types (TenantId, OperatorId, CustomerId), entity interfaces (Tenant, Operator, Customer), contact information structures (CustomerPhone, CustomerEmail, CustomerAddress), and enumerated statuses mirroring SQL CHECK constraints. Includes onboarding state tracking types.

# Module invariants:
#   - ONBOARDING_STEPS is a readonly array containing [1, 2, 3, 4, 5, 6, 7, 8]
#   - TenantStatus values mirror SQL CHECK constraint: 'pending' | 'active' | 'suspended' | 'archived'
#   - OperatorStatus values mirror SQL CHECK constraint: 'active' | 'invited' | 'suspended' | 'archived'
#   - CustomerStatus values mirror SQL CHECK constraint: 'active' | 'archived' | 'merged'
#   - OperatorRole values mirror SQL CHECK constraint: 'owner' | 'journeyman' | 'apprentice' | 'bookkeeper' | 'read_only'
#   - VoiceMode values: 'voicemail' | 'live'
#   - OnboardingStep values are integers 1 through 8 inclusive
#   - All entity interfaces use readonly fields
#   - CustomerPhone.phoneE164 must be in E.164 format
#   - Brand type adds compile-time safety without runtime overhead via type assertion

class Brand:
    """Generic branded type that adds a compile-time brand to a base type T, preventing accidental mixing of semantically different values of the same underlying type."""
    pass

TenantId = primitive  # Branded string type representing a unique tenant identifier. Prevents accidental mixing with other string-based IDs.

OperatorId = primitive  # Branded string type representing a unique operator identifier. Prevents accidental mixing with other string-based IDs.

CustomerId = primitive  # Branded string type representing a unique customer identifier. Prevents accidental mixing with other string-based IDs.

class TenantStatus(Enum):
    """Tenant lifecycle status. Mirrors SQL CHECK constraint on tenants.status."""
    pending = "pending"
    active = "active"
    suspended = "suspended"
    archived = "archived"

class VoiceMode(Enum):
    """Inbound voice call handling policy. 'voicemail' uses TTS greeting + record + transcribe (Sprint 3c flow). 'live' uses open-ended greeting for more context capture; v0 still records/transcribes, real-time turn-taking via Telnyx AI Assistants in v0.1."""
    voicemail = "voicemail"
    live = "live"

class OperatorStatus(Enum):
    """Operator account status. Mirrors SQL CHECK constraint on operators.status."""
    active = "active"
    invited = "invited"
    suspended = "suspended"
    archived = "archived"

class OperatorRole(Enum):
    """Operator role within tenant. Determines authority (which actions they may propose), visibility (which review-queue entries they see), and review-class escalation. owner=full authority/visibility; journeyman=independent tech, proposes work actions; apprentice=supervised tech, higher review class; bookkeeper=financial ops only; read_only=view-only access. Mirrors SQL CHECK constraint on operators.role."""
    owner = "owner"
    journeyman = "journeyman"
    apprentice = "apprentice"
    bookkeeper = "bookkeeper"
    read_only = "read_only"

class CustomerStatus(Enum):
    """Customer lifecycle status. Mirrors SQL CHECK constraint on customers.status."""
    active = "active"
    archived = "archived"
    merged = "merged"

OnboardingStep = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8

class Tenant:
    """Core tenant entity representing an organization using the Reeve system."""
    id: TenantId                             # required, Unique tenant identifier
    name: string                             # required, Tenant organization name
    status: TenantStatus                     # required, Current lifecycle status
    timezone: string                         # required, Tenant timezone for scheduling and display
    voiceMode: VoiceMode                     # required, Inbound voice call handling policy
    createdAt: Date                          # required, Timestamp when tenant was created
    updatedAt: Date                          # required, Timestamp when tenant was last updated

class OperatorSkillProfile:
    """Operator skill and capacity profile stored as JSONB. Used by Logistics agent for job-tech matching and Scheduler for capacity planning. Null means no constraints (operator takes any job, any time, any place — v0 single-operator default)."""
    certifications: string[] = None          # optional, List of operator certifications
    jobCategories: string[] = None           # optional, Job categories operator can handle
    dailyCapacityHours: number = None        # optional, Daily work capacity in hours
    preferredWindows: Array<{start: string, end: string}> = None # optional, Preferred time windows for scheduling
    serviceRadiusMiles: number = None        # optional, Service area radius in miles

class Operator:
    """Operator (technician/staff member) within a tenant organization."""
    id: OperatorId                           # required, Unique operator identifier
    tenantId: TenantId                       # required, Tenant this operator belongs to
    email: string                            # required, Operator email address
    displayName: string                      # required, Human-readable operator name
    status: OperatorStatus                   # required, Current operator status
    role: OperatorRole                       # required, Operator role determining authority and visibility
    skillProfile: OperatorSkillProfile | null # required, Skill and capacity profile, null means no constraints
    invitedBy: OperatorId | null             # required, Operator who invited this operator, null if not invited
    invitedAt: Date | null                   # required, Timestamp when invitation was sent, null if not invited
    joinedAt: Date | null                    # required, Timestamp when operator accepted invitation, null if not yet joined
    createdAt: Date                          # required, Timestamp when operator record was created
    updatedAt: Date                          # required, Timestamp when operator record was last updated

class Customer:
    """Customer entity representing a client of the tenant organization."""
    id: CustomerId                           # required, Unique customer identifier
    tenantId: TenantId                       # required, Tenant this customer belongs to
    displayName: string | null               # required, Human-readable customer name, null if not set
    notes: string | null                     # required, Freeform notes about customer, null if empty
    status: CustomerStatus                   # required, Current customer status
    mergedIntoId: CustomerId | null          # required, Target customer ID if this customer was merged, null otherwise
    createdAt: Date                          # required, Timestamp when customer was created
    updatedAt: Date                          # required, Timestamp when customer was last updated

class CustomerPhone:
    """Customer phone number stored in E.164 format."""
    id: string                               # required, Unique phone record identifier
    tenantId: TenantId                       # required, Tenant this phone belongs to
    customerId: CustomerId                   # required, Customer this phone belongs to
    phoneE164: string                        # required, Phone number in E.164 format
    label: string | null                     # required, Optional label (e.g., 'mobile', 'home'), null if not set
    verifiedAt: Date | null                  # required, Timestamp when phone was verified, null if unverified
    createdAt: Date                          # required, Timestamp when phone record was created

class CustomerEmail:
    """Customer email address."""
    id: string                               # required, Unique email record identifier
    tenantId: TenantId                       # required, Tenant this email belongs to
    customerId: CustomerId                   # required, Customer this email belongs to
    email: string                            # required, Email address
    label: string | null                     # required, Optional label (e.g., 'work', 'personal'), null if not set
    verifiedAt: Date | null                  # required, Timestamp when email was verified, null if unverified
    createdAt: Date                          # required, Timestamp when email record was created

class CustomerAddress:
    """Customer physical address with optional geocoding."""
    id: string                               # required, Unique address record identifier
    tenantId: TenantId                       # required, Tenant this address belongs to
    customerId: CustomerId                   # required, Customer this address belongs to
    line1: string                            # required, Address line 1 (street address)
    line2: string | null                     # required, Address line 2 (apt/suite), null if not applicable
    city: string                             # required, City name
    region: string                           # required, State/province/region
    postalCode: string                       # required, Postal/ZIP code
    country: string                          # required, Country code or name
    label: string | null                     # required, Optional label (e.g., 'home', 'business'), null if not set
    geoLat: number | null                    # required, Geocoded latitude, null if not geocoded
    geoLng: number | null                    # required, Geocoded longitude, null if not geocoded
    createdAt: Date                          # required, Timestamp when address record was created

class TenantOnboardingState:
    """Snapshot of tenant onboarding progress. stepData is schema-on-read JSON that evolves faster than migrations; shape documented per-step in src/agents/onboarder.ts (future slice)."""
    id: string                               # required, Unique onboarding state record identifier
    tenantId: TenantId                       # required, Tenant this onboarding state belongs to
    currentStep: OnboardingStep              # required, Current step in onboarding flow (1-8), cursor for resuming mid-flow
    stepData: Record<string, unknown>        # required, Schema-on-read JSON storing step-specific data
    completedSteps: OnboardingStep[]         # required, List of steps already completed
    completedAt: Date | null                 # required, Timestamp when all onboarding steps completed, null if in progress
    createdAt: Date                          # required, Timestamp when onboarding state was created
    updatedAt: Date                          # required, Timestamp when onboarding state was last updated

def tenantId(
    s: string,
) -> TenantId:
    """
    Casts a plain string to a branded TenantId type. Performs no validation or transformation, only type assertion.

    Postconditions:
      - Returns input string cast to TenantId branded type

    Side effects: none
    Idempotent: yes
    """
    ...

def operatorId(
    s: string,
) -> OperatorId:
    """
    Casts a plain string to a branded OperatorId type. Performs no validation or transformation, only type assertion.

    Postconditions:
      - Returns input string cast to OperatorId branded type

    Side effects: none
    Idempotent: yes
    """
    ...

def customerId(
    s: string,
) -> CustomerId:
    """
    Casts a plain string to a branded CustomerId type. Performs no validation or transformation, only type assertion.

    Postconditions:
      - Returns input string cast to CustomerId branded type

    Side effects: none
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['Brand', 'TenantStatus', 'VoiceMode', 'OperatorStatus', 'OperatorRole', 'CustomerStatus', 'OnboardingStep', 'Tenant', 'OperatorSkillProfile', 'Operator', 'Customer', 'CustomerPhone', 'CustomerEmail', 'CustomerAddress', 'TenantOnboardingState', 'tenantId', 'operatorId', 'customerId']
