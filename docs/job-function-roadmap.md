# Job-Function Roadmap

Status: design document. The structured map of which job functions Reeve ships in core vs. defers to plugins vs. doesn't address at all. The build-plan (sprint-deliverables.md) is the operational layer; this is the strategic layer beneath it.

The honest framing: Reeve cannot do everything a small service business needs. We've already chosen to be narrow. This doc names the choices in writing so the next time someone says "shouldn't Reeve handle X?" we can point at a paragraph that either justifies or revisits the decision.

## How to read this

A small service business — the 1-3 person shop running a plumbing, mobile-mechanic, HVAC, electrician, dog-grooming, appliance-repair, or similar operation — has roughly ten job functions that consume operator time. Each function gets one section below. Each section answers four questions:

1. **What it is**, in concrete terms (not abstract).
2. **Current Reeve coverage**, honestly — done, partial, or absent.
3. **Where it ships** — Sprint X for built-in capability, plugin marketplace, or out of scope entirely.
4. **Why** — the principle that drives the decision.

After the function-by-function map, there's an "Implications" section that pulls out the structural patterns and a section on Marketing specifically because it doesn't fit the generic shape.

## The ten functions

### 1. Receptionist

**What it is.** Answer inbound calls, texts, and emails from customers. Triage ("are you in my area?", "what do you charge?", "can you come tomorrow?") and route ("this is an emergency", "this is a quote request", "this is a follow-up"). Most of the function is FAQ at scale: the same fifteen questions twenty times a day.

**Current coverage.** Done in v0. Sprint 3 (telephony adapter + inbound), Sprint 4 (email + cross-channel dedup), Sprint 5 (agent loop + hypervisor), Sprint 5e (deferred — additional roles after Phase 1 traffic stabilizes).

**Where it ships.** Built-in. The Receptionist role is core; without it Reeve isn't Reeve.

**Why.** The original product hypothesis. If we don't do this well, nothing else matters.

### 2. Scheduler

**What it is.** Calendar management — finding open slots, booking, rescheduling, cancellation. For multi-tech operations, also routing (which tech goes to which job) and packing (fitting more jobs into a day without overlap or double-booking).

**Current coverage.** Partial. The hypervisor knows about `book_appointment` and `reschedule_appointment` action types. The actual Scheduler agent role is deferred to Sprint 5e because Phase 1 with one design partner doesn't yet need automated scheduling — the operator handles it manually for the first 30 days, and Reeve learns from those decisions.

**Where it ships.** Built-in for single-tech (Sprint 5e). Multi-tech routing + skill-job matching becomes its own substantial body of work in v0.5+ (see [`fd15270b2d85`](kindex) on TalentSync/Ascend cross-pollination — the matching math is borrowed, not imported).

**Why.** Calendar is the operator's most-touched interface. Reeve has to be there, and getting it right requires knowing the operator's routing preferences, which is exactly what Phase 1 review captures.

### 3. Pricing / quoting

**What it is.** Generating quotes, maintaining a price book, advising customers on pricing for unfamiliar work. For repeat operations (a water-heater install) the price is consistent; for one-offs (a complex unclog with corroded pipes) it requires judgment.

**Current coverage.** Sprint 7 has the pricing-bootstrap agent that scrapes the operator's website and proposes a structured pricing model. Hypervisor classifies `send_quote` actions, escalates large quotes to sensitive review class. The pricing-floor and refund-cap policy rules (from sprint-3-cleanup era) gate quote behavior at the action layer.

**Where it ships.** Built-in. Sprint 5e brings the full Pricing role; quote drafting is a routine reply behavior the Receptionist already does for known prices.

**Why.** Pricing is high-leverage and deeply learnable. The apprentice (v0.5) studies what the operator approves vs. edits and converges to the operator's pricing intuition.

### 4. Collections / billing

**What it is.** Drafting invoices from completed jobs, sending them, reconciling payments, following up on unpaid invoices, escalating to firmer language when needed. For most service businesses this is the single most-undone task because operators hate doing it.

**Current coverage.** Partial. Sprint 7 covers the import side (QuickBooks customer + invoice import for context). The actual "draft an invoice from a completed job" + "follow up on unpaid" loop is Sprint 5e. Stripe Connect integration is in place at the platform level (operator is merchant of record).

**Where it ships.** Built-in. Sprint 5e for the draft-invoice + follow-up loop. Sprint 7's importer informs the apprentice about historical pricing patterns and customer payment behavior.

**Why.** Operators consistently rate this as their most-undone task; the value-per-hour Reeve unlocks here is exceptional. Also: it's where Reeve meaningfully changes the operator's cash flow within the first 60 days, which is the right shape of value to lead with for design partner persuasion.

### 5. Marketing

