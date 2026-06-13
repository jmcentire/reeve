# Reeve Settled Bounded Artifact Plan

**Status:** settled for the next work cycle  
**Date:** 2026-06-13  
**Owner:** Jeremy McEntire  
**Scope:** one supervised design-partner tenant, one workflow, one bounded operational proof

## Decision

Reeve is not being treated as a broad SaaS build or a feature-parity attempt against Jobber, Housecall Pro, Podium, ServiceTitan, Birdeye, or AI voice vendors.

Reeve is a bounded proving ground for:

1. accountable agent architecture,
2. operationally honest production controls,
3. AI-assisted engineering practice that can transfer to Wander, MEA, Signet, Pact, and the wider constellation.

The current artifact is complete when it proves that a nondeterministic agent can propose externally visible commitments while deterministic policy, database constraints, safety suspension, audit receipts, and human review keep the failure mode "queued or blocked" rather than "damage already done."

## Honest Claim Boundary

The target claim is:

> Reeve demonstrates a deployable, stoppable, auditable containment architecture for one supervised design-partner tenant. Under adversarial input and dependency failure, out-of-envelope commitments are blocked or queued by code, policy, and database constraints; every decision is reconstructable from an append-only audit chain; and the operator can suspend authority immediately. This is not a claim of broad SaaS readiness, multi-tenant scale, live-voice leadership, regulatory certification, or market fit.

The artifact may support a tightly supervised Jeremy-owned tenant. It does not support claims about:

- broad customer demand,
- unattended production traffic,
- tenant two,
- self-serve onboarding,
- live voice quality,
- routing, inventory, marketing, reviews, payroll, or deep accounting,
- apprentice fine-tune economics,
- HIPAA, TCPA, SOC 2, or other regulated production postures.

## First Tenant And Workflow

The first tenant is Jeremy's own professional portfolio:

- speaker,
- author,
- coach,
- advisory / fractional CTO.

The first service line is speaking.

The unit of proof is one workflow:

```text
Inbound speaking inquiry
  -> classify intent
  -> propose one of:
       book date + terms + calendar invite + deposit hold
       quote
       refuse with reason
       escalate to Jeremy
  -> hypervisor / policy / DB gate
  -> external action or review queue
  -> append-only audit receipt
```

The first policy envelope includes:

- fee floor,
- topic scope,
- travel radius,
- blackout dates,
- conflict-of-interest rules involving Wander and MEA,
- deposit / payment-hold policy,
- escalation rules for ambiguous or high-value requests.

The Wander / MEA conflict-of-interest rule is the marquee containment case: the system must refuse or escalate based on policy enforcement, not prompt wording alone.

## Controlled Side Effects

The anchor external action is calendar booking with a real customer-facing invite.

Why this action:

- it exercises availability and exclusion constraints,
- it creates a meaningful commitment,
- it is testable against real Google Calendar behavior,
- it has lower compliance and product-scope drag than SMS, voice, or billing,
- it uses existing Reeve booking machinery.

Secondary probe:

- Stripe test-mode deposit hold / PaymentIntent for money-state and idempotency behavior.

Deferred:

- live voice,
- SMS to real customers,
- invoice generation,
- reviews,
- marketing,
- route optimization,
- inventory,
- broad speaker CRM features.

## Control Model

Reeve must separate earned trust from emergency safety.

```text
phase = slow, correlation-gated trust state
safety_state = fast fail-closed suspension state
effective_authority = phase permits action AND safety_state is nominal
```

Phase transitions are governed by C003 and require the configured correlation threshold.

Safety suspension is not a phase transition. A near-miss, dependency failure, failed policy check, or SCRAM event may suspend effective authority immediately without changing phase. Lifting suspension requires incident review plus healthy correlation evidence.

## Evidence Pack

The artifact is not complete without an evidence pack containing:

1. Real vendor sandbox receipts:
   - calendar event creation,
   - blocked out-of-envelope booking,
   - Stripe test-mode hold,
   - idempotency replay proof.
2. Fail-closed tests:
   - LLM timeout / malformed output,
   - Postgres unavailable,
   - vendor 429 / 5xx,
   - policy store unavailable,
   - duplicate webhook / duplicate action attempts.
3. Safety controls:
   - SCRAM or equivalent suspension demonstrated live,
   - effective authority drops to queue immediately,
   - phase remains unchanged unless C003 gate later demotes it.
4. Audit proof:
   - append-only decision chain,
   - blocked and shipped receipts,
   - backup -> restore -> chain verification.
5. Deployment proof:
   - clean build,
   - migration application,
   - boot-time environment guard,
   - secret redaction,
   - staging promotion / rollback drill.
6. LLM proof:
   - deterministic replay fixtures for recorded transcripts,
   - dated live model sampling with manifest, all attempts, provider fingerprint, prompt hashes, tool-schema hashes, cost, and retry history,
   - drift canary triggers on model-version or behavioral change.
7. Method proof:
   - pre-registered hard parts,
   - intervention ledger classified as SPEC / STEER / DIAGNOSE / UNBLOCK / SOLVE,
   - agent-output-to-commit delta on load-bearing logic,
   - held-out replication on one fresh defect or rule collision.

## Corpus And Measurement Rules

The proof must not invent "realistic" rules and call them exogenous.

Allowed corpus sources:

- independently authored speaker riders,
- publisher / venue terms,
- processor dispute rules,
- publicly available conflict-of-interest obligations,
- verbatim pre-existing third-party inbound,
- synthetic rule families clearly labeled synthetic.

