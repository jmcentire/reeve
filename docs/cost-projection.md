# Reeve Cost Projection

Per-tenant unit economics under three scenarios. Verifies the under-$200/month v0 run-cost target for the design partner phase, and the $50-100/month pricing math at 10% over cost in steady state. Cross-references: [architecture.md](architecture.md), [build-plan.md](build-plan.md), [tech-stack.md](tech-stack.md).

All figures are 2026 list prices and are rounded for clarity. Validate against current vendor pricing before quoting to a tenant.

## Cost Components

Per tenant, recurring monthly costs:

1. **Compute** — Fly.io workers + scheduled jobs.
2. **Database** — Postgres + storage.
3. **Telephony** — Plivo number rental + per-minute voice + per-message SMS.
4. **Object storage** — Cloudflare R2 for call recordings, attachments, exported reports.
5. **LLM inference** — Anthropic API. The dominant variable cost in Phase 1; smaller in Phase 3.
6. **Observability and monitoring** — paid tiers when free tiers no longer suffice.
7. **Email** — Resend for magic links and system notifications. Outbound mail to customers goes through the operator's Gmail (no cost to reeve).

Stripe transaction fees are **not** in this stack. The operator is merchant of record (per architecture.md); Stripe charges the operator directly, not reeve. Pass-through.

## Component Pricing Reference (2026)

| Vendor | Service | Price |
|---|---|---|
| Fly.io | shared-cpu-1x@256MB always-on | ~$1.94/month |
| Fly.io | shared-cpu-2x@1GB always-on | ~$8.88/month |
| Neon | Free tier | 3GB storage, 100 compute-hours, 1 always-on branch |
| Neon | Launch plan | $19/month base + autoscaling |
| Plivo | US number rental | $0.80/month |
| Plivo | SMS outbound | $0.0075/message |
| Plivo | SMS inbound | $0.0050/message |
| Plivo | Voice outbound | $0.013/minute |
| Plivo | Voice inbound (toll-free or DID) | ~$0.0085/minute |
| Plivo | Voice transcription | $0.012/minute |
| R2 | Storage | $0.015/GB-month after 10GB free |
| R2 | Class A operations (PUT, COPY, POST) | $4.50/M after 1M free |
| R2 | Egress | Free |
| Anthropic | claude-sonnet-4-6 input | $3/MTok |
| Anthropic | claude-sonnet-4-6 output | $15/MTok |
| Anthropic | claude-sonnet-4-6 cache write | $3.75/MTok |
| Anthropic | claude-sonnet-4-6 cache read | $0.30/MTok (10% of input) |
| Anthropic | claude-opus-4-7 input | $15/MTok |
| Anthropic | claude-opus-4-7 output | $75/MTok |
| Anthropic | claude-opus-4-7 cache read | $1.50/MTok |
| Resend | Free tier | 3000 emails/month |
| BetterStack | Free tier | 10 monitors |
| Sentry | Free tier | 5K errors/month |
| Axiom | Free tier | 500 GB ingested/month |

## Scenario A: Phase 1, Low-Volume Tenant

Profile: a small operator (one-person plumbing shop, mobile groomer, hair stylist with a small book) with 50 daily customer interactions, 60 voice minutes per day average, ~30 SMS exchanges per day. Operator asks reeve about 10 questions per day.

| Component | Computation | Monthly |
|---|---|---|
| Compute (shared) | $0.50/tenant share of one shared-cpu-1x | $0.50 |
| Database | Neon free tier (1 tenant) or $5/share at small Launch plan | $0 - $5 |
| Telephony — number | 1 number @ $0.80 | $0.80 |
| Telephony — SMS | 30/day * 30 days * $0.005 average | $4.50 |
| Telephony — voice | 60 min/day * 30 days * $0.011 average | $19.80 |
| Telephony — transcription | 60 min/day * 30 days * $0.012 (only inbound calls) | ~$11 |
| R2 | 1.8 GB call recordings/month — within free tier | $0 |
| Anthropic — agent loops | 50 inbound * $0.005 (Sonnet w/ caching) * 30 days | $7.50 |
| Anthropic — operator chat | 10 questions * $0.02 (Opus w/ caching) * 30 days | $6.00 |
| Resend / observability | Free tiers | $0 |
| **Total per tenant** | | **~$50-55/month** |

**Pricing at 10% over**: $55-60/month. Within the $50-100/month target.

