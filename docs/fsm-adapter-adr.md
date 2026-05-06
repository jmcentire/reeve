# ADR: Field Service Management adapter

**Status:** v0 building. Triggered by Nick Holmin's HVAC design-partner
ask: "would be cool if it integrated with a small business FSM" with
Housecall Pro and Jobber as the named tools.

## Context

Reeve's service-business tenants run their actual operational backbone
on a Field Service Management (FSM) tool — work orders, dispatch,
technician routing, estimates, invoicing. The dominant SMB choices:

- **Housecall Pro** — public help docs currently describe MAX-plan API-key access; partner OAuth is unverified; HVAC, plumbing, cleaning, locksmiths
- **Jobber** — GraphQL + OAuth 2.0; HVAC, landscaping, electrical
- **ServiceTitan** — bigger-shop incumbent; OAuth + REST
- **FieldEdge / Service Fusion / others** — long tail

Reeve is the conversational AI layer (drafts replies, books, gates).
The FSM is the operational system of record. They compose:

```
Customer text → Reeve receptionist → Reeve booking → FSM job
Customer text "where's tech?" → Reeve queries FSM → answers
Tech updates FSM → webhook → Reeve conversation context
Customer reschedule → Reeve updates FSM → tech sees new time
```

## Decision

**Build a single `FsmProvider` interface in `src/adapters/fsm/` with
per-vendor implementations.** Mirror the pattern used for telephony
(Telnyx + Twilio + Plivo) and email (Gmail + Resend).

V0 scope:
- `FsmProvider` interface + canonical types (Job, FsmCustomer, JobStatus)
- `HousecallProAdapter` — primary implementation; demo-bait for Nick
- `JobberAdapter` — stubbed implementation that confirms the interface
  fits both. Real impl when a Jobber-using tenant lands.
- Housecall Pro credential provider. API-key first unless partner docs or a
  design-partner account proves OAuth is available for third-party apps.
- Webhook route `/webhooks/housecallpro` for inbound updates
- Per-tenant credential storage in Signet vault
- Booking → Job sync hook in the existing booking pipeline (additive;
  if FSM not connected, booking still works)
- Scheduler agent gets FSM tools when an FSM is connected to the tenant

V0 NOT in scope:
- Estimates / quotes — Reeve doesn't draft pricing; QuickBooks adapter
  handles that flow.
- Tech routing / dispatch — that's HCP's job; Reeve is read-only on
  scheduling, write-only on customer-facing actions.
- Multi-FSM-per-tenant — one FSM connection per tenant in v0.

## Architecture

```
src/adapters/fsm/
├── interface.ts        FsmProvider, common types, errors
├── housecallpro.ts     HCP impl (REST)
├── jobber.ts           Jobber impl (GraphQL) — stub in v0
└── stub.ts             test/dev memory impl

src/adapters/oauth/
└── housecallpro.ts     provisional OAuth provider; do not wire until HCP
                        partner docs/account access verifies OAuth endpoints

src/web/webhooks/
└── housecallpro.ts     inbound webhook handler (verify + dispatch)

src/agents/tools/
└── fsm-tools.ts        scheduler/logistics agent tool wrappers
                        (only included when FSM is connected to tenant)

src/persistence/
└── fsm-jobs.ts         Reeve-side tracking: external_job_id <-> booking_id
```

## Why one interface for both

HCP and Jobber differ in protocol (REST vs GraphQL) and in some
domain shape (Jobber separates Request/Quote/Job; HCP merges into
Jobs with statuses). The interface SHOULD reduce both to the same
Reeve-facing operations (createJob, getJob, listJobs, updateJob,
cancelJob, listCustomers, createCustomer).

If a particular vendor has a feature Reeve needs that doesn't fit the
common interface (Jobber's quote workflow, HCP's mobile tech ETA), it
goes in vendor-specific extensions; the common interface keeps the
80% case clean.

## Customer correlation

Reeve has its own `customers` table (per-tenant). FSM has its own
customer database. The mapping lives in `fsm_customers`:

```sql
CREATE TABLE fsm_customers (
  reeve_customer_id   uuid REFERENCES customers(customer_id),
  tenant_id           uuid NOT NULL,
  fsm_provider        text NOT NULL,    -- 'housecallpro', 'jobber'
  fsm_customer_id     text NOT NULL,
  last_synced_at      timestamptz,
  PRIMARY KEY (tenant_id, fsm_provider, fsm_customer_id)
);
```

When Reeve creates a customer via inbound message and then needs to
dispatch a tech, it looks up `fsm_customers` to find the matching FSM
customer; if missing, creates one in the FSM via createCustomer().

## Booking sync

When Reeve creates a booking (current `bookings` table), an additive
hook fires fsm-sync if the tenant has an FSM connected. Failure to
sync does NOT fail the booking — it logs a warn and queues a retry
via pg-boss. The booking is the source of truth in Reeve; FSM is a
projection.

`fsm_jobs` correlation table:

```sql
CREATE TABLE fsm_jobs (
  reeve_booking_id   uuid REFERENCES bookings(booking_id),
  tenant_id          uuid NOT NULL,
  fsm_provider       text NOT NULL,
  fsm_job_id         text NOT NULL,
  last_synced_at     timestamptz,
  sync_status        text NOT NULL CHECK (sync_status IN ('pending', 'synced', 'failed', 'reconciled')),
  PRIMARY KEY (tenant_id, fsm_provider, fsm_job_id)
);
```

## Webhook flow

HCP fires webhooks on job.created, job.updated, job.completed, etc.
Reeve verifies the signature, finds the matching reeve_booking via
`fsm_jobs`, updates the booking's status, and emits an event:

```
event_type = 'fsm.job_updated'
actor = 'housecallpro'
correlation_id = booking_id
payload = { fsm_event_type, fsm_status, ... }
```

If a customer asks "is the tech on the way?" Reeve queries the
events table for the latest fsm_status of the booking instead of
hitting HCP per request.

## Sequencing

1. **Now (this commit)**: ADR + interface + types + provisional HCP
   adapter skeleton + Jobber stub + webhook scaffold + correlation
   tables. NOT wired into agent runtime yet — credential flow + tool
   integration in slice 2.
2. **Slice 2**: verify Housecall Pro auth against a real MAX-plan or partner
   account before building operator UI. If the surface is API-key based,
   store the operator-provided key in Signet and register webhooks. If HCP
   confirms partner OAuth, wire the OAuth provider then.
3. **Slice 3**: Booking → Job sync hook in `src/persistence/bookings.ts`.
   Webhook handler updates booking status. Scheduler agent gets fsm
   tools when tenant has connected FSM.
4. **Slice 4**: Demo to Nick. If he or his network closes as design
   partners, prioritize the Jobber impl + any vertical-specific work.

## Why we're shipping speculatively

Per sim's distinction (corrected version):
- Speculative INFRASTRUCTURE (Tessera, Vigil, Chronicler) is NOT
  speculative — it's defense-in-depth seatbelt; you build before
  the crash.
- Speculative PRODUCT FEATURES (FSM integration with no requesting
  user) IS speculative — feature creep.

Nick changes the second case. He's a named user with an HVAC
background and a network of potential design partners; the integration
is what closes him as the lottery ticket. Building speculatively here
is "$10 lottery ticket" not "Tessera-level infrastructure."
