# Reeve Risk Register

Known risks with mitigations. Each entry is keyed by category; severity and likelihood are estimated for v0; mitigations cover prevention, detection, and response. Cross-references: [architecture.md](architecture.md), [build-plan.md](build-plan.md), [test-strategy.md](test-strategy.md), [operations-runbook-skeleton.md](operations-runbook-skeleton.md).

Severity scale: Critical (existential), High (loses tenant), Medium (degrades trust), Low (annoyance). Likelihood scale: Likely (will happen in v0), Possible (might happen in v0), Rare (would be exceptional).

## Onboarding and Adoption

### R-01. Stripe Connect KYC failure (High / Likely)

Some target operators cannot pass Stripe Connect KYC: no EIN, no business bank account, history of chargebacks, or industry on Stripe's restricted list (firearms, certain cannabis, certain adult services). For these operators, reeve cannot process payments and the product is unusable as currently scoped.

- **Prevention**: signup flow captures business type and key KYC indicators *before* sending the operator to Stripe, so we can warn them about likely failure modes and offer the bare-metal-path concierge from [onboarding-flow.md](onboarding-flow.md).
- **Detection**: Stripe Connect onboarding events are webhooked back; we know within hours whether KYC succeeded or stalled.
- **Response**: graceful failure path — the tenant can still use reeve for communications and scheduling, with a placeholder "Pay by other means" workflow that doesn't process money. Operator sends Stripe Invoice or Square Invoice directly to the customer; reeve tracks payment status manually. Document this state explicitly in onboarding so the operator knows what they get.
- **Long-term**: v1.5 evaluates alternative processors with different KYC postures (Square, Helcim, certain regional ACH-only providers) for tenants Stripe rejects.

### R-02. Phase 1 operator burnout (High / Likely)

Phase 1 by design requires the operator to review every agent action — 20-40 minutes per day during the first 30 days for a typical tenant. Operators who expected magic from "AI runs your business" quit in week one.

- **Prevention**: marketing copy frames Phase 1 truthfully — "you're training your apprentice; in 30 days it does most of this for you" (per kindex directive `d5377bd5fb42`). Onboarding flow asks the operator to commit to the 30-day training period before Stripe Connect step. The first design partner is selected partly on patience.
- **Detection**: review-queue throughput per operator, time-to-decision per item, daily active session length. If a new tenant's review activity is dropping in the first week, page the founder for a check-in.
- **Response**: concierge intervention. Founder calls the operator, walks through what's been hard, fixes whatever the agent has been getting wrong (probably the pricing model), and resets expectations. If the operator still won't engage, churn is preferable to a degraded auto-pilot.

### R-03. Data import quality (High / Likely)

Ingested QuickBooks, Stripe, and Google Calendar data is messy. Customers have inconsistent names, the same person appears multiple times, services are categorized inconsistently, prices vary across invoices for "the same" service. The operator's first interaction with reeve is the post-import review screen — if it shows them garbage, trust evaporates immediately.

- **Prevention**: import pipeline has explicit data-quality scoring per record. Records below the threshold are flagged in the review screen rather than presented as-is. The operator sees "we imported 247 customers; 19 may be duplicates of others — review these first."
- **Detection**: post-import diff against operator-corrected ground truth on the design partner's tenant feeds back into import-pipeline tuning.
- **Response**: fixable in software (better dedup, better field-mapping). Unfixable in software when source data is genuinely corrupt — fall back to manual CSV reconstruction with operator help.

## Cold-Start

### R-04. Apprentice cold-start (Medium / Likely, deferred)

In v0.5+, a new tenant's apprentice has no per-tenant labeled examples. Until the operator has approved/edited 200+ actions, the apprentice's predictions are essentially Claude's predictions, which means Phase 2 correlation tracking shows 100% (correctly) but the apprentice provides no value.

- **Prevention**: Phase 2 only activates for an action class once the labeled corpus exceeds a per-class threshold (target: 100 actions for routine classes, 300+ for sensitive).
- **Detection**: per-tenant labeled-corpus size is in the morning summary.
- **Response**: cross-tenant signal flow (v2) — the apprentice can warm-start from anonymized aggregate corpus across operators in similar workflow shapes. Until v2, cold-start is a fact of life and operators are told "Phase 2 unlocks at week 4" or similar.