**Dominant cost driver**: telephony (number rental + voice minutes + transcription = ~$32, 60% of total).

## Scenario B: Phase 1, High-Volume Tenant

Profile: a busy small business (HVAC outfit with 3 trucks, busy day spa, growing roofing operation) with 200 daily interactions, 320 voice minutes per day, ~120 SMS exchanges per day. Operator asks reeve about 30 questions per day.

| Component | Computation | Monthly |
|---|---|---|
| Compute (shared) | $0.50/tenant share | $0.50 |
| Database | $10/share — multiple tenants on a Neon Launch plan | $10 |
| Telephony — number | 1 number @ $0.80 | $0.80 |
| Telephony — SMS | 120/day * 30 days * $0.005 average | $18 |
| Telephony — voice | 320 min/day * 30 days * $0.011 average | $105 |
| Telephony — transcription | 320 min/day * 30 days * $0.012 (inbound calls) | ~$58 |
| R2 | 9.6 GB call recordings/month — at edge of free tier | $0-1 |
| Anthropic — agent loops | 200 inbound * $0.005 * 30 days | $30 |
| Anthropic — operator chat | 30 questions * $0.02 * 30 days | $18 |
| Resend / observability | Free tiers (paid in v1: +$5-10) | $0 |
| **Total per tenant** | | **~$240/month** |

**Pricing at 10% over**: $264/month. **Outside the $50-100/month target.**

**Dominant cost driver**: telephony again, this time even more so — voice + transcription is ~$163, two-thirds of total.

This scenario reveals that flat $50-100/month pricing does not survive high-volume tenants. Two responses, both reasonable:

1. **Volume tiers**. Base plan ($75/month) covers up to 100 daily interactions. Standard plan ($150/month) up to 250. Pro plan ($300/month) unlimited within reason. Each tier remains 10-15% over the per-tier cost ceiling.
2. **Volume-priced**. $50/month base + $0.50 per voice-minute over 1500/month + $0.05 per SMS over 1500/month. Operator pays for what they use. Predictable for low-volume operators; honestly priced for high-volume.

Volume tiers are simpler to communicate and bill; volume pricing is fairer. Recommend volume tiers for v0.1 onward; v0 single tenant gets a custom price.

## Scenario C: Phase 3 Steady State, Average Tenant

Profile: 75-100 daily interactions, the apprentice has been trained for at least 6 months, 80% of routine actions ship via the local apprentice without a Claude call, sensitive and operator-facing actions still call Claude.

| Component | Computation | Monthly |
|---|---|---|
| Compute (shared) | $0.50 (or higher if apprentice runs on shared infra; $5 if dedicated) | $1-5 |
| Database | $7 share | $7 |
| Telephony — number | $0.80 | $0.80 |
| Telephony — SMS | 60/day * 30 * $0.005 | $9 |
| Telephony — voice | 130 min/day * 30 * $0.011 | $43 |
| Telephony — transcription | 130 min/day * 30 * $0.012 | $24 |
| R2 | 4 GB recordings + apprentice checkpoints | $0-1 |
| Anthropic — agent loops (sensitive only, ~20%) | 20 sensitive * $0.005 * 30 | $3 |
| Anthropic — operator chat | 20 questions * $0.02 * 30 | $12 |
| Apprentice inference (self-hosted on Fly worker) | included in compute share | $0 |
| Apprentice training (nightly) | ~$3/tenant in Anthropic distillation | $3 |
| Observability (paid v1) | Axiom + Sentry + BetterStack paid | $5 |
| **Total per tenant** | | **~$110/month** |

**Pricing at 10% over**: $121/month — slightly above the $100 ceiling but within striking distance of the target.

**Dominant cost driver**: telephony, still — voice + transcription = ~$67, ~60% of total even in Phase 3.

The apprentice in Phase 3 saves ~$25-35/month per tenant in Anthropic costs vs. Phase 1 by handling routine actions locally. That savings is the apprentice's payoff.

## Founder's Build-Time Costs

These are NOT per-tenant. They are the cost of building the product before any paying tenant exists.

