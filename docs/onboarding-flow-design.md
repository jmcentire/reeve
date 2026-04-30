# Onboarding Flow Design

Status: design document. Build target: v0.5 (pre-launch, gates the second cohort of design partners).

`ops/scripts/provision-tenant.ts` is currently a founder-run CLI. The first design partner is being onboarded by hand. That's correct for the first one — concierge onboarding is a Sprint 8 feature, not a bug — but it doesn't scale to the second, third, or fifth, and the manual process leaves a gap where the operator has no shared mental model with the system. This doc designs the replacement: a guided, agent-driven web onboarding that does double duty as a setup process AND as the operator's first lesson in how Reeve thinks.

The honest goal: by the time setup is finished, the operator has done 4–5 approve/edit/reject cycles, has a working phone number, has connected the four data sources Reeve needs to be useful, has heard the agent's voice, and has internalized the Phase 1 contract. They walk into Phase 1 already knowing what's about to happen.

## Design principles

A few choices, made in writing so they don't drift during implementation:

**The onboarding IS the tutorial.** Most SaaS onboarding is a sequence of forms followed by a "watch this video" tutorial. Reeve's onboarding is a conversation with the agent — the same agent the operator will be working with for the next year — and the tutorial is what they learn by doing. The agent shows what it'll draft, asks the operator to approve or edit, learns from the correction, demonstrates the phase model, and moves on. The operator learns the paradigm by participating in it.

**Conversation, not forms.** A small business operator sitting at their phone is not going to fill out a 14-field form to set up an account. They will, however, answer "what's your business name?" followed by "what kinds of services do you offer?" The same data is collected; the experience is different. Where structured input is necessary (OAuth flows, phone-number selection, payment confirmation), it lands inline as a single rendered card, not as a form-mode interruption.

**Data-richness over data-purity.** Most onboarding tools require structured input (CSVs, normalized fields). Reeve is built around an LLM that reads unstructured text well, so the onboarding can ask for the messy version: "paste your services list, however you have it" or "what's your website URL?" and Reeve makes sense of it. The operator's effort drops; Reeve does the structuring work.

**Fail forward, not backward.** Every step in the flow should be skippable. If the operator doesn't have a website, the flow continues with a longer Q&A interview substituting for what the website would have provided. If they don't use Gmail, the flow continues without email integration (with a clear note that some capabilities will be reduced until email is connected). The onboarding flow is a checkpoint, not a gate.

**The phone number is the milestone.** The single most validating moment is the operator's first inbound call to their new number working. The flow ramps toward that moment and uses it as the "you're live" beat. Everything before is preparation; everything after is operation.

## The flow

Eight steps. Each step has a purpose, an interaction, and a data outcome.

### Step 1: First contact

**Purpose.** Establish that this is a conversation, not a form.

**Interaction.** Operator visits `app.reeve.tools`, signs in via magic link (Resend-delivered email; existing auth flow). Lands in a chat interface with a single message from the agent:

> "Hi, I'm Reeve. I'll help you set up everything I need to start handling your inbox. This will take about 20 minutes and at the end you'll have a phone number that customers can call. Let's start with: what's your business called?"

The operator types a reply.

**Data outcome.** `tenant.name` is set. The agent is now talking to a named entity, not a placeholder.

### Step 2: What you do

**Purpose.** Establish the vertical and the rough scope of work.

**Interaction.** The agent asks: "What kinds of services do you offer? Just type it however you'd describe it to a friend." The operator responds with messy text — "we do residential plumbing, mostly drain cleaning and water heater installs, occasional emergency calls, sometimes new construction rough-ins."

The agent reflects back what it understood: "So I'm hearing residential plumbing, drain work, water heaters, occasional emergencies, occasional new construction. Does that match what you'd want me to tell a customer who asks?" The operator confirms or corrects.

**Data outcome.** A `tenant_services` row that captures the services list in both raw and structured form. The structured version is what the agent quotes when answering FAQ; the raw form is the audit trail.

### Step 3: Where to find you online

**Purpose.** Pull in as much context as possible from the operator's existing web presence.

**Interaction.** "Do you have a website? If so, paste the URL and I'll read it for pricing, hours, and the way you describe what you do." The operator pastes a URL.

The pricing-bootstrap agent (Sprint 7) runs in the background — scrapes the site, extracts services, prices, hours, voice. While that's happening (a few seconds), the agent says: "Reading your site now. While I do — what's your phone number, the one you currently use for the business? I'm not going to take it over yet, but I want to know what I'm working with."