### R-05. Pricing-model bootstrap incorrectness (Medium / Likely)

The agent reads the operator's website + invoice history and proposes a pricing model. Quality varies wildly. Common failure modes: the website lists "starting at $200" prices that are never the actual price, invoice line items use shorthand the agent misinterprets, the operator gives discounts case-by-case that aren't visible in the data.

- **Prevention**: the operator-review step after bootstrap is mandatory and explicit — "review the pricing model the agent inferred; click each line that's wrong." No going live until the operator has signed off on the pricing model.
- **Detection**: in production, the hypervisor flags any quote whose price deviates by >X% from the inferred pricing model as "sensitive" and queues for review. Repeated deviations trigger a re-bootstrap prompt.
- **Response**: conversational correction — operator says "actually unclog drain calls are $250 minimum, not $150" and the agent updates the pricing model.

## Reliability

### R-06. Telephony provider outage (Critical / Possible)

Plivo goes down. Inbound calls don't reach reeve. The operator's customers can't get through. For a service business, this is the worst possible failure mode.

- **Prevention**: per-tenant Plivo number forwards from the operator's existing business number when reeve is the primary, with a fail-open fallback that rings the operator's personal cell if the reeve infrastructure doesn't acknowledge the call within N seconds. (Configure on the call-forwarding side, not in reeve — Plivo can't forward what it can't receive.) Twilio fallback adapter implemented and contract-tested but not exercised in v0.
- **Detection**: Plivo status page monitor + per-second inbound-webhook health check. Page within 60 seconds of outage onset.
- **Response**: operator gets an SMS from reeve via Twilio: "Plivo is down; calls to your reeve number will ring your personal cell directly until resolved." Documented in [operations-runbook-skeleton.md](operations-runbook-skeleton.md). Switch the per-tenant routing to Twilio for the duration if the outage extends past 30 minutes.
- **Dual-outage degenerate case**: Plivo and Twilio both unavailable simultaneously (rare but possible — shared upstream carrier, regulatory event, certificate authority compromise affecting both). Reeve's agent loops cease for telephony channels; email and calendar continue to function. The carrier-side fallback to operator's personal cell is the last resort; the operator must be made aware of this configuration during onboarding. SMS to operator's personal cell to advise: "Both telephony providers are down; your customers will ring your personal cell directly." Document in runbook.

### R-07. Google API quota or throttling (High / Possible)

Google rate-limits Gmail and Calendar APIs aggressively. A high-volume tenant or a buggy poll loop can exhaust quota and break inbound email/calendar sync.

- **Prevention**: Pub/Sub push for Gmail (no polling). Watch channels for Calendar. Exponential backoff with jitter on every Google API call. Per-tenant call-rate budget.
- **Detection**: Google API responses include quota headers; alert on usage above 70% of daily quota.
- **Response**: queue affected operations for retry. Notify operator if email is delayed beyond 5 minutes. Apply for higher quota tier when a single tenant approaches the limit (free tier is generous; need to upgrade only at scale).

### R-08. Anthropic API outage or rate limit (High / Possible)

Reeve's agent loops depend on Claude. If the API is down, no inbound message gets a draft response, no operator question gets answered.

- **Prevention**: budget alerts on per-tenant API spend (catches runaway loops early). Tier 2 API access requested before launch (higher rate limits, better availability).
- **Detection**: per-call latency and error rate. Page on >5% error rate sustained 5 minutes.
- **Response**: graceful degradation. Inbound messages queue with a "we're processing this" auto-response to the customer if Claude is down >2 minutes. Operator-facing chat falls back to a "the assistant is temporarily slow; try again in a minute" message rather than failing silently. Document in runbook.

### R-09. Double-booking under race conditions (High / Rare)

Two concurrent agent actions try to book the same time slot for the same resource. Without protection, both succeed and the operator has a real-world conflict to resolve.