| Item | Estimate |
|---|---|
| Anthropic API for development (Claude Code, prompt iteration, agent testing, e2e fixtures) | $200-500/month during active build |
| Fly.io staging machine | $2-10/month |
| Neon staging DB | $0 (free tier sufficient) |
| Cloudflare DNS + Pages + R2 | $0 (free tier) |
| Plivo dev number for testing | $1/month |
| Stripe Connect test mode | $0 |
| GitHub Actions CI | $0 (free tier) |
| Domain renewal (reeve.tools) | ~$2/month amortized |
| **Total founder build-time monthly run cost** | **~$200-500/month** |

For a 4-6 month v0 build, total build-time cost: **~$1,000-3,000**. This is the founder's pocket cost; not paid by the design partner.

## v0 Run-Cost Validation: One Design Partner Live

The under-$200/month v0 target is for the *founder's* infrastructure cost during the design partner's first 30-90 days, before any new tenants come online. Verifying:

| Item | Monthly |
|---|---|
| Fly.io production (single shared-cpu-1x machine, single region) | $5-10 |
| Neon production (Launch tier, supports the design partner + room) | $19 |
| Cloudflare R2 (free tier easily covers one tenant) | $0 |
| Plivo (one number + Scenario A volume) | $36 |
| Anthropic (Scenario A volume, founder's account during stabilization) | $14 |
| Observability (free tiers throughout) | $0 |
| Email (Resend free tier) | $0 |
| Domain | $2 |
| **Total v0 run cost** | **~$76/month** |

Well under the $200/month target. The slack absorbs build-time costs and unexpected usage.

If the design partner is high-volume (Scenario B), total runs ~$240/month — over the v0 target. Mitigate by either accepting the overage during the design-partner phase or pricing the design partner above cost ($200-300/month custom price). The design partner should be a low-to-medium-volume operator for v0 to keep costs honest.

## Pricing Math

The $50-100/month target works at 10% over cost only for **low-to-medium-volume tenants in Phase 3 steady state**. For higher volumes or in Phase 1 before the apprentice is trained, pricing must scale with volume.

**Recommended v0.1+ pricing model**:

| Plan | Daily interactions | Voice minutes/month | SMS/month | Price |
|---|---|---|---|---|
| Starter | up to 75 | 2000 | 2000 | $75 |
| Standard | up to 200 | 6000 | 5000 | $175 |
| Pro | up to 500 | 15000 | 12000 | $400 |
| Custom | unlimited | metered | metered | quote |

Each plan is sized to leave 10-15% gross margin at the upper bound of its volume range, with margin growing as the tenant settles into Phase 3.

The Starter plan at $75/month replaces a typical SMB stack (~$300-500/month: ServiceTitan or Jobber + admin assistant time + answering service). Even Pro at $400/month is cheaper than the comparable enterprise stack.

## Cost Controls

- **Per-tenant Anthropic budget caps** — soft warning at 80% of monthly budget, hard stop at 100%. Operator notified; can override with explicit authorization. This catches runaway agent loops or accidental high-frequency querying.
- **Per-tenant SMS/voice rate budgets** — same pattern. Catches spam call attacks (a real risk per [risk-register.md](risk-register.md) R-18).
- **Plan tier auto-suggestion** — when a Starter tenant exceeds 80 daily interactions for 7 consecutive days, the morning summary suggests upgrading to Standard. Honest opt-in upgrade flow.

## What This Projection Does Not Cover

- **Founder time and labor**. The retirement-money pricing math assumes minimal founder hours per tenant after the design partner phase. If actual hours-per-tenant exceed 4 per month sustained beyond month 6, pricing must reflect it (per [risk-register.md](risk-register.md) R-23). Track from day one.
- **Tax and accounting overhead** for the reeve business itself.
- **Legal**: DPA reviews, BAA reviews for HIPAA-mode tenants, contract review for design partners, business insurance.
- **Domain, registration, and trademark fees**.

These are outside per-tenant unit economics; they are reeve's own operating expenses.

## Sensitivity Analysis

| Assumption | Pessimistic | Optimistic | Effect on Scenario C total |
|---|---|---|---|
| Anthropic prices | +50% (model price increase) | -25% (caching wins) | +$8 / -$5 |
| Plivo voice rates | +20% | -10% | +$13 / -$7 |
| Apprentice handles routine | 60% (vs 80% baseline) | 95% | +$15 / -$8 |
| Tenant volume growth | +50% | -30% | +$50 / -$30 |

Pricing should be re-evaluated quarterly against actual data. The biggest swing factor is tenant volume; predictable telephony pricing makes per-volume tiers the right structural answer.