When the scrape finishes, the agent reflects back: "From your site, I see you charge $X for a water heater install and $Y for a basic drain unclog. Hours are M-F 8-5, Saturday by appointment. Is that current, or has any of it changed?" The operator approves or edits.

**Data outcome.** `tenant.website_url`, the scraped pricing model loaded into the tenant's pricing tables, business hours captured, and the operator's existing phone number recorded for the eventual port-in conversation.

This is also the operator's first encounter with the approve/edit pattern. They're correcting Reeve's understanding of their own business; that's the same loop they'll do for the next 30 days on every customer interaction.

### Step 4: Connect your inbox and calendar

**Purpose.** Wire up Gmail and Google Calendar, which are the highest-density signal sources for what the operator's customers actually look like.

**Interaction.** "Now I need to connect to your email and calendar. I'll use Gmail and Google Calendar — that covers most operators we work with. Click here to authorize."

The operator does the OAuth flow (existing Sprint 4 implementation). When it completes, the agent says: "Great. I'm scanning your inbox now — read-only, I'll tell you everything I see and won't send anything until you approve. This usually takes about a minute."

In the background, the email-ingest job runs. The agent surfaces what it learned conversationally:

> "OK, I'm caught up. I see you have about 480 emails from customers in the last 90 days, most about scheduling or invoicing. There are 18 customers I see frequently — I'll show those to you in a minute. Calendar shows you have an average of 6 jobs a day, with mornings being your busy time. Mondays look heaviest. Does that match how you experience it?"

This is paradigm-teaching by doing. The operator sees Reeve summarize their actual life; Reeve has demonstrated comprehension; the operator's trust budget for Reeve goes up by a real amount.

**Data outcome.** Gmail OAuth credential in signet vault, Google Calendar OAuth credential, initial customer table populated from email senders, conversations table populated from email threads, projections of "frequently-seen customers" and "calendar load" available for the operator dashboard.

### Step 5: Pick a phone number

**Purpose.** Provision the Reeve-branded phone number that customers will eventually call.

**Interaction.** "Now I need a phone number. Two options: I can give you a brand-new number from Reeve (faster — works in five minutes), or you can give me your existing number to forward to (longer — takes a few days, but customers don't have to learn a new number). Which do you want?"

For v0.5 we ship the new-number path only. Port-in is documented as a v1 path because the cutover window + carrier coordination is its own multi-day project.

For new-number: "What area code do you want?" The operator replies. The agent calls `provisionTenantNumber` (Sprint 3 work, already in `src/jobs/provision-tenant.ts` with the new safer-defaults from sprint-3-cleanup). On success: "Done. Your new number is +1-415-555-0123. Customers calling this number reach me. Want to try it? Call this number from your phone now. I'll tell you what I hear."

The operator calls the number. They hear the voicemail greeting (Sprint 3 voice path). They hang up. The agent: "I just got your call. Voicemail message was 'just checking, hello' or whatever you said. Recording's saved; I'm running transcription now. Give me a few seconds."

A moment later: "OK, transcription says: 'just checking, hello.' Now I'd normally draft a reply for you to review, but since this was a test from you, I'll skip that. The point is: that's how every customer call works from now on. The voicemail goes to me, I transcribe, I draft, you approve."

**Data outcome.** Telnyx phone number provisioned, signet vault has the per-tenant credential, tenant's voice configuration set up. Operator has heard the agent describe the phase-1 loop in operational terms with a real example.

### Step 6: Connect Stripe

**Purpose.** Wire up payments so Reeve can draft invoices that the operator's existing Stripe account fulfills.

**Interaction.** "Now payments. Reeve drafts invoices but you're the one taking the money — I never hold funds. We use Stripe Connect, which probably means a quick KYC if you don't already have a Stripe account. Click here to start."

Operator does the Stripe Connect onboarding (existing Sprint 6 wiring). For some operators this is fast (Stripe already has them); for others it's days (KYC review). The flow accommodates both: if Stripe immediately confirms, the agent says "Done. I'll draft invoices through your Stripe; they'll appear in your dashboard before going to the customer." If Stripe is in review, the agent says "Stripe is reviewing your account; usually takes 1-3 days. Meanwhile, the rest of setup continues — I'll just hold off on invoice-related actions until they're done. I'll let you know when they're ready."

**Data outcome.** Stripe Connect account linked, KYC status recorded. If KYC is pending, a `tenant.stripe_pending` flag gates `send_quote` and `issue_refund` actions until cleared.

### Step 7: Optional — QuickBooks

**Purpose.** Pull in customer + invoice history for context.

