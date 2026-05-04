# Voice Profiles + Customer-Facing Training Corpus

This document captures the design choices around how the receptionist
sounds and how it learns to sound that way — informed by the
correction that the operator's training behavior toward the agent
is not the right signal for customer-facing voice.

## The trainer/trainee asymmetry

A trainer correcting an agent during training may cuss, vent, type
sloppily, contradict themselves. None of that should reach the
customer through the agent's voice. The trainer's speech to the
trainee and the trainee's speech to others are different registers
entirely. So we do not extract voice from the operator's general
corpus — operator chat with reeve, internal notes, late-night
operator-side messages.

What we extract from is the operator's **customer-facing** corpus
specifically: the actual replies the operator approved or edited
that went out to customers. Even there, we filter outliers — a
single-digit-percentage-of-sends fluke (operator was furious, edited
sarcastically, shipped, regretted it) shouldn't shape the model.

## Canonical voice profiles

Code: `src/agents/voice-profiles.ts`.

Four profiles ship today:

| ID                     | Suits                                                   |
| ---------------------- | ------------------------------------------------------- |
| `warm_professional`    | Default. Most service businesses (plumbers, HVAC, etc.) |
| `direct_transactional` | High-volume verticals (locksmiths, towing, delivery)    |
| `boutique_personal`    | Small studios, personal-relationship businesses         |
| `formal_dispatch`      | Adjacent-to-regulated services (notary, accountants)    |

Each profile has 3–5 directives + one reference exchange. Operators
pick one; they can change it later. A profile is **opinionated about
register**: salutation conventions, length, formality, sign-off
patterns. Voice-shaping is delicate, so the directives stay short
and the sample exchange anchors the register more efficiently than
abstract rules.

**Today:** profile is hardcoded to `warm_professional`. Every tenant
gets it. Hardcode-driven for v0.6 because tenant-setting persistence
costs a migration and the default works for ~70% of reeve's target
verticals.

**v0.7+:** tenant setting `receptionist_voice_profile` selects from
the catalog at onboarding. UI for change-after-the-fact lives on the
operator settings page.

**v1+:** per-customer voice tuning. A long-time customer of a
boutique tenant earns a more conversational profile while a one-off
inquiry stays at the default. Apprentice can learn this from
operator decisions IF the corpus is filtered properly (next section).

## Customer-service defaults

Code: `src/agents/voice-profiles.ts` → `SANE_DEFAULTS`.

Eight rules apply across every profile, regardless of operator
preference:

1. Acknowledge what the customer is asking before responding.
2. Never blame the customer.
3. No sarcasm.
4. Never disclose internal operations (pricing logic, vendor names, staff schedules).
5. Repeat back specifics (dates, times, addresses, dollar amounts) so customers can correct.
6. Never threaten escalation; flag for human review instead.
7. Never invent specifics (prices, availability, vendor relationships, staff names).
8. Flag operator-judgment items (refunds, complaint resolution, scope changes) rather than answering.

These are the defaults humans don't think to declare because every
reasonable customer-facing role assumes them. Reeve declares them on
the operator's behalf so the receptionist starts at hygiene-pass and
the operator's configuration adds preferences on top, not safety on top.

## Customer-facing-only training corpus filter

When apprentice's per-tenant training corpus is built (not built yet
— this is a v0.7+ pipeline gated on accumulated production traffic),
the corpus filter must:

1. **Include only customer-facing actions.** The `actions` table's
   `action_type` filter is the gate: `send_email_reply`,
   `send_sms_reply`, and edited variants of those. Exclude operator
   chat history, internal-note creation, configuration changes.

2. **Drop rejection events.** Apprentice trains on positive examples
   (operator approved or edited the draft). `disposition='rejected'`
   actions never enter the corpus — they teach the wrong direction.

3. **Filter outliers in approved/edited.** A draft the operator
   substantially rewrote (say, > 60% diff) is more likely operator
   venting than operator correcting voice. Drop drafts whose
   `payload_final` token-overlap with `payload` is below a tunable
   threshold (start at 40%; widen if cold-start signal is too weak).

4. **Per-skill corpus.** `route_inbound_message`, `send_email_reply`,
   `send_sms_reply` each accumulate independently. Routing failures
   teach routing; drafting failures teach drafting; one corpus
   doesn't pollute the other.

The filter is implemented in apprentice's labeled-example ingestion
when reeve emits feedback events. v0.7+ work, gated on traffic.

## Monitors at low-traffic deployments

Reeve's first deployments will have low traffic (target customers
acquired one at a time, no paid promotion). Apprentice's confidence
metrics need 50–100 samples per skill to start producing useful
phase-progression signal; that's weeks of activity for a small
business with 5–10 customer interactions per week.

What to monitor *during* the cold-start window — not waiting for
phase progression to fire:

1. **Receptionist activity.** Counts per (action_type, disposition,
   day). Operators who haven't seen a draft in 3 days probably have
   a routing problem; alert at day 3 of zero drafts when there's
   inbound traffic.

2. **Routing distribution.** What ratio of `propose_email_reply` /
   `propose_sms_reply` / `flag_for_human_review` is the receptionist
   producing? A skewed ratio (e.g., everything is being flagged)
   indicates a routing skill miscalibration. Alert at >50% flag rate
   over a 20-action rolling window.

3. **Operator edit ratio.** What ratio of approved-as-drafted vs.
   edited-then-approved? High edit ratio means the receptionist is
   close-but-not-quite — voice profile may be wrong, or the prompt
   needs operator-specific context. Alert at >70% edit rate over 20
   actions; this is a profile-mismatch signal that doesn't need
   apprentice to catch.

4. **Gate fire rate.** TCPA + HIPAA gates fire on outbound. A
   sudden spike means the agent started drafting content the gates
   block (PHI, marketing-class to no-consent recipients). Alert at
   any fire above the historical baseline + 2σ.

5. **Audit chain integrity.** The Tessera-equivalent verifier (#90)
   already exists; run it daily and alert on any tampered_at_event_id.
   This catches privilege escalation or backup-restore mishaps
   without needing customer traffic to surface.

These monitors are dashboard-and-email-grade; full PagerDuty wiring
arrives when reeve has revenue worth waking someone for.

## What is NOT in scope (deliberately)

- **Voice extraction from simulacrum populations.** simulacrum
  builds a "you" agent for cognitive simulation; the receptionist
  isn't trying to be the operator. Voice-seeding from simulacrum
  was considered and rejected in favor of the canonical profiles
  + customer-facing-only learning approach.

- **LLM-driven voice classification of incoming customers.** v1+
  idea: the receptionist could identify a customer's communication
  preference (formal/casual/etc.) and adjust register accordingly.
  Out of scope until per-tenant voice tuning lands.

- **Operator-as-customer training.** Synthesizing labeled examples
  by having the operator pretend to be a customer and reply to
  themselves. Tempting and quick to build, but the synthesized
  exchanges are too clean — real customers misspell, omit context,
  and ask questions sideways. Real corpus or no corpus.

## Cross-references

- `src/agents/voice-profiles.ts` — voice profiles + sane defaults
- `src/agents/prompts/receptionist.md` — base prompt the profile is appended to
- `src/agents/receptionist.ts` → `loadReceptionistPrompt` — concatenation point
- `tests/unit/voice-profiles.test.ts` — 10 unit tests
- `docs/apprentice-tool-routing.md` — receptionist refactor (#97)
- kindex decision `5646d1a7d480` — Exemplar integration plans
