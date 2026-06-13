# Reeve — Feature & Gap Assessment (Gemini)

> Reference input for Reeve, saved 2026-06-13. Gemini's item-by-item assessment of Reeve's
> features and a gap analysis vs broader market needs. Verbatim; lightly cleaned.

---

Based on the operational pain points outlined in the micro-enterprise analysis, Reeve (reeve.tools) is positioned as a hyper-focused AI operations layer specifically designed for 1-to-3-person service businesses. Rather than acting as a traditional software dashboard, it functions as a digital colleague that handles the administrative periphery while the operator performs the physical labor.

Here is an item-by-item assessment of Reeve's features, followed by a gap analysis comparing it to broader market needs.

## Item-by-Item Assessment of Features and Capabilities

### 1. The "Phase Model" (Human-in-the-Loop AI)

- **Capability:** Reeve does not launch with full autonomy. It uses a phased system: Phase 1 places every AI-drafted reply, booking, or quote into a review queue for the operator to approve, edit, or reject. After 30 days of clean operation, routine actions advance to Phase 3 (autonomous), while consequential actions remain gated.
- **Strength & Value:** This is Reeve's strongest differentiator. It directly solves the primary anxiety of adopting AI: the fear of "hallucinations" where a bot promises a customer an impossible price or service. By starting with zero authority, it allows the AI to learn the operator's tacit knowledge without risking the business's reputation.

### 2. Omnichannel Service Intake and Scheduling

- **Capability:** Reeve answers phone calls, texts, and emails, asking context-gathering questions (address, problem, urgency) and booking slots directly based on the operator's actual calendar availability.
- **Applicability:** Extremely high for "hard trades" (plumbers, HVAC, electricians). As noted earlier, the time spent answering calls while under a sink — or the revenue lost to a missed call — is a massive burden. Reeve allows the operator to stay in a "flow state" while capturing inbound leads instantly.

### 3. Trade-Specific Triage and Scope-Capping

- **Capability:** The system runs specific logic based on the trade. For handymen, it requests photos before quoting. For appliance repair, it refuses to book or order parts without the machine's model and serial number. For deck builders, it flags jobs requiring city permits and refuses to auto-quote them.
- **Strength & Value:** This eliminates "windshield time" and non-billable diagnostic conversations. By triaging out jobs that are too large, lack necessary parts, or require specific licensing, it protects the operator's schedule and profit margins.

### 4. Automated Invoicing and Collections

- **Capability:** Reeve generates and sends invoices via Stripe the same day a job is completed, and it automatically deploys polite nudges at two weeks overdue, escalating to firmer reminders at 30 days.
- **Applicability:** Directly solves the delayed "estimate-to-cash cycle" and the awkwardness of manual debt collection, ensuring solopreneurs get paid faster without spending hours chasing clients.

### 5. Pricing Model

- **Capability:** Pricing is usage-based, starting at $50 per month, with most operators paying between $50 and $100 monthly.
- **Value:** Highly accessible for "cash-light" micro-businesses that cannot afford the steep monthly subscriptions of enterprise-level Field Service Management (FSM) software.

## Gap Analysis: Where Reeve Falls Short

While Reeve is highly effective at acting as a front-line administrative shield, it exhibits several gaps when compared to the comprehensive needs of the broader micro-business ecosystem:

- **Lack of Fleet Routing and GPS Logistics:** Reeve handles calendar slots but does not appear to offer dynamic, map-based route optimization, live traffic predictions, or GPS fleet tracking. Trades with dense, multi-stop daily routes (like landscaping or mobile pet grooming) would still face geographic inefficiencies compared to platforms like Housecall Pro or MoeGo.
- **No Top-of-Funnel Marketing Automation:** Reeve manages inbound requests but does not feature proactive marketing tools, such as automated social media posting, directory listings, or marketplace lead generation, which are core features of platforms like Thryv or Booksy.
- **Absence of Deep Project Management:** For creatives, freelancers, or high-end contractors managing multi-week projects, Reeve lacks complex project management tools like Kanban boards, Gantt charts, or deeply customized client portals found in Dubsado or HoneyBook.
- **Not Built for Regulatory Compliance:** Reeve is not equipped to handle the strict compliance and medical billing requirements of sectors like home healthcare, lacking Electronic Visit Verification (EVV) or Medicaid billing integration.
- **Strictly Limited Scale:** Reeve explicitly states it is an operations layer for "one-to-three-person service businesses" where the operator is the bottleneck. It is not designed to scale into a multi-truck enterprise or handle complex, multi-tiered human resources and payroll.

## Conclusion

Reeve is an exceptionally well-designed tool for its exact target demographic: the solo tradesperson drowning in their inbox and missing calls while on the job. Its "Phase Model" for building AI trust is a standout feature. However, businesses that require complex geographic routing, deep marketing tools, or multi-phase project management will find the platform too narrow in scope.

---

## Reeve implications (annotation)

- Gemini's gap list (fleet routing/GPS, marketing/lead-gen, deep PM, regulatory/EVV, scale ceiling) **corroborates Claude's assessment** — routing and lead-gen are the recurring "biggest miss" across analyses. The deep-think must decide which are *deliberate boundaries* (marketing, scale, EVV) vs *roadmap gaps* (routing for mobile verticals).
- Note the optimistic framing of capabilities Reeve has *deferred*: Gemini describes "Reeve answers phone calls" and trade-specific triage as built; Claude's deeper read flags live voice as deferred (voicemail→SMS) and triage as policy-driven. Reconcile claimed-vs-shipped during the gap re-audit.
