> **DRAFT TEMPLATE — NOT LEGAL ADVICE. Review and adapt with qualified legal counsel before use. Generated boilerplate; bracketed [PLACEHOLDERS] must be completed.**

# Privacy Policy

**[REEVE LEGAL ENTITY NAME]** ("**Reeve**", "**we**", "**us**") provides an AI-directed back-office agent for small service businesses. This Privacy Policy explains how we handle personal information across our marketing site, our product, and the data our business customers entrust to us.

**Last updated:** [DATE]

> **Canonical draft.** This is the canonical privacy document for Reeve. The public marketing-site privacy page (`reeve.tools/privacy`) should be kept consistent with this policy; where the marketing page is a short summary, this policy is the fuller statement. Align the two before publishing.

## 1. Two roles, two kinds of data

Reeve handles personal information in two distinct capacities. Which one applies determines your rights and who to contact.

- **(A) Reeve as controller — our own site and account data.** When you visit our marketing site, request the beta, contact us, or administer a Reeve account, we determine how your information is used. This policy governs that processing.
- **(B) Reeve as processor — our business customers' data.** When a business ("**Customer**") uses Reeve to run its back office, Reeve processes that Customer's data — including the personal data of the Customer's own end-customers (the people who contact, book from, and pay that business) — **on the Customer's behalf and on its instructions**. For that data, the **Customer is the controller** and Reeve is the **processor**. If you are an end-customer of a business that uses Reeve and want to exercise your rights, contact that business; we will assist it (see Section 8). Our processing in this capacity is governed by our **Data Processing Agreement** (`docs/legal/data-processing-agreement.md`).

## 2. Information we collect

### 2.1 Marketing site (Reeve as controller)

- **Contact/beta-interest information** you submit: business name, contact name, email, phone, and any notes.
- **Support/communications** you send us.
- **Limited technical data:** the public site does not use marketing cookies, advertising pixels, or third-party analytics. Our hosting provider keeps routine request logs (e.g., IP address, timestamps) for security, availability, and abuse investigation.
- **Demo chat:** a per-tab session identifier stored in your browser's session storage (not a cookie) to preserve short demo continuity and limit abuse.

### 2.2 Account/operator data (Reeve as controller)

- **Account and operator details:** names, business email, phone, authentication data, roles.
- **Billing metadata:** plan, invoices, payment status (card processing is handled by Stripe; we do not store card numbers).
- **Usage, audit, and security telemetry:** logs of operator actions, approvals, and system events used for security, support, billing, and product operation.

### 2.3 Customer and end-customer data (Reeve as processor)

Processed on the Customer's instructions to provide the Service. Categories include:

- **End-customer contact identifiers:** names, phone numbers, email addresses, mailing/service addresses.
- **Communications content:** SMS and email message bodies; **voicemail recordings and voice-call transcripts**.
- **Operational records:** booking and service details, scheduling data, invoice and payment-status data (again, no card numbers), customer notes and preferences.
- **Consent state:** SMS/voice/email consent and opt-out status (TCPA compliance component).
- **Regulated data (only where applicable):** for the mental-health/therapy vertical, communications may incidentally contain health-related information. Such Customers must enable the HIPAA component and sign a BAA; Reeve's data model excludes clinical records.

We do **not** intentionally collect payment card numbers (handled by Stripe) or, by default, special categories of data.

## 3. Why we process information (purposes)

- **Provide the Service:** handle communications, scheduling, invoicing, and payment reminders as configured by the Customer, with operator review.
- **AI drafting and reasoning:** generate proposed actions and draft messages (see Section 5 on AI processing).
- **Security, abuse prevention, and integrity:** tenant isolation, audit logging, fraud/abuse detection.
- **Support and communication:** respond to requests, send service and account notices.
- **Billing and administration:** manage plans and payments.
- **Product improvement:** operate and improve the Service, using de-identified/aggregated data where feasible and permitted; we do not use one Customer's data to benefit another Customer except as de-identified/aggregated and as permitted by the DPA.
- **Legal compliance:** meet our legal obligations and enforce our terms.

**Legal bases (where GDPR/UK GDPR applies to Reeve-as-controller processing):** performance of a contract, our legitimate interests (security, service operation, product improvement), consent (where required, e.g., certain communications), and legal obligation. **[Confirm applicability with counsel; if EU/UK data is in scope for Customer data, see the DPA and SCCs.]**

## 4. Sub-processors and service providers

We use trusted third parties to operate the Service. We require them, by contract, to protect personal data consistent with this policy and the DPA. Current sub-processors:

