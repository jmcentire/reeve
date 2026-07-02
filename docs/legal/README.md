> **DRAFT TEMPLATE — NOT LEGAL ADVICE. Review and adapt with qualified legal counsel before use. Generated boilerplate; bracketed [PLACEHOLDERS] must be completed.**

# Reeve Legal Documents — Index

This directory holds **draft, boilerplate** legal documents for reeve. They are **starting-point templates** generated to give a founder a coherent, mutually consistent base to refine **with qualified legal counsel**. None of these documents is legal advice, and none should be executed, published, or relied upon until a lawyer has reviewed and adapted them and every `[BRACKETED PLACEHOLDER]` has been completed.

Read this alongside the grounding docs: `docs/architecture.md`, `docs/role-and-scenarios.md`, and `docs/compliance-components.md`.

## What each document is

| File | One-line summary |
|---|---|
| [`design-partner-agreement.md`](design-partner-agreement.md) | Pilot agreement for onboarding a design partner: scope, term/termination, AS-IS/beta with no warranties, liability cap, data roles (partner = controller, reeve = processor; cross-references the DPA), NDA/confidentiality, feedback license, fees (or no-fee pilot), IP, governing law. |
| [`data-processing-agreement.md`](data-processing-agreement.md) | DPA with reeve as processor: GDPR/CCPA definitions and roles, processor obligations (process-on-instructions, confidentiality, security, data-subject-request assistance, breach notice within `[X]` hours, deletion/return), the sub-processor list, international-transfer/SCC note, audit rights, and schedules of data categories + purposes. Includes a CCPA/CPRA service-provider addendum and a GDPR/SCC note. |
| [`terms-of-service.md`](terms-of-service.md) | Business-customer-facing ToS: acceptable use, the operator-in-the-loop model and customer responsibility for approving actions, TCPA/messaging-consent obligations, no-warranty/limitation-of-liability, payment terms, suspension/termination, changes. |
| [`privacy-policy.md`](privacy-policy.md) | Canonical privacy policy: the controller/processor split, what data reeve collects and processes (for the business and its end-customers), why, sub-processors, retention, data-subject rights (access/delete via the compliance gateway), AI processing, security, and contact. The marketing-site `/privacy` page should be aligned to this. |

**How they fit together:** the Design Partner Agreement is the pilot contract; it incorporates the **DPA** (data protection) and the **Terms of Service** (use of the product); the **Privacy Policy** is the public-facing statement that the DPA operationalizes. Order of precedence on data protection: DPA → SCCs (if applicable) → Design Partner Agreement / ToS.

## Founder checklist — open items before these are usable

- [ ] **Qualified counsel review of every document.** These are boilerplate. A lawyer must review and adapt them — especially the liability caps, indemnities, warranty disclaimers, and the enforceability of any arbitration/class-waiver clause in your chosen jurisdiction.
- [ ] **Fill every `[PLACEHOLDER]`.** Legal entity name and type, addresses, effective dates, notice emails, term lengths, cure periods, breach-notification window `[X]` hours, sub-processor-change notice period, liability-cap figure, fee terms, and governing law/venue.
- [ ] **Decide governing-law jurisdiction and venue** (and whether to arbitrate). Populate it consistently across the DPA, Design Partner Agreement, and ToS.
- [ ] **PHI / mental-health vertical → BAA.** If you onboard the mental-health/therapy (or any HIPAA-covered) vertical, the standard DPA is **not** sufficient. You need the HIPAA compliance component **and** a counsel-reviewed, signed **Business Associate Agreement (BAA)** in place **before** the Service processes any PHI. Draft a BAA template (not included here) and treat "no signed BAA" as a hard block for that vertical. This vertical raises the legal bar the most (see below).
- [ ] **Confirm Stripe Connect keeps card data — and PCI-DSS — out of scope.** Verify that card numbers never traverse reeve's systems (Stripe-hosted flows only) so the "no cardholder data / PCI out of scope" statements in the DPA, ToS, and Privacy Policy hold true.
- [ ] **SCCs / EU scope.** Confirm whether any design partner serves EU/UK data subjects. If yes, complete the Standard Contractual Clauses (module selection + annexes) and the GDPR-specific commitments (representative/DPO, transfer safeguards). If no, keep EU operations out of scope for now and say so.
- [ ] **Execute sub-processor DPAs.** Confirm each sub-processor (Anthropic, Stripe, Telnyx, Resend, Neon, Cloudflare, Fly.io, Sentry, BetterStack) has a current DPA/sub-processor agreement executed, and that Schedule 3's purposes and processing **regions** are accurate.
- [ ] **Confirm the AI model-provider data-use posture.** State clearly (and verify against Anthropic's terms) whether inference data is used for provider model training — the intended posture is that it is not — and reflect it in the Privacy Policy (Section 5) and DPA.
- [ ] **Security measures.** Complete DPA Schedule 2 and Privacy Policy Section 7 against an actual security review (encryption specifics, backup/recovery, incident response, vulnerability management). Note honestly that reeve holds no SOC 2 or equivalent attestation yet.
- [ ] **Align the marketing-site `/privacy` page** (`reeve-tools/src/pages/privacy.astro`) with the canonical Privacy Policy here.
- [ ] **Retention numbers.** Set the concrete default-retention period, deletion SLA, and confirm the compliance-component overrides (e.g., HIPAA six-year) match implementation.
- [ ] **TCPA/consent operationalization.** Confirm the consent-tracking and opt-out features described in the docs match what's actually enforced (10DLC registration, STOP handling), since the ToS/DPA lean on them.

## Which vertical most raises the legal bar

The **mental-health / therapy (PHI) vertical** raises the legal bar the most. It brings reeve into **HIPAA / Business Associate** territory: it requires a signed BAA, the all-eight-layer HIPAA compliance component (stricter logging with message-body redaction, audit-on-read, extended six-year retention, tighter capability scoping, no clinical content in prompts), and materially higher breach-notification and security obligations. Do **not** onboard a PHI customer on the strength of the standard DPA alone. Secondary elevated-bar cases: the **tutoring/education vertical** (minors → COPPA/parental consent) and any **EU/UK** customers (GDPR + SCCs).

## Release-evidence mapping

These documents are the artifacts behind the release-evidence control **`legal_and_design_partner_authorization`** (`ops/release-evidence.json`), which is `required_for: ["production", "enterprise_claim"]` and, per that control's `allow_accepted: false`, **cannot be satisfied by self-attestation** — it needs the counsel-reviewed, executed documents (and, for the PHI vertical, a signed BAA) as evidence. Completing this checklist and attaching the finalized, signed documents is what moves that control from `pending` to satisfied.

---

*These are DRAFT templates. Get counsel. Do not execute or publish as-is.*
