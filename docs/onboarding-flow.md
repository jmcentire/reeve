# Reeve Tenant Onboarding Flow

The path from "operator visits reeve.tools" to "operator is live in Phase 1." Three variants: the smooth path (operator has Google Workspace + QuickBooks Online + Stripe + a website), the bare-metal path (operator has none of those), and the design-partner concierge variant for v0.

Onboarding is one of the most important UX surfaces. It is also the only place where the AI-native interaction model bends — some steps (Stripe KYC, OAuth consent) are vendor-controlled forms we cannot replace with conversation. We minimize those, and use conversation everywhere we can. Cross-references: [architecture.md](architecture.md), [build-plan.md](build-plan.md), [risk-register.md](risk-register.md).

## Onboarding Principles

- **Conversational by default**. Where reeve controls the surface, the operator interacts with the onboarding agent in chat. The agent gathers what it needs, explains what's happening, and queues consent prompts only when the vendor requires a full-screen redirect.
- **Minimum friction at the top, complexity earned downstream**. The first 3 minutes ask only what's needed to spin up the empty tenant. Everything else (imports, pricing model, channel routing) happens after the operator is already invested.
- **Visible progress**. Every state transition shows the operator what's done and what's left. No silent loading screens.
- **Reversible**. Until the operator goes live in Phase 1, every action is reversible. The operator can back out and disconnect any vendor without losing the tenant or any other state.
- **Trustworthy by default**. Phase 1 expectation is set truthfully (per kindex directive `d5377bd5fb42`): "for the first 30 days, you spend 20-40 minutes a day approving the assistant's drafts. After that, the workload drops as the assistant learns your style."
- **Teaching, not configuring**. Reeve is not a tool you set up and use; it is an apprentice you train by observation. The cultural shift required is the same shift any AI or robotic system asks of its principal: teach, observe, correct, trust. Operators who expect demo → setup → done are mismatched to reeve's adoption shape. Operators who expect to spend a month teaching, with the apprentice getting genuinely better at *their* practice, are reeve's people. Onboarding messaging makes this distinction explicit and offers a non-defensive exit ("if you want a system that works out of the box without training, reeve isn't ready for you yet — and may never be the shape you want; that's fine"). The honest framing earns the right operators and saves everyone time on the wrong ones.

## Smooth Path

**Profile**: operator has Google Workspace (or personal Gmail), an existing business website, QuickBooks Online for bookkeeping, and an active Stripe account or willingness to onboard.

**Estimated total time**: 30-45 minutes from first visit to live in Phase 1, plus an hour reviewing the imported pricing model.

### Step 1 — Marketing Page → "Talk to Us" (1 min)

The operator visits reeve.tools. Single-page, no marketing fluff: headline ("Software you talk to"), three sentences explaining what reeve does, two screenshots (review queue + chat interface), the price ("$75/month covers most operators; tiers for higher volume"), and a "Talk to us" form.

Form fields: name, business name, contact email, phone, one-line description of what their business does, optional URL of their existing website.

On submit: an account is created in pending status; a magic link is emailed to the operator.

### Step 2 — Magic Link → Tenant Created (2 min)

Operator clicks the link in their email. Lands on the conversational onboarding agent — a chat interface, not a form.

Onboarding agent: "Welcome. I'm setting up your reeve tenant now. Tell me a bit about how you do business — when you're booked, do you usually go to the customer's location, or do they come to you?"

Operator answers in plain English. The agent collects:

- Business hours (parsed from "we work weekdays 8 to 5, Saturday mornings sometimes")
- Service area (parsed from "we cover most of Oklahoma City and the suburbs")
- Service types (parsed loosely; firmed up after the QuickBooks import)
- Time zone (auto-detected, confirmed)

The agent persists each answer to the tenant config table. The conversation feels like an intake call with a friendly admin, not a form.

### Step 3 — Connect Your Tools (10 min)

The agent: "I can save you a lot of typing if I can read your existing data. Can I connect to:
- Your Google account, for calendar and email?
- Your QuickBooks Online, for past customers and invoices?
- Your Stripe account, so customers can pay?"

The operator sees three buttons: "Connect Google", "Connect QuickBooks", "Connect Stripe."

Each opens the vendor's standard OAuth consent screen in a new tab. On return, the operator's tenant has the credentials in the Signet vault and the agent says "Got it" + a checkmark next to that item.

For Stripe specifically, the operator goes through Stripe Connect Express onboarding. This includes Stripe's KYC questions (legal name, address, EIN or SSN, business bank account). 10-15 minutes inside Stripe's own UI; reeve cannot shorten this. We can only set expectations: "Stripe will ask for some legal details; this is required for us to handle payments. Set aside 15 minutes."

### Step 4 — Pick Your Reeve Phone Number (1 min)

The agent: "What area code do you want for your reeve number? Or pick from these suggestions based on your service area: 405-XXX-XXXX, 580-XXX-XXXX..."

