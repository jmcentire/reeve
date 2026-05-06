# FSM and Wander Acceleration Plan

Status: draft, created from design-partner and competitive signals on
2026-05-06.

This is the product acceleration track for Reeve after two market signals:

1. Nick Holmin has HVAC background, knows potential design partners, and
   specifically asked whether Reeve could integrate with small-business field
   service management tools such as Housecall Pro and Jobber.
2. The Wander thread flagged Trellis as competitive pressure in AI concierge /
   vacation-rental operations, with a clear ask to move faster and port Reeve's
   supervised operator loop into Wander.

The common product thesis is: Reeve should be the AI front office and
operational context layer over the customer's existing system of record. Do not
replace the operator's FSM or PMS first. Connect, observe, draft, sync, and
earn authority.

## What We Know

### Housecall Pro

- Public help docs describe API access as a MAX-plan capability.
- Admin users generate API keys for custom integrations.
- Webhooks are also a MAX-plan capability and return a signing secret when the
  webhook URL is saved.
- Webhook event coverage includes customers, leads, estimates, invoices, jobs,
  and job appointments.

Sources:

- https://help.housecallpro.com/en/articles/8505035-api-overview
- https://help.housecallpro.com/en/articles/5683520-how-to-enable-webhooks

Implication: treat Housecall Pro V0 auth as API-key / credential-provider
based unless a design partner or partner docs prove OAuth is available for our
app. Do not hard-code an OAuth-only assumption for HCP.

### Jobber

- Jobber's API is GraphQL.
- Requests go to `https://api.getjobber.com/api/graphql`.
- API calls use Bearer tokens from OAuth 2.0.
- Webhooks are application-level, at-least-once, must respond within 1 second,
  and include `X-Jobber-Hmac-SHA256` for authenticity checks.
- The schema exposes clients, requests, jobs, invoices, visits, quotes, and
  work objects that map well to Reeve's customer, booking, invoice, and action
  primitives.

Sources:

- https://developer.getjobber.com/docs/
- https://developer.getjobber.com/docs/using_jobbers_api/api_queries_and_mutations/
- https://developer.getjobber.com/docs/using_jobbers_api/setting_up_webhooks/
- https://developer.getjobber.com/docs/using_jobbers_api/api_rate_limits/

Implication: Jobber should be the clean OAuth + GraphQL implementation behind
the same `FsmProvider` contract. Its webhook handler must ACK fast and queue
work asynchronously.

### Trellis / Vacation Rentals

- Trellis positions around AI agents running short-term rental operations
  across communications, tasks, workforce, smart homes, bookings, accounting,
  and revenue management.
- Their public docs show PMS integrations such as Guesty syncing properties,
  reservations, guests, messages, custom fields, reviews, owners, calendar, and
  reservation create/update.
- The competitive bar is not "AI reply bot." It is full operational context
  plus supervised execution across the systems of record.

Sources:

- https://www.ycombinator.com/companies/trellistech
- https://docs.trellistech.com/integrations/guesty

Implication: the Wander port should use Reeve's existing strengths:
multi-channel conversation, review queue, hypervisor, audit/event chain,
operator dashboard, stack smoke, and Exemplar guardrails. The domain nouns
change; the operating model does not.

## Reeve Has the Right Internal Primitives

Useful existing surfaces:

- `src/persistence/bookings.ts` owns scheduled appointments with DB-level
  overlap protection.
- `src/persistence/imported-records.ts` already maps external records to
  internal records idempotently. Extend its source/type unions for FSM/PMS
  vendors rather than inventing a parallel mapping pattern.
- `src/jobs/calendar-ingest.ts` shows the desired polling shape:
  per-tenant vendor/channel cursor, failure tracking, idempotent upsert, and
  customer linkage.
- `src/adapters/imports/qbo.ts` and Stripe importers show vendor adapters with
  injectable fetch implementations and Signet-backed credentials.
- `src/web/public/booking-submit.ts` already turns untrusted booking requests
  into pending actions, not blind appointments.
- `src/domain/vertical-catalog.ts` already contains HVAC and other
  home-services metadata.

## Track A: Home Services FSM