- **Prevention**: Postgres exclusion constraint on `bookings`: `EXCLUDE USING gist (resource_id WITH =, tenant_id WITH =, time_range WITH &&)`. The database refuses the second insert. The agent gets the constraint violation back and retries with a different slot.
- **Detection**: trigger a metric on every constraint violation; sustained spikes indicate a logic bug elsewhere.
- **Response**: nothing required at runtime — the constraint catches it. Test coverage in [test-strategy.md](test-strategy.md) verifies this under concurrent load.

## Data Integrity

### R-10. Customer-record dedup failure (High / Possible)

Two channels produce records that should merge but don't (same person, two records) or shouldn't merge but do (two people, one record). The latter is much worse — mixed customer histories destroy trust instantly.

- **Prevention**: dedup is conservative — exact phone or exact email match is required for automatic merge. Fuzzy matches go to a review queue (for the operator to confirm or split). Name-only matches are never automatic.
- **Detection**: every merge writes an event with the merge basis ("phone match: +1XXX") and the merged record IDs. Audit log queryable.
- **Response**: explicit operator override is supported in both directions. "These two are the same person, merge them" via chat command merges records with full audit trail; "these two were merged but they're different people, split them" via chat command reconstructs the original records from the event log. Manual merges and splits are themselves events, so an erroneous merge or split can be reverted.

### R-11. Time-zone bugs (Medium / Likely)

The operator is in one time zone, the customer might be in another, the data center is in UTC, the calendar API returns ISO-8601 strings. "Book Sarah for Tuesday at 2 PM" is ambiguous without a tenant-local context.

- **Prevention**: every booking, message, and event stores an absolute UTC timestamp + the tenant's IANA time zone at write time. All renders to the operator are in tenant time zone. The agent prompts include the current tenant time zone explicitly.
- **Detection**: integration tests with explicit time-zone fixtures; the booking system is tested across DST transitions.
- **Response**: booking changes that fail time-zone validation are queued, not silently dropped.

### R-12. Data loss during apprentice training (Medium / Rare, deferred)

In v0.5+, the apprentice training pipeline could overwrite or corrupt the per-tenant model checkpoint. If the pipeline crashes mid-write and the checkpoint is corrupted, the tenant's apprentice is reset to scratch.

- **Prevention**: checkpoint writes are atomic (write to new path, fsync, rename). Old checkpoints retained for 30 days in R2 with versioning enabled.
- **Detection**: integrity check on every checkpoint load; if the checksum fails, fall back to the previous checkpoint and alert.
- **Response**: rollback to the previous checkpoint; re-run the training pipeline; investigate root cause.

## Security

### R-13. PII/PHI handling and HIPAA-mode tenants (High / Possible)

Some tenants will be medical-adjacent (massage therapists, mental health providers, certain home-health). They handle PHI. Reeve's default posture (encrypted at rest, audit log, processor-under-controller DPA) is enough for non-regulated PII. PHI requires more.

- **Prevention**: HIPAA-mode flag at tenant level. When set: stricter encryption (per-tenant data encryption keys), stricter access logging (every read of a customer record produces an event, not just writes), shorter retention defaults, restricted log fields (no message content in logs), reeve signs a Business Associate Agreement (BAA) with the tenant.
- **Detection**: HIPAA-mode tenants are flagged in the review queue with an additional "PHI-sensitive" indicator; pre-launch checklist verifies all conditions met.
- **Response**: any PHI-related incident triggers a documented breach notification process. BAA template plus incident response procedure in [operations-runbook-skeleton.md](operations-runbook-skeleton.md). Detail-level drafting deferred until first HIPAA-mode tenant.

### R-14. Customer impersonation (Medium / Possible)

Someone calls or texts the tenant's reeve number pretending to be an existing customer. The agent identifies them by phone number and grants access to that customer's history (pricing, prior services, account balance).

- **Prevention**: phone-number-only identification is treated as low-confidence. Sensitive operations (refunds, changing payment methods, large reschedules) require additional verification — the agent asks "what was the last service you had with us?" or similar challenge before acting.
- **Detection**: anomaly detection on customer interaction patterns (sudden address change requests, sudden payment-method change requests, etc.) flag for review.
- **Response**: hypervisor classes such as "payment method change" are sensitive in v0 (always review-queued). Phase progression for those classes is intentionally slow.

