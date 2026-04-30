# Plugin Marketplace Threat Model

Status: design document. v1.5+ commitment. The runtime architecture (capability tokens + hypervisor + append-only event log + per-tenant policy gate + Postgres RLS) is in place; the SDK, manifest contract, approval surface, and operator install UX are not.

This document captures the threat model and the design decisions that follow from it, so the build, when it happens, has a load-bearing reference instead of being designed in a vacuum.

Cross-references: [`/vision` § VI](https://reeve.tools/vision) on the marketing site frames the marketplace at the level of intent. This doc is the engineering specification of the same idea. Task #55 tracks the SDK build; task #56 tracks the security model. Kindex decision `f4da9dec758b` captures the tier-model rationale.

## Why this exists

Reeve cannot ship every regulation in core (HIPAA, PCI, state licensing, food safety, fiduciary disclosure) without becoming a regulatory-engineering company. The honest answer is an extension surface — plugins built by people who actually understand the domain.

The architectural choice that makes this feasible without becoming a security catastrophe is the same one that makes Reeve work as an autonomous-operations product: capability tokens, hypervisor gating, append-only audit. A plugin is a scoped capability the operator grants; the hypervisor enforces the scope; the events log records every invocation. That gives Reeve the option to run a marketplace with lighter approval than Shopify's because misbehavior is caught at runtime rather than only at review time.

But the hypervisor doesn't bound *every* class of misbehavior. The threat model below names the gaps and the answers.

## What hypervisor + capability tokens get us for free

A plugin proposing an action goes through the same machinery as a built-in agent role:

- The action's review class is consulted (routine / standard / sensitive / restricted).
- The tenant's phase determines whether it ships, queues for review, or rejects.
- Active tenant policies are evaluated; any violation rejects the action with a structured reason.
- The action is recorded in the append-only events table regardless of disposition.

Concretely: a HIPAA-compliance plugin proposing `block_send_email_reply_for_phi_match` runs through the hypervisor exactly like the Receptionist proposing `send_email_reply`. If the operator's policy says PHI-flagged messages always queue, that's enforced regardless of what the plugin author intended.

## What they don't bound

The hypervisor reviews proposed actions. A plugin can do harmful things *outside* that loop:

| Escape vector | What it enables | Why hypervisor can't help |
|---|---|---|
| Direct DB access | Read every row in every business table within tenant | Hypervisor reviews actions, not arbitrary SQL |
| Network egress | Exfiltrate any data the plugin process touches | Plugin makes outbound HTTP; hypervisor never sees it |
| File system access | Same as network — exfiltration vector | Out of band entirely |
| Reading events log directly | Enumerate every operator action ever taken | Reading is unprivileged; hypervisor only gates writes |
| Custom cron / long-running work | Background tasks outside the request lifecycle | Hypervisor is request-scoped |
| Field-level PII flow | Body of messages, transcripts, addresses | Hypervisor sees action types, not data flow within them |
| Cross-plugin state read | One plugin observing another's keyspace | Not an explicit concept yet |

Each row needs a mechanism beyond the hypervisor. The mechanism is *manifest declarations enforced at install AND runtime*.

## Manifest contract

Every plugin ships a signed manifest declaring its requested capabilities. The author signs it; Reeve's approval process validates it; the operator approves it at install; the runtime enforces it on every invocation.

Required fields:

```jsonc
{
  "name": "hipaa-compliance",
  "version": "1.4.2",
  "author": { "name": "...", "verified_id": "..." },
  "tier": "T2",                                // self-declared; Reeve validates
  "actions": {
    "propose": ["flag_for_human_review"],      // can ONLY propose these action types
    "block_payloads_matching": ["phi_pattern"] // can register policy rules of these keys
  },
  "projections": ["messages.metadata", "events.tenant_summary"],
  "network_egress": ["api.hipaa-checker.example", "audit.author.example"],
  "scheduled_work": [
    { "name": "daily_phi_audit", "cron": "0 2 * * *", "max_duration_seconds": 60 }
  ],
  "ui": ["operator_dashboard_card"],
  "data_retention": { "events_read_window_days": 30 }
}
```

Anything not declared is denied. `actions.propose` lists action types this plugin may propose; the runtime refuses any other type. `projections` lists pre-defined data views this plugin may query; direct DB access does not exist as a capability. `network_egress` is an allowlist; an outbound proxy rejects non-allowlisted destinations and logs every blocked attempt. `scheduled_work` runs through Reeve's job queue with declared time budgets, not arbitrary process scheduling.

## Tier system

Three tiers gating approval depth and runtime capabilities. The intent is not a walled garden — Tier 0 is approachable — but escalating rigor for capabilities that genuinely need it.

### Tier 0 — open, light review

Capabilities limited to the action-type registry and pre-defined projections; no network egress beyond Reeve's outbound proxy. These plugins are essentially agent extensions; the hypervisor does the work. Approval is days, automated checks plus a functional review.

Examples: a plugin that adds a new `propose_tenant_policy` rule key the operator can use, a plugin that surfaces a new tile on the operator dashboard summarizing review-queue stats.

### Tier 1 — medium review

Plugins that need custom action types, scheduled work, broader data access, or declared egress to specific external services. Manual review (~Shopify-level) — signed manifest, capability declarations enforced at install and at every invocation, security checklist, functional test. Approval 1–2 weeks.

Examples: a plugin that calls an external SMS-content classifier, a plugin that runs a nightly compliance audit against the events log.

### Tier 2 — Salesforce-Plus-equivalent

Plugins that touch payments, PII, healthcare data, or restricted regulatory contexts. SOC 2 attestation from author, security review by Reeve or contracted third-party, indemnification contract, direct Reeve relationship with the developer. Approval weeks-to-months.

Examples: a HIPAA-mode plugin handling PHI in transcripts, a payment-reconciliation plugin reading Stripe webhooks, a healthcare-billing plugin generating CPT-coded invoices.

Tier is partly self-declared and partly inferred. Any payment-touching capability auto-promotes to Tier 2. Any access to message bodies (vs metadata) auto-promotes to at least Tier 1. The approval process refuses manifests that under-declare their tier.

## What's never plugin-exposed regardless of tier

- **Hypervisor decision logic itself.** Plugins ADD policies; they never override the gate. The hypervisor's `decide()` and `decideWithPolicies()` are not extension points.
- **Tenant onboarding / provisioning.** `provision-tenant.ts` flow is first-party; plugins don't see new-tenant lifecycle.
- **Billing.** Plugin pricing is set in manifest and billed through Reeve's existing Stripe integration. Plugins don't see operator billing state, can't issue charges, can't initiate refunds against the platform-level subscription.
- **Stripe Connect KYC flows.** Plugins don't see operator KYC state.
- **Operator authentication / session management.** Plugins run inside operator-authenticated requests but don't observe auth state directly.
- **Cross-tenant queries.** Don't exist anyway (RLS prevents them); explicit prohibition belt-and-braces.
- **Direct Postgres roles.** Only `reeve` (NOBYPASSRLS application role) and `reeve_auth` (BYPASSRLS auth-flow role) exist. No plugin role; plugins access state through projection APIs only.
- **Telnyx number provisioning and similar cost-bearing operations.** Fraud vector if a plugin can order numbers; first-party only.
- **The events table itself.** Plugins read projections of events, not the raw events table. The append-only invariant is preserved by keeping write authority away from plugins entirely.

## Runtime enforcement

Manifest declarations are enforced in three places:

1. **Install time.** The operator approves the rendered capability list in plain English. The runtime validates the manifest signature and checks that declared capabilities are coherent (no T0 plugin requesting Tier-2 capabilities).
2. **Every invocation.** When a plugin tries to propose an action, read a projection, or open an outbound connection, the runtime checks the request against the installed manifest. Out-of-scope requests are refused with a logged reason (and surface in the per-plugin audit dashboard the operator sees).
3. **Periodic reconciliation.** A nightly job confirms that no plugin has been silently granted capabilities outside its manifest (defense against runtime bugs in the enforcement layer itself).

## Operator-protection UX

The threat model includes operators who *want* to install something cool with good marketing and aren't equipped to evaluate the security implications. The UX has to do that evaluation for them.

- **Install screen.** Capability declarations rendered in plain English, NOT JSON. *"This plugin will: read your inbound messages tagged 'medical'. It will not: send messages on your behalf, access payment data, modify customer records, or send data outside Reeve except to api.hipaa-checker.example."* The "will not" list is as important as the "will" list — it tells the operator what the plugin *can't* do, which is more relevant than what it claims to do.
- **Audit dashboard.** Per-plugin slice showing last 30 days of invocations. *"hipaa-compliance plugin: 1,247 message reads, 4 actions blocked, 0 actions proposed, 12 nightly audits run, 0 outbound calls failed."* Actionable. Reviewable.
- **One-click uninstall.** Integrates with the existing compliance gateway. Uninstall triggers (a) plugin removal, (b) automatic delete of plugin-keyspace data, (c) revocation of network-egress allowlist entries, (d) audit-record event with the uninstall reason.
- **Plugin badging.** Tier visible to the operator. Tier-2 plugins display security review attestation and developer identity verification.

## Liability framing per tier

The hypervisor + audit log helps with assigning blame after an incident, but it doesn't relieve Reeve of platform responsibility.

- **Tier 0:** developer disclaim. Shopify-style ToS clause. The operator trusts the developer; Reeve ran a security checklist; if the plugin causes harm, the operator's recourse is against the developer.
- **Tier 1:** developer indemnity contract. Floor liability levels (e.g., "developer must carry $100k E&O insurance"). The contract gives Reeve the right to terminate the developer's listing for cause.
- **Tier 2:** Reeve-and-developer joint indemnification. Reeve has kill-switch authority — can disable a published plugin globally without operator action if a security incident occurs. The developer carries SOC 2 attestation and signs an indemnity contract with floor levels.

The lawyer conversation is a v1.5 prerequisite, not a v0 one. But the tier framing should constrain the lawyer conversation: each tier is a different contract template.

## Open questions

- **Pricing model and revenue share.** Shopify is at 0%/15%; Salesforce is at 15%/$7.5k floor; Slack is at 0%. Reeve's billing infrastructure already exists, so the engineering cost of any model is low. The economic question is what attracts good developers without taxing operators. Defer to v1.5 with the design partner data informing the call.
- **Approval gate funding.** Tier 2 reviews are expensive. Salesforce charges $750-$2,500 per review and renews every 3 years. Reeve might charge T2 authors directly, eat the cost as a marketplace investment, or find a hybrid model. Decide alongside pricing.
- **Discovery and curation.** Which plugins surface to which operators? Reeve has signal (operator's vertical, current installed set, review-queue patterns) that competitors don't, but using it well is its own product. Defer.
- **Cross-plugin interaction policy.** Two plugins want to coordinate (a HIPAA-flagger plugin tagging messages that a HIPAA-redactor plugin then handles). Today they can't talk to each other except via the events log. Worth designing a sanctioned mechanism before the marketplace forces an unsanctioned one.
- **Plugin updates and versioning.** Is auto-update on by default? Pinned versions per operator? Mandatory updates for security fixes? Salesforce ships managed packages with admin-controlled update timing; that pattern probably fits Reeve too.

## Reading order for the eventual implementation

Once the gating criterion is met (≥3 operators with conflicting compliance needs requesting the same plugin shape), the implementation should follow this order:

1. Manifest schema spec + signing infrastructure
2. Runtime enforcement (egress proxy, projection API, scheduled-work sandbox)
3. Tier 0 SDK + first-party reference plugin (built by Reeve to validate the contract before opening the surface to outside developers)
4. Operator install UX + per-plugin audit dashboard
5. Tier 1 approval gate process
6. First three external T1 plugins (the demand signal that opened the gate)
7. Tier 2 contracts + SOC 2 review process
8. T2 plugin

Each step is gated on the prior one being stable in production for at least 30 days. The threat model is defense in depth; rushing any layer collapses the depth.

---

This document will rot if we ship the SDK and forget to revisit. When v1.5 opens, this is the first design doc to re-read; if any decision in it no longer holds, edit the doc before writing the code.