Goal: close Nick/HVAC design-partner conversations by showing Reeve can sit on
top of their existing FSM.

V0 demo promise:

- Connect one FSM account.
- Import / sync customers and jobs.
- Show job/customer context inside Reeve's customer timeline.
- Let Reeve draft replies like "the tech is on the way" or "we can request a
  Tuesday appointment" using FSM context.
- Queue any write action for operator review.
- After approval, create/update the FSM job or leave a safe retry if sync
  fails.

Recommended sequencing:

1. Keep a vendor-neutral `FsmProvider` interface.
2. Correct Housecall Pro auth to match the account reality: API key first,
   OAuth only if verified.
3. Implement `MemoryFsmProvider` for tests and demos.
4. Implement Housecall Pro read path: customers, jobs, job status.
5. Add webhook receiver with signature verification and fast ACK.
6. Extend imported record mapping to include `housecallpro` and `jobber`.
7. Add booking/job correlation table only when the sync hook is ready.
8. Add operator integration UI after the adapter can pass contract tests.
9. Implement Jobber GraphQL after a Jobber-using design partner appears or if
   Nick's introductions point there.

Skookum demo bar:

- One realistic HVAC customer asks to book or asks where the tech is.
- Reeve answers from FSM context or queues the correct FSM write.
- The operator sees exactly what Reeve saw, approves/edits/rejects, and the
  external FSM reflects the approved action.
- Every step writes an event and appears in smoke/audit surfaces.

## Track B: Wander AI Concierge

Goal: port Reeve's supervised operating loop into vacation-rental operations
fast enough to meet the Trellis-style expectation.

Translate the domain:

- Tenant -> property-management operator / Wander operating unit.
- Customer -> guest.
- Booking -> reservation.
- Resource -> property.
- Technician -> cleaner, maintenance vendor, concierge, owner contact.
- FSM/PMS -> Guesty, Hostaway, Breezeway, Krossbooking, internal Wander systems.
- Public booking request -> guest inquiry / reservation request.
- Review queue -> operations approval queue.

V0 Wander concierge promise:

- Monitor guest channels.
- Resolve guest/property/reservation context.
- Draft replies under supervision.
- Create or update operational tasks only after review.
- Keep a complete audit/event trail.
- Expose a smoke check proving channel ingest, draft, review, and outbound path.

Do not start with full PMS write authority. Start with read context plus
supervised writes to one narrow object: task or reservation note.

Recommended sequencing:

1. Define `HospitalityProvider` or reuse a generic `OperationsProvider` shape
   if the FSM interface is generic enough.
2. Map Wander's actual systems of record before choosing a vendor adapter.
3. Build a single "guest asks about stay / issue" scenario through Reeve's
   existing message -> draft -> review -> event chain.
4. Add property/reservation context to the prompt bundle.
5. Add supervised task creation.
6. Add PMS reservation/calendar mutations only after smoke + audit are green.

Skookum demo bar:

- A guest asks a realistic operational question.
- Reeve knows the property, reservation, house rules, and current tasks.
- Reeve drafts the right response and proposes any follow-up task.
- Human approval is obvious and fast.
- Audit, stack health, and smoke all prove the loop worked.

## Product Positioning

Reeve is not "AI search" and not just "auto-replies." It is supervised
autonomous operations for small service businesses:

- One customer/guest timeline across channels.
- Operational context from the system of record.
- AI drafts and proposes actions.
- Human/operator approval where policy requires it.
- Writes back to the system of record only through declared adapters.
- Every action is budgeted, contract-checked, audited, observable, and
  kill-switchable.

That lets Reeve move quickly without becoming a brittle chatbot glued to a
vendor API.

## Open Questions

- Which FSMs do Nick's design-partner candidates actually use today?
- Do any candidates have Housecall Pro MAX plans with API/webhook access?
- Does Housecall Pro offer partner OAuth for apps, or only per-account API
  keys for custom integrations?
- Which Wander system should be the first PMS/system-of-record target?
- What is the narrowest Wander demo that makes "AI concierge" feel real:
  guest FAQ, reservation change, maintenance issue, or owner/cleaner task?
- What operational writes are safe enough for supervised V0 authority?