**What it is.** Lead capture (someone fills out a form on the website; someone calls but doesn't book), follow-up sequences (re-engaging customers six months after their last service), review solicitation (asking happy customers to leave a Google review), referral programs.

**Current coverage.** Absent. Marketing is *not* what we're building.

**Where it ships.** Mostly out of scope; partially through plugins.

**Why this is the hardest call.** Marketing is the function operators most often ask for, and also the function with the highest skill ceiling. "Send a follow-up" is easy; "send the *right* follow-up to the right customer with the right offer" is a craft that varies enormously by vertical, market, and operator preference. We can do shallow marketing badly (and we'd be a worse competitor than ConvertKit or Klaviyo at it), or we can do deep marketing well, which is its own product. Neither is right for v0 or v0.5.

The plugin path: a "follow-up sequence" plugin built by someone who actually knows direct-response marketing for service businesses, scoped to Tier 1, that proposes follow-up actions through Reeve's normal action pipeline. That's how we eat marketing without becoming a marketing platform.

What we do *not* defer to plugins: the *hooks* marketing needs — customer history, last-service date, payment history, communication preferences. Those live in core and are exposed through projections to plugins. The marketing logic itself is plugin territory; the data substrate is ours.

### 6. Dispatch / operations / ETA management

**What it is.** Real-time job-status updates. "I'm 30 minutes out," "running late, will be there in 45," "job complete, invoice on its way," "tech needs to come back tomorrow for a part." For multi-tech operations, also: deciding which tech to dispatch to which job, swapping when someone's running late, handling emergencies that displace scheduled jobs.

**Current coverage.** Absent. None of this exists.

**Where it ships.** Built-in for single-tech ETA texts (light feature, ships when the design partner asks). Multi-tech dispatch is the Logistics role from earlier conversation — substantial work, Sprint 5e+ or later. Could borrow heavily from TalentSync's stable-matching shape (intra-tenant version of the same math).

**Why.** ETA texts are a significant customer-experience win and trivially easy to build (a template + a calendar trigger). Multi-tech dispatch is real engineering — a constraint-satisfaction problem with capacity, skill, and time-window constraints — but it's the kind of work where Reeve's hypervisor + audit makes the difference between "the agent dispatched the wrong tech" being a disaster and being a learnable correction.

### 7. Procurement

**What it is.** Parts ordering, supplier coordination, inventory restocking. The plumber discovers mid-job they need a specific fitting; they call the supply house; they pick it up; they keep notes on what was used. For multi-tech operations this expands into stocking trucks, managing a warehouse, coordinating supplier accounts.

**Current coverage.** Absent.

**Where it ships.** Plugin territory.

**Why.** Procurement is intensely vertical-specific. A plumber's supplier relationships look nothing like a dog groomer's. Reeve cannot ship every supplier integration, and even within a vertical, "which supplier does this operator use" is per-tenant. The right shape is a per-vertical plugin that handles the supplier integration; Reeve's role is to surface "this customer's job needed parts" as an event the plugin consumes, and to record the procurement action in the audit log.

### 8. Documentation / record-keeping

**What it is.** Job notes, photo capture (before/after, damage, parts used), customer history (what we did last time, what we recommended for next time), warranty tracking, compliance records (for verticals where they matter — HVAC refrigerant logs, electrician permit records).

**Current coverage.** Partial. The events table is the audit chain; messages and conversations are persisted; voicemail recordings are stored in R2. Operator-friendly access to this history (a "show me everything we know about this customer" view) is partly in the customer-profile UI and partly absent.

**Where it ships.** Built-in. The data substrate is already there; it's a UI and projection layer that needs polish. Operator-facing customer profile gets attention in the onboarding flow + UI polish work.

**Why.** This is where Reeve's append-only event log earns its keep with operators. A small business that's been operating for ten years has the same customer in their head ("Mrs. Henderson on Maple, the one with the ancient compressor") but not in any system. Reeve's events table can give them that memory in machine-readable form, and that's a defensible, sticky value prop.

### 9. HR / staff coordination

**What it is.** Onboarding new staff, time tracking, payroll coordination, scheduling time off. Only relevant when the operation has staff beyond the operator.

**Current coverage.** Absent.

**Where it ships.** Plugin territory; very late if at all.

**Why.** Most v0 operators are solo or 2-3 person shops where HR is a phone call to the spouse. The functions that scale at 5+ people (real time tracking, payroll integration, leave management) are well-served by Gusto, Rippling, QuickBooks Payroll. Reeve's natural play is *integration*: push job-hours into Gusto, pull pay-period summaries into operator KPIs. That's a Tier 1 plugin shape, not core.

The multi-user model Reeve does need (master/journeyman/apprentice with skill-routing) is captured separately in the kindex watch on multi-user-per-tenant. That's adjacent to but distinct from HR.

### 10. Compliance / regulatory

**What it is.** Permit tracking, license renewals, vertical-specific reporting (HIPAA for medical, refrigerant logs for HVAC, food-safety records for caterers, fiduciary disclosures for financial services), audit trail when regulators come asking.

**Current coverage.** The infrastructure (per-tenant audit log, event immutability, RLS) is in place. Specific compliance behaviors are absent.

**Where it ships.** Plugin territory, by design. See `docs/marketplace-threat-model.md` for the full framing.

**Why.** Reeve cannot ship every regulation in core without becoming a regulatory-engineering company. The threat model document captures this in detail; the short version is that compliance plugins built by domain experts (HIPAA-compliance-LLC builds a HIPAA plugin, not Reeve) are the only way to cover the long tail of vertical regulations without bloating core. Tier-2 plugins with SOC 2 attestation handle the regulated workloads; Reeve's hypervisor + audit make the platform safer than typical SaaS plugin marketplaces because misbehavior is bounded by the same gate that bounds the agent itself.

## Implications

The pattern across the ten functions: **Reeve does the inbox-to-invoice loop in core, exposes data substrate plugins can extend, and refuses to compete with specialty platforms.**

### What's in core

Receptionist, Scheduler, Pricing, Collections, Documentation. Roughly: "everything between a customer reaching out and the invoice getting paid." This is the loop that produces revenue, and the loop where the operator most needs help.

### What's plugin territory

Marketing (the logic; we provide the data substrate), Procurement (per-vertical supplier integration), Compliance (every regulated vertical), HR-as-integration (Gusto/Rippling sync). These are functions where (a) the right answer is intensely vertical-specific, or (b) specialty platforms already exist that we'd be bad at competing with, or (c) regulatory complexity makes core development unsustainable.

### What's out of scope

HR-as-product (Reeve will not become Gusto), Lead generation (Reeve will not become a marketing platform), Inventory beyond simple lists (Reeve will not become a warehouse management system).

### The architectural consequence

The "core does the loop, plugins do the verticals" decomposition validates the marketplace design. Plugins are not a side feature; they're how Reeve scales across verticals without becoming a vertical-specific product. The Vision page's claim about "vertical-agnostic core + extension surface for vertical complexity" is the engineering-strategic justification for the marketplace, not just a marketing position.

## Cross-vertical observations

A few observations that hold across all ten functions, worth naming in writing:

- **The functions interlock.** The Receptionist hands off to the Scheduler; the Scheduler hands off to Dispatch; Dispatch produces a completed job that flows to Documentation and then to Collections. Reeve's append-only event log is the substrate that lets these handoffs happen without integration glue. Plugins reading projections of the same event log inherit this for free.
- **Trust progression is per-function.** The operator can be in Phase 3 (autonomous on routine) for FAQ replies and still in Phase 1 (full review) for refunds. This is already how the hypervisor works; making it visible to the operator (a phase-state-per-action-class dashboard) is part of the operator UI polish.
- **The apprentice learns differently per function.** Pricing is highly learnable (the operator's preferences are consistent and the corrections are specific). Marketing is learnable but the signal-to-noise is bad. Compliance is barely learnable — the right answer is dictated by the regulation, not by operator preference. Per-function apprentice training rates differ; the build-plan should reflect this.

## Decisions

Resolved 2026-04-29. Each lands in a downstream task so the build plan reflects the call.

1. **Marketing is plugin territory; data-substrate projections are core.** Reeve commits to exposing the projections marketing plugins need (customer history, last-service date, communication preferences) as part of v0.5. The marketing logic itself ships through the marketplace. Channel-specific plugins (SMS follow-up sequences, Google-review solicitation, post-job NPS) are the natural shape — one plugin per channel, each scoped narrow.

2. **Multi-tech ships sooner than later — explicit v0.5 deliverable.** The master/journeyman/apprentice multi-user model lands in v0.5, not v0.5+. Auth + skill profile + per-user capacity + role-scoped review queue + skill-job routing all come together. The kindex watch on multi-user (`f2c639d66a1f`) gets a build task, not a deferred-watch.

3. **Logistics and Scheduler are two roles.** Scheduler is the planning role pulling from multiple sources (calendar, labor availability, customer availability, parts availability) to *plan* the work. Logistics is the operational role *executing* the plan and adapting in real time as jobs run long, customers cancel, or emergencies displace. Shared state, different lifecycle phases, different decision cadence. Both ship in v0.5 alongside multi-tech.

4. **Documentation UI gets serious investment pre-launch.** "Slick, easy to understand, maximal capability through minimal effort." Customer-history view is a meaningful UI sprint of its own; it's the demo moment that proves Reeve's append-only event log is operator-legible memory, not just an audit chain.

5. **Reeve seeds the marketplace with a few first-party plugins.** When the marketplace opens, Reeve builds 2–4 reference plugins (likely a HIPAA compliance plugin, a Google-review solicitation plugin, a Gusto payroll integration) to validate the SDK contract end-to-end and give external authors copy-able examples. Tier 1 seeds; Tier 2 plugins remain external-only.