Operator picks. We provision a Plivo subaccount and number under our master account. Operator never sees Plivo. The number is theirs as long as they're a tenant.

The agent explains: "When customers call this number, I'll answer (or transcribe and route to your review queue). When you want to forward your existing business line to it, here's how — [setup instructions for the operator's existing carrier]."

### Step 5 — Import Your History (5-15 min depending on data size)

The agent: "Importing your QuickBooks customers and invoices now. This usually takes a few minutes."

Background job runs. Progress streams to the chat:
- "Pulled 247 customers from QuickBooks."
- "Pulled 1,142 past services. I noticed about 30 services that look similar to others — I'll show you those for review."
- "Pulled 89 outstanding invoices totaling $12,400."
- "Pulled 312 Stripe charges. 297 match QuickBooks customers cleanly; 15 don't — I'll flag those."
- "Looking at your website now to figure out your pricing..."

When done: "I've drafted your pricing model based on what I saw on your site and your past invoices. Want to review now, or keep going and come back to this?"

### Step 6 — Review the Pricing Model (15-30 min)

The agent renders an inferred pricing model in chat. Each service has the agent's best guess at the price, basis, and any conditional rules.

The operator reviews each line. Either accepts ("looks right"), corrects in plain English ("emergency calls are $250 minimum, not $150"), or flags for later ("not sure, leave it open").

This step is critical (per [risk-register.md](risk-register.md) R-05) and cannot be skipped — going live with a wrong pricing model causes immediate trust loss the first time the agent quotes a customer.

### Step 7 — Forward Your Number and Go Live (5 min)

The agent: "Almost done. Forward your existing business number to your reeve number — here's how for [common carriers]. Once that's done, click the button below and we go live in Phase 1."

The operator forwards. Clicks the button.

The agent: "You're live. Every message and call from your customers will land in my queue. I'll draft responses based on your pricing and rules; you'll see them in the review queue. We'll do this together for about 30 days while I learn how you handle things, then I take over more and more. Sound good?"

End of onboarding. Tenant is live in Phase 1.

## Bare-Metal Path

**Profile**: operator has none of: Google Workspace, QuickBooks Online, Stripe, a website. Or they're not sure what they have. Or they have only a personal Gmail account and a paper invoice book.

**Estimated total time**: 90-120 minutes from first visit to live in Phase 1, much of it spent in vendor signup flows we cannot avoid.

### What's Different from the Smooth Path

The bare-metal operator goes through the same conversational onboarding, but step 3 (Connect Your Tools) becomes a longer guided detour through vendor signups before any reeve-specific setup happens.

### Vendor Setup Sequence (in order)

1. **Email**: if the operator has personal Gmail, that works for v0. Workspace is recommended but not required. If they have nothing, walk them through creating a free personal Gmail account at gmail.com.

2. **Website**: optional but recommended for the pricing-scrape bootstrap. If the operator has nothing:
   - **Recommended option**: a one-page Squarespace site under their own domain. Squarespace charges ~$16-23/month for the simplest plan. Reeve does NOT bundle this — operator pays Squarespace directly. We recommend it because it's the lowest-friction vendor that gets a working business website live in under an hour.
   - **Alternative for the truly minimum-cost path**: a free Google Sites page. Looks rough but functional. Free.
   - **Defer option**: skip a website entirely. The agent will work without one; it just won't have a pricing-scrape source. The operator types their pricing model into chat instead.
   - **Affiliate consideration**: investigate a Squarespace partner / affiliate program; for v0 ignore, for v0.1+ pursue if the volume justifies it.

3. **Bookkeeping**: if no QuickBooks Online, the operator can:
   - Sign up for QuickBooks Online (~$30-90/month depending on tier). Recommended for any operator who already keeps any books.
   - Skip bookkeeping entirely; reeve becomes their bookkeeping (in v1+; for v0, manual CSV upload of past customers if they have one, or starting fresh with no history).
   - Use a different bookkeeping tool — only if they're committed to it; v0 does not import from anything other than QBO + Stripe + CSV.