### R-15. Operator account takeover (High / Possible)

Magic-link auth + email account compromise = operator account compromise = full tenant takeover. The attacker has access to all customer PII, can move money via the connected Stripe account, can issue refunds.

- **Prevention**: magic links are short-lived (15 min) and single-use. Suspicious login (new IP + new user agent + geolocation jump) requires a second factor — SMS to the operator's verified phone or TOTP. SMS-to-verify is a v0.1 feature; v0 single-factor magic-link is acceptable for the design partner phase but must not ship to v1.
- **Detection**: login geolocation tracking; alert on improbable travel.
- **Response**: operator can self-revoke all sessions from the chat interface ("log me out everywhere"). Founder can force-revoke from ops if the operator is unreachable.

### R-16. Webhook signature forgery (High / Rare)

If reeve fails to verify Plivo / Stripe / Google webhook signatures, an attacker can send fake webhooks and trigger arbitrary state changes (fake bookings, fake payments).

- **Prevention**: every webhook handler verifies the signature before doing anything else. Failure to verify returns 401 without parsing the body.
- **Detection**: signature failures are logged at warn level with source IP; sustained failures alert.
- **Response**: rotate the webhook secret with the affected vendor; investigate.

## Cost

### R-17. Anthropic API runaway cost (High / Possible)

A buggy prompt loop, a runaway agent that keeps calling itself, or an operator who asks long-form questions in tight succession can spike API spend dramatically. With per-tenant cost caps not in place, a $50/month tenant could rack up $500/month of Claude usage.

- **Prevention**: per-tenant daily and monthly token budgets enforced at the SDK call site. Soft warnings at 80%, hard stop at 100%. Per-call max-token caps. Prompt caching always-on per the claude-api skill.
- **Detection**: token-usage metric per tenant; alert on >2x daily average.
- **Response**: hard-stop at the budget; operator notified that auto-responses are paused for the day until budget reset (or until the operator authorizes additional spend). Document tenant-level budget configuration in [operations-runbook-skeleton.md](operations-runbook-skeleton.md).

### R-18. Telephony cost spike from spam (Medium / Likely)

Spam calls and SMS are normal for any phone number. If reeve auto-responds to every inbound, spam SMS costs the tenant money for each response.

- **Prevention**: inbound spam classifier (cheap heuristic + Claude classifier) suppresses agent response to obvious spam. Known-bad-number list maintained per-tenant. SMS reply budget per inbound number per day.
- **Detection**: per-tenant SMS volume alerts when daily volume exceeds 3x running average.
- **Response**: agent does not reply to suspected spam. Operator sees suspected-spam in the review queue with the option to confirm-spam (improves classifier) or "this is real" (re-engages agent on the conversation).

## Quality

### R-19. Apprentice training poisoning (Medium / Possible, deferred)

The operator clicks "approve" on an agent draft they didn't actually read. The apprentice learns that draft is correct. Repeated, the apprentice converges on whatever the operator most-frequently rubber-stamps, which may not be the right behavior.

- **Prevention**: random spot-checks during Phase 1 (operator must explicitly approve a sample on a more-deliberate confirm-twice flow). Post-Phase-1 audit: sample of approved actions are re-presented to the operator a week later for confirmation; disagreements reset that example's training weight.
- **Detection**: correlation drift in Phase 2 against the operator's confirmed-after-the-fact ground truth.
- **Response**: fall back to Phase 2 (per the regression mechanism) until labels stabilize.

### R-20. Voice transcript quality (Medium / Likely)

Plivo's transcription quality varies. A noisy job site, a customer with an accent, a poor phone line — the transcript may be unreliable. Agent decisions on bad transcripts will be bad.

- **Prevention**: agent prompt explicitly warns that transcripts can be wrong; agent's first move on a voice-originated message is to confirm understanding via SMS reply when stakes are sensitive ("just to confirm — you wanted Tuesday at 2 PM, correct?").
- **Detection**: hypervisor's confidence score includes a transcript-quality signal (Plivo returns confidence per word).
- **Response**: low-quality transcripts always queue for review regardless of phase.