**Interaction.** "Last optional thing: do you use QuickBooks? If so, I can read your customer list and last year of invoices so I have context when someone calls. If not, no worries — I'll learn as we go."

For QBO users: OAuth flow, then a brief "ingesting your QuickBooks data now" pause. The QBO importer (Sprint 7) runs; the agent surfaces what it learned: "I see X customers in QuickBooks, Y of them you've invoiced in the last 90 days, average invoice amount is $Z. I'll use this for context when those customers reach out."

For non-QBO users: skip cleanly. The agent notes that some long-time customers won't be recognized for the first conversation; Reeve will learn them over time.

**Data outcome.** QBO OAuth in signet vault (if connected), customer + invoice import done, apprentice has historical pricing context.

### Step 8: First-conversation rehearsal + Phase 1 commitment

**Purpose.** The single most important step. The operator does their first review-queue interaction in a controlled setting, with the agent narrating what's happening. By the end, they understand Phase 1 because they've done Phase 1.

**Interaction.** The agent says: "OK, you're set up. Before I let you go, let's pretend a customer just texted you. I'll draft what I'd normally send, you tell me what you'd want me to actually send. This is the loop you'll be doing for the next 30 days on every interaction."

A simulated customer message appears in chat: "Hi, do you do drain cleaning? Looking for someone who can come Thursday morning. Texting because nobody answered when I called yesterday. - Bob"

The agent drafts a reply:

> "Hi Bob — yes, drain cleaning is one of my main services. Thursday morning works; I have an opening at 9am or 11am, your pick. Sorry I missed your call yesterday; my new number forwards properly now."

The agent shows the draft, then says: "I'd send this. Approve, edit, or reject?"

The operator probably edits. They might say "We don't apologize for missed calls — it makes us look unreliable" or "Always include the trip charge: $75 if outside city limits" or "Don't say 'my main services', just 'yes, that's something we do.'" Whatever they do, the agent reflects: "Got it — I'll remember that. From now on, my drafts won't apologize for missed calls / will include the trip charge / will use simpler service descriptions."

This is the apprentice's first labeled training example. It's also the operator's first concrete experience of the agent learning from them.

After 2-3 rehearsal turns, the agent transitions to the Phase 1 commitment:

> "OK, you've got the loop. For the next 30 days, every action I want to take goes to you for approval first. After 30 days, the routine stuff (FAQ replies, appointment confirmations) starts shipping on its own. After 90 days, more. Big stuff (refunds, large quotes, pricing changes) always comes to you, no matter what. Ready to go live?"

The operator confirms. The agent commits the tenant to Phase 1, sets the dashboard URL to the review queue, and exits the onboarding flow.

**Data outcome.** Tenant in Phase 1 active state. Operator has seen 2-3 corrected drafts; those become the first labeled examples for the apprentice. Operator dashboard now shows their actual review queue (initially empty, ready for first real customer interaction).

## Data ingestion model

The order matters. A few principles:

- **Start with what's free**: business name, services list. No friction, just typing.
- **Scrape what's public**: website. High signal, zero operator effort.
- **OAuth what's owned**: Gmail, Calendar. Operator effort is one-click; signal is enormous.
- **Provision what's new**: phone number. Validates the deployment is real.
- **OAuth what's regulated**: Stripe Connect. Possibly time-bounded by KYC.
- **OAuth what's optional**: QuickBooks. Only if the operator already uses it.

Each step is gated on the prior one being acceptable to the operator (they confirm, then move on). Steps 4 and 6 can be skipped if the operator doesn't use Gmail / Stripe; the flow continues with reduced capability and a note explaining what's missing.

## Edge cases

A few explicit cases the design has to handle, with the answer in each:

- **Operator has no website.** Substitute Step 3's website-scrape with a longer Q&A: "Tell me about your pricing — what's your trip charge? What do you charge for a basic visit? Anything you charge a flat fee for?" The agent fills the same data structures from conversation rather than scrape.
- **Operator's domain isn't on Google Workspace.** Email integration is unavailable; the flow notes "I won't be answering email until you set up a Workspace account or change your provider, but I can do everything else." Phone-only mode is a viable starting point.
- **Stripe KYC takes days.** Step 6 sets a pending flag; flow continues. When KYC clears (Stripe webhook), the agent sends the operator a chat message: "Stripe approved. I can now draft invoices."
- **Operator wants to port their existing number in.** v0.5 ships the "new number" path only. Port-in is a v1 feature with its own UX (cutover window, carrier coordination, possibly downtime). The flow notes this clearly: "If you want to keep your current number, that takes 5-10 days and we'll do it together later."
- **Operator has staff.** Multi-user onboarding is its own flow, triggered after the primary operator is set up. "You mentioned you have a journeyman and an apprentice working with you. Want to add them now or later?" — defaulting to later. Multi-user is v0.5 work; this onboarding flow doesn't block on it.
- **Operator abandons mid-flow.** Resumable. State saved per-step. If they leave at Step 5 and come back tomorrow, the agent says: "Welcome back. Last time we got as far as picking a phone number. Want to keep going?"