4. **Payments**: Stripe Connect is non-negotiable for v0. Walk the operator through Stripe Connect Express signup. If they don't have:
   - **A business bank account**: they need one. Recommend a low-friction one (Mercury for online-only, or their existing personal-banking provider's small-business account). 1-3 days to open.
   - **An EIN**: technically optional for sole proprietors but recommended. Apply at irs.gov for free, takes 10 minutes online for US operators with an SSN.
   - **A business address**: home address is fine for sole proprietors.
   - If KYC fails for any reason (per [risk-register.md](risk-register.md) R-01), document the graceful-failure path explicitly: tenant goes live without payment processing; payment links are placeholders; operator collects via Square Invoice or Venmo until the path forward is clear.

5. **Domain (for email and brand)**: optional. If the operator wants `hello@theirbusiness.com` instead of a personal Gmail address, recommend Cloudflare or Namecheap for the registration (~$10-15/year) and a Google Workspace plan for the email (~$6/user/month). Defer this to "after you're live" unless the operator pushes for it.

The bare-metal path is intentionally a guided checklist, not pure conversation, because the vendor signups have hard steps the operator must do in their browser. The agent's role is to track which step the operator is on, answer questions, and re-engage if the operator drops off mid-flow.

### Bare-Metal Realism

For v0, manual concierge support during the bare-metal path is mandatory. The founder is on the phone or video with the operator for the parts that go off-script (Stripe KYC questions the operator doesn't know how to answer, missing EIN, bank account that doesn't link to Stripe, etc.). 

This is not scalable. The bare-metal path becomes self-serve only when:
- v0.1 has more refined error-recovery flows for KYC failures
- v0.5+ has automated tooling for common stuck states (e.g., "your EIN was rejected — here's how to apply for one")
- v1 may exclude the bare-metal segment entirely if the support cost outweighs the revenue, focusing instead on operators who already have at least Stripe.

## Design-Partner Concierge Variant (v0 Specific)

For the first 1-3 design partners, onboarding is fully concierge. The founder is in the room.

### What's Different

- **The marketing form is bypassed**. The first design partners are recruited by hand — operators the founder knows or has been introduced to. There is no "talk to us" submission for them.
- **The conversational onboarding agent is partially-built or stubbed**. Wherever the agent isn't ready, the founder asks the questions in person and types the operator's answers into the system manually.
- **Vendor signups happen with the founder watching**. Stripe Connect KYC, especially. The founder is on a screen-share or in person while the operator goes through it. This catches problems early and builds rapport.
- **The pricing-model review is a 1-2 hour session**. The founder sits with the operator, walks through every pricing line, captures corrections live, and validates the agent's first few drafts together.
- **The first 7 days post-launch are intensive**. The founder is on call for the operator with response time measured in minutes. Bugs and confusion get fixed same-day. The operator's confidence builds.
- **No SLA, but unlimited founder access**. The design partner gets the founder's personal phone number; this is unsustainable beyond 3 design partners, and that's the point.

### What Concierge Optimizes For

- Building the right product. The first design partner's reactions are the highest-signal feedback the founder will ever get on the product.
- Building trust. The design partner becomes the founder's first reference, first testimonial, and the first node of the word-of-mouth network reeve relies on.
- Stress-testing onboarding. Every confusion, error, or workaround the founder hits during concierge is a known issue to fix before self-serve onboarding ships in v0.1.

## Self-Serve Signup (v0.1+)

After the design partner is stable in production for 30+ days and the founder has documented every concierge intervention, self-serve signup turns on. This means:

- The "talk to us" marketing form becomes a real signup form (with optional human follow-up if requested).
- The conversational onboarding agent handles the smooth path end-to-end without founder intervention. Stuck states (Stripe KYC failure, OAuth glitches, network errors) escalate to email-the-founder rather than failing silently.
- The bare-metal path may still require founder concierge for some operators, but the agent's tooling is good enough that simpler bare-metal paths (operator already has Stripe and Gmail, only needs a website) self-serve cleanly.

The decision to flip self-serve on is binary: either the system is ready for tenant two without the founder rebuilding parts of the system, or it isn't. Don't ship self-serve onboarding gradually — it either works or it doesn't.

## Open Questions on Onboarding

- **Affiliate / partnership with Squarespace** for the bare-metal path. Investigate v0.1; pursue v1 if volume justifies.
- **Affiliate with QuickBooks Online or alternatives** for operators without bookkeeping. Same.
- **Wait-list vs. open signup** for v0.1. If tenant-onboarding-cost-per-tenant is still high, wait-list keeps quality high. If cost has dropped, open signup. Decide quarterly.
- **Industry-specific onboarding paths**. The architecture is vertical-agnostic, but the *intake questions* may benefit from industry-specific defaults (e.g., HVAC operators get questions about service contracts; hair stylists get questions about rebook intervals). Defer this to v0.5+ once the apprentice has corpus from operators across multiple industries.
- **Multi-language onboarding**. Defer to v1+. v0 is English-only.

## Onboarding Failure Modes

The onboarding flow has well-defined exit points where the operator can drop off without going live. Each is logged as an event for funnel analysis:

- **Drop off after marketing form**: operator never clicks the magic link.
- **Drop off during conversational agent**: operator stops engaging mid-conversation.
- **Drop off at Stripe KYC**: operator opens Stripe but doesn't complete KYC.
- **Drop off at pricing review**: operator gets to the post-import pricing review and can't or won't engage with corrections.
- **Drop off at "go live"**: operator completes everything except forwarding their number.

Each drop-off triggers a follow-up email from the founder (v0 manual; v0.1+ automated). The follow-up acknowledges where they stopped, offers to help if they got stuck, and asks for feedback. Drop-off feedback is the highest-signal product input from non-customers.