## Operations and Founder

### R-21. On-call burnout (Critical / Likely without mitigation)

The product runs the operator's phone system. Downtime is catastrophic. Solo founder on-call for production incidents 24/7 is unsustainable. Linked to kindex watch `3d976ef41200`.

- **Prevention**: at v0, the founder is on-call for the design partner only — small surface, expected manageable. By v0.1 with a second tenant, on-call options outlined in [operations-runbook-skeleton.md](operations-runbook-skeleton.md) are in play. By v1, on-call rotation is mandatory: either co-founder, contracted ops support, or a managed-services partner with real SLAs. Cannot ship v1 with founder solo on-call.
- **Detection**: pager event volume tracked; founder self-assessment in weekly retros.
- **Response**: if the founder is the bottleneck, accept lower SLAs publicly until rotation exists. Honest external SLA — "we respond to P1 within 4 hours during business hours" — beats unrealistic expectations.

### R-22. Founder bus factor (Critical / Rare)

Solo founder is the only person who knows the codebase. If the founder is unavailable for an extended period, the product dies and tenants lose their business.

- **Prevention**: comprehensive documentation (this plan + architecture.md + per-module READMEs in code). Code is heavily commented where non-obvious. Tests are the second-best documentation. Kindex captures all decisions with rationale.
- **Detection**: not applicable — this is a continuity risk.
- **Response**: maintain a "break-glass" doc with credentials and access for a trusted designated successor. Update annually. Document in legal documents that designate succession.

### R-23. Operational burden under-priced (High / Likely)

The "retirement-money" pricing framing under-prices the on-call burden, the customer-success time, and the founder's time on continuous tenant care. Linked to kindex watch `3d976ef41200`.

- **Prevention**: track actual hours per tenant per month from day one. Real number — not estimated.
- **Detection**: monthly retro on hours/tenant. If above 4 hours/tenant/month sustained beyond month 6, revisit pricing.
- **Response**: raise prices on new signups (existing tenants grandfathered) when the math demands it. Or stop accepting new tenants until automation catches up. The retirement target requires real automation, not heroic founder time.

## Strategic

### R-24. Vendor lock-in (Medium / Likely)

Plivo, Stripe, Google, Anthropic — all chosen because they're best-in-class for v0 — create real switching costs. If Anthropic doubles prices or shuts down a model used in production, reeve eats the change.

- **Prevention**: channel adapter interfaces specifically designed to abstract vendor swaps. The `Telephony`, `Email`, `Calendar`, `Payments`, and `Apprentice` interfaces are the single point where vendor-specific behavior lives.
- **Detection**: not a real-time risk; track vendor pricing and capability changes quarterly.
- **Response**: the adapter pattern means switching providers is a sprint of work, not a rebuild. Twilio fallback for Plivo is the worked example.

## Watch Items (Tracked Outside the Risk Register)

These are not risks per se but conditions to monitor; they should be re-examined each quarter and as the product evolves.

- Anthropic model deprecations and version migrations (claude-sonnet-4-6, claude-opus-4-7 today; what about 4.8 / 5.0?).
- Plivo and Twilio price changes for SMS and voice minutes.
- Stripe Connect terms of service changes for platforms.
- GDPR / CCPA / state-level privacy law changes affecting processor obligations.
- Google API ToS changes for Gmail / Calendar integrations.
- Apprentice substrate generalization progress (gating v0.5 feasibility).
- Signet release schedule and stability for v0.1 swap.

## How This Risk Register Is Used

- Pre-sprint planning: review the entries marked for the upcoming sprint's affected areas.
- Pre-launch checklist (before tenant goes live): verify each prevention measure is in place.
- Quarterly: review severity and likelihood estimates against actual incidents; re-rank.
- Incident postmortems: every incident maps to either an existing risk (mitigation gap) or a new risk (add it).

The risk register is a living document. New risks are added as they emerge; resolved risks are dated and marked resolved rather than deleted (history matters).