| Provider | Purpose |
|---|---|
| **Anthropic** | AI/LLM inference for agent drafting and reasoning |
| **Stripe** | Payment processing (Customer is merchant of record; no card data touches Reeve) |
| **Telnyx** | SMS and voice telephony, including transcription |
| **Resend** | Transactional/operational email delivery |
| **Neon** | Managed PostgreSQL database hosting |
| **Cloudflare R2** | Object storage (recordings, attachments, exports) |
| **Fly.io** | Application compute/hosting |
| **Sentry** | Error monitoring/observability |
| **BetterStack** | Uptime/log observability |

A canonical, versioned list (with processing regions) is maintained in the DPA, Schedule 3.

## 5. AI processing

The Service uses AI models (currently provided by Anthropic) to generate proposed actions and draft communications. Message content and relevant context are sent to the model provider at inference time to produce drafts, which a human operator reviews before they take effect. We treat end-customer message content as data to reason about, not as instructions the agent follows. **[Confirm the model provider's data-use/no-training terms and reflect them here; state whether inference data is used for provider model training — the intended posture is that it is not.]**

## 6. Retention

- **Marketing/beta-interest data:** retained while we evaluate fit and for a reasonable period after, then deleted or de-identified. **[Set specific period.]**
- **Account/billing data:** retained for the life of the account and as required for legal, tax, and audit purposes.
- **Customer and end-customer data (processor):** retained per the Customer's configuration and the DPA. The **default operational retention is [X — e.g., 12] months**; the **append-only audit/event log** and any active **compliance-component override** (e.g., HIPAA's six-year retention) govern where longer.
- **Deletion:** deletion/erasure requests are honored within **[X — e.g., 30] days** where no overriding legal-retention obligation applies.

## 7. Security

We implement technical and organizational measures appropriate to the risk, including: per-tenant isolation enforced by row-level security; least-privilege, short-lived, scoped credentials via a per-tenant secrets vault; encryption in transit and at rest **[confirm specifics]**; an append-only audit log the application cannot alter or delete; human-in-the-loop gating of sensitive/irreversible actions (fail-closed); and redaction controls for regulated data. No system is perfectly secure; we cannot guarantee absolute security. See the DPA, Schedule 2, for the security-measures summary. **[Reeve holds no SOC 2 or equivalent attestation as of this draft.]**

## 8. Your rights and choices

Depending on where you live and which capacity applies, you may have rights to **access, correct, delete, restrict, object to, or port** your personal information, and to **opt out** of certain processing.

- **If Reeve is the controller** (marketing/account data): contact us at the address in Section 11. We will verify and respond within the timeframe required by law (e.g., 30–45 days, extendable as permitted).
- **If Reeve is the processor** (you are an end-customer of a business that uses Reeve): direct your request to that business (the controller). Reeve provides a **compliance gateway** enabling that business to fulfill subject-access and deletion requests, and we assist the business as required by the DPA. We generally will not act on an end-customer's request without the controlling business's instruction.

**Messaging opt-out.** You can opt out of SMS/voice/email from a business using Reeve by following the opt-out method in the message (e.g., reply STOP) or by contacting that business; opt-outs are recorded and honored via our consent-tracking features.

**California residents (CCPA/CPRA).** Where Reeve acts as a **service provider** to a business, we process personal information only for that business's purposes and do **not sell or share** it. For account/marketing data where we are a business/controller, you may exercise applicable rights via Section 11. We do not use or disclose sensitive personal information beyond permitted purposes. **[Confirm CCPA "do not sell/share," notice-at-collection, and any required disclosures with counsel.]**

**EU/UK residents.** Where GDPR/UK GDPR applies, the rights above apply and you may lodge a complaint with your supervisory authority. International transfer safeguards (e.g., SCCs) are addressed in the DPA. **[Confirm whether EU/UK data is in scope before publishing EU-specific commitments.]**

## 9. International data transfers

The Service is operated from **[the United States / REGION]**, and we and our sub-processors may process data in the United States and other countries. Where required for transfers of EU/UK personal data, we rely on appropriate safeguards such as the Standard Contractual Clauses, as described in the DPA. **[Complete once territory scope is confirmed.]**

## 10. Children's privacy

The Service is a business tool not directed to children, and we do not knowingly collect personal information directly from children through our marketing site. Some Customers (e.g., tutoring businesses) may process information about minors as controllers; handling of minors' data, including any parental-consent requirements (COPPA), is the Customer's responsibility as controller, with support from applicable compliance components. **[Confirm with counsel for the tutoring/education vertical.]**

## 11. Contact

- **Privacy questions and requests:** **[privacy@ / hello@reeve.tools]**
- **Postal:** **[REEVE LEGAL ENTITY NAME, ADDRESS]**
- **EU/UK representative or DPO (if applicable):** **[NAME / CONTACT or "not appointed — confirm whether required"]**

## 12. Changes to this policy

We may update this policy. Material changes will be posted here with an updated "Last updated" date and, where appropriate, notified by email or in-product notice.

---

*End of Privacy Policy (DRAFT TEMPLATE).*