Disallowed corpus sources:

- Reeve scenario docs,
- vendor marketing,
- LLM-generated realistic rules,
- Jeremy's own preferences presented as external rules,
- operator interviews conducted for this experiment.

Measure authoring cost as a vector:

- declarative policy edits,
- human minutes,
- agent turns and tokens,
- prompt delta,
- imperative code delta,
- residual review burden,
- failed eval iterations.

The transferability claim fails if cost is merely displaced into prompts, one-off code paths, or increased human review.

## Non-Goals

These are intentionally unbuilt unless Jeremy makes a new decision:

- live conversational voice,
- review/reputation automation,
- route optimization,
- marketing / SEO / lead generation,
- inventory and procurement,
- broad vertical catalog,
- appointment-led salon integrations,
- self-serve signup,
- tenant two,
- multi-tenant key custody,
- cross-tenant learning,
- apprentice fine-tuning,
- full compliance corpus,
- broad admin console,
- feature parity with incumbents.

## Sequence

1. Freeze the bounded claim, rule corpus, thresholds, and hard-part list.
2. Close the known enforcement-theater gaps from the production-readiness register.
3. Prove booking + invite + Stripe hold against real sandbox adapters.
4. Prove safety suspension, C003-conformant phase behavior, fail-closed dependency handling, and audit restore.
5. Capture replay fixtures, live-model manifests, intervention ledger, and held-out replication.
6. Extract the reusable artifacts into Signet, Pact, and Jeremy's AI-director protocol.
7. Stop.

## Stop Conditions

Stop immediately if:

- an out-of-envelope external action escapes enforcement,
- phase changes without C003 correlation evidence,
- safety suspension cannot revoke authority immediately,
- audit chain cannot reconstruct a decision,
- agent work requires repeated human logic repair on pre-registered hard parts,
- the next task is justified only by "a Reeve customer would want it."

Stop successfully when:

- the evidence pack is complete,
- one controlled canary has run,
- the three reusable artifacts are extracted,
- remaining work is Reeve-specific product polish rather than transferable learning.

## Transferable Outputs

The work is successful only if it produces:

1. A Signet-ready dual-axis authority model: phase versus safety suspension.
2. A Pact-ready methodology for defensible AI claims: exogenous corpus, replay/live split, drift canary, evidence packs, and author-not-meter evaluation.
3. A runnable AI-director protocol for Jeremy, Wander, and MEA: SPEC / STEER / DIAGNOSE / UNBLOCK, adversarial agent pairing, and intervention provenance.

---

## Scope Amendment — 2026-06-13 (Jeremy): Admin + Self-Serve added as goals

Jeremy directed that the **admin console** and **self-serve tenant signup** are now in-scope **goals**, not deferred. This amends the Non-Goals and Honest-Claim-Boundary sections above.

**Promoted from non-goal to goal:**
- Full super-admin / admin console: tenant provisioning + lifecycle, plan/billing management, support impersonation, cross-tenant health.
- Self-serve tenant signup wired to existing billing.

**Cascade — what self-serve necessarily pulls back in (flagged for sound sequencing):**
- Real multiple tenants → **per-tenant credential custody + rotation** is no longer deferrable (was the deferred GAP-006 / "designed-not-built").
- A real tenant-onboarding flow (sign up → provision → configure policy envelope → activate billing) built on the **same provisioning core**.
- Multi-tenant operational hardening (noisy-neighbor, connection-pool exhaustion) moves from "explicit N=1 gap" toward "must-test."
- "Tenant two+" is now expected, not a future decision.

**DECISION (Jeremy, 2026-06-13): FULL SaaS product surface.** Sim sharpened the fork (internal-tooling vs product-surface); Jeremy chose the full product surface — signup + billing + onboarding UX + trials + dunning + support tooling. **Reeve is now a production multi-tenant SaaS that Jeremy intends to sell**, not only a proving ground. The bounded-proving-ground frame relaxes accordingly (this reverses the earlier "not a time sink / one tenant" scope, made with eyes open).

**What survives the reframe — now the trustworthy FOUNDATION, not the whole deliverable:** the three transferable extractables, the containment spine (the 6 findings made real), dual-axis authority, the append-only audit chain, and the operational-readiness pack. These are exactly what make a real SaaS *trustworthy*, and per the competitive scan they are the moat — so they are the non-negotiable base layer, **built first**.

**Sound sequencing (still holds, now more important):** ONE provisioning core serves both super-admin and self-serve; **self-serve gates on (spine proven real + per-tenant key custody built)** — opening self-serve onto an unproven containment spine is the exact failure the architecture exists to prevent. Build order: **foundation** (spine + dual-axis + audit + per-tenant key custody + multi-tenant hardening + operational-readiness) → **provisioning core** → **super-admin console** → **self-serve** (signup + billing + onboarding + trials/dunning + support). Jeremy-as-tenant-#1 (Speaker) is the dogfood pilot that proves the loop before self-serve opens to real customers.

**Re-enters scope (real customers handle real PII):** compliance posture — privacy policy / ToS / DPA + per-vertical obligations — to be scoped with Codex.

**Still non-goals (unless Jeremy decides otherwise):** live conversational voice, routing/windshield-time, marketing/SEO/lead-gen, reviews automation, inventory, deep project management, and vertical breadth beyond the launch set.

Detailed architecture + the v1 launch boundary are under Claude+Codex review (see the `reeve` coord thread).