## Multi-user (deferred from main flow)

For operators with staff (master + journeyman + apprentice; GC + subs), the onboarding flow primarily addresses the primary operator. Adding additional users is a *separate* flow triggered after primary setup is complete:

- Primary operator invites by email
- Each user gets a magic-link onboarding that's a shorter version of the main flow (no website setup, no Stripe — those are tenant-level)
- During their flow, the user picks a role: owner, technician, bookkeeper. Roles map to skill profiles, default review-queue scope, and policy-proposal authority (per the multi-user kindex watch f2c639d66a1f)
- Skill profile inputs ("Are you a master plumber, journeyman, apprentice? What kinds of jobs are you certified for?") feed the eventual Logistics dispatch role

This is v0.5+ work and out of scope for the primary onboarding flow shipping in v0.5.

## What this looks like in code

Concretely, the implementation produces:

- A new Hono route at `src/web/onboarding/*` mounting the chat-style UI
- An onboarding-specific agent role (`src/agents/onboarder.ts`) that drives the conversation
- A `tenant_onboarding_state` table tracking step + per-step status + extracted data, so resume-where-you-left-off is real
- Reuse of pricing-bootstrap (Sprint 7), Gmail OAuth (Sprint 4), provision-tenant (Sprint 3), Stripe Connect (Sprint 6), QBO importer (Sprint 7) — most of the actual ingestion is wired; the new work is the conversational layer over them
- A new agent role registered in the registry refactors that just landed
- Tests at `tests/integration/onboarding/*` covering the happy path + each edge case

Estimated effort: substantial. 3-4 weeks of work for one developer, mostly because the operator UX needs to feel right and the chat interface needs to handle the conversational corner cases (operator changes their mind mid-step, asks a clarifying question, types something the agent doesn't understand). The actual data plumbing reuses what already exists.

## Decisions

Resolved 2026-04-29.

1. **Self-serve onboarding is the commitment from day one.** The reasoning: if Reeve can't be the concierge for an operator setting up their account, it can't be the concierge for that operator's customers either. Reeve passes its own dogfood test — or doesn't, in which case the product isn't ready. The founder's concierge process for the first design partner remains, but as a fallback for when the self-serve flow fails, not as the default path. Each fallback is treated as a bug to be fixed in the self-serve flow.

2. **Port-in is mandatory, not deferred.** Some operators have a phone number that's been on their truck and on their business cards for ten years. Asking them to abandon it is asking them not to use Reeve. v0.5 ships both paths: new-number (the simpler, immediate path) and port-in (the multi-day flow with carrier coordination). The flow asks early which path the operator wants and routes accordingly. Port-in adds substantial implementation complexity (cutover window scheduling, downtime communication to customers, possibly a transitional voicemail-only period) but it's required for the operator population we want.

3. **Free beta first, paid-with-cancel after.** Two phases. During the beta period (initial cohort, undefined upper bound but probably 5–10 operators), the platform is low-or-no-cost — the operator pays for vendor passthroughs (Telnyx, Stripe fees) but not for Reeve itself. Once the product is stable enough that we'd be embarrassed if anyone got worse than the bargain implies, we transition to paid-with-cancel-guarantee. This avoids both failure modes — extracting payment from operators on a half-formed product, and giving away the value indefinitely.

4. **Vertical-specific branching, fairly early.** The onboarding flow asks "what kind of business?" at Step 2 (or detects from a website scrape if available) and branches accordingly. HVAC gets asked about refrigerant tracking; electricians about licensing; dog groomers about boarding policy. Implementation cost is real (per-vertical question sets, per-vertical example scenarios, per-vertical default policy seeds), but the operator experience of "Reeve actually understands my business" pays back the cost in the first 5 minutes.

5. **The Step 8 rehearsal is AI-generated, vertical-appropriate.** Claude generates a sample inbound customer message conditioned on the operator's services list and detected vertical. A plumber's rehearsal is a drain-cleaning request; a groomer's is a dog-boarding question; an HVAC tech's is a "my AC is making a weird noise" call. Same approve/edit pattern, different scenario. The first 2–3 corrections become real apprentice training examples, not synthetic ones.
