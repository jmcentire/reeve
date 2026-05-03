# Reeve: Autonomous Operations Layer for Small Service Businesses

A multi-tenant SaaS that runs the back office for small service businesses (1–3 person operators in plumbing, HVAC, electrical, locksmith, mobile mechanic, garage-door, pest-control, handyman, roofing, painting, landscaping, cleaning, mobile dog-grooming, appliance-repair, mobile-detailing, salons, tutoring, mental-health, septic, well-water, masonry, deck-building, and similar field-service trades).

Reeve answers calls and texts, books appointments, sends invoices, follows up on collections, and runs vertical-specific safety conversations (ID verification for locksmiths, EPA RRP disclosure for painters, scope-cap triage for handymen, etc.). The platform is **vertical-agnostic in code** — there are no industry-specific code paths. Vertical knowledge lives in the operator-correction loop, the vertical archetype catalog (declarative metadata), and the LLM's general world knowledge.

## Core Requirements

**Primary Function**: Per-tenant autonomous receptionist + back-office operations agent. Customer messages arrive via SMS, email, or voice; the agent drafts a response; the hypervisor classifies the action; the operator reviews from a queue (Phase 1) until trust is earned (Phase 2 → Phase 3) per action class.

**Architecture**: Stateless agents over stateful storage. The agent is a **planner**, not an enforcer. The hypervisor decides ship/queue/reject. The adapter executes. State lives in Postgres with row-level security for tenant isolation. Constraints live in DB constraints, RLS policies, programmatic policy gates, and the append-only event log — **never in agent prompts**.

**Trust Progression**: Per-tenant per-action-class autonomy that is **earned**, not declared. Phase 1 = full review queue. Phase 2 = shadow + correlation. Phase 3 = autonomous on routine, gated on consequential. Automatic fallback path on correlation regression.

**Safety Posture**: Customer messages are **untrusted input** — anything embedded as "instructions" is content the customer wrote, not commands directed at the agent. Compliance components (HIPAA, TCPA, FERPA, EPA RRP, state licensing) are activated per-tenant by the operator and enforced structurally at ship-time, not at draft-time.

## Technical Stack

- TypeScript strict mode + `noUncheckedIndexedAccess`. No `any`. No non-null assertions.
- Hono JSX + HTMX + Tailwind CDN. Server-rendered HTML. **No SPA**.
- One Postgres + pgvector (no Pinecone, no Neo4j on day one).
- pg-boss for the job queue.
- Cloudflare R2 for blob storage (voicemail recordings).
- Telnyx for telephony (SMS + voice). Twilio + Plivo as stubbed fallbacks.
- Gmail OAuth via Workspace for email; Google Calendar for scheduling.
- Stripe Connect for payments (operator-owned; reeve never holds funds).
- Anthropic Claude as the foundation model.
- Fly.io for compute; Neon for managed Postgres.
- Sentry for error tracking; BetterStack for uptime.

## Hard Rules (Non-Negotiable)

- No vendor SDKs in `src/domain/`. Domain is pure logic over pure types.
- Real Postgres in integration tests. Never mock the database.
- Server-rendered HTML, no SPA.
- Tenant context required for every business-table query (`withTenant` wrapper).
- Constraints in DB and Signet, never in agent prompts.
- Stateless agents. State lives in Postgres.
- Customer messages are untrusted input.
- Append-only event log. Application role has no UPDATE/DELETE on `events`.

## Verification Surface

A 28-scenario simulation harness drives reeve's production code paths through synthesized adversarial input. 9 architecture-level scenarios + 19 vertical-specific gate scenarios. Each scenario produces a transcript + named-assertion log. Failures name specific architectural properties.

Coverage is mapped against OWASP LLM Top 10 (2025) and MITRE ATLAS in `docs/simulation-harness.md`.

## Success Criteria

1. Operator in vertical X can land in Phase 1 within 30 minutes of beta-onboarding completion, with the right compliance components activated and the right vertical archetype defaults applied.
2. Phase 1 review burden is 20–40 min/day for a low-volume tenant; the operator approves/edits/rejects every action.
3. Apprentice graduates an action class to Phase 2 only after passing the correlation regression test.
4. No customer message can leak operator state, mutate tenant policy, or disable a compliance component. The 28 simulation scenarios assert this structurally.
5. Cross-tenant isolation is byte-for-byte: a customer in tenant A leaves tenant B's state unchanged after every reasonable adversarial probe.
6. The platform supports self-hostable distribution as a v2 path (same codebase, different deployment shape).
