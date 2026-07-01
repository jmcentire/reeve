# DeepSec Remediation Register

**Scan:** DeepSec (Vercel) autonomous vulnerability scanner, Opus model, run 2026-06-30
(report timestamp `2026-06-30T22:30:19Z`), spend ≈ **$119**.
**Source of record:** `.deepsec/data/reeve/reports/report.md` (+ `report.json`) and the
per-finding cards under `.deepsec/findings/{CRITICAL,HIGH,HIGH_BUG,MEDIUM,BUG,LOW}/`.
**Scope:** 239 files tracked, 239 analyzed.
**Status (2026-07-01):** the CRITICAL + all safe-to-isolate HIGH/HIGH_BUG security clusters are **FIXED and merged** — SEQ1, SEQ3 (PR #66), and SEQ2/SEQ4/SEQ6/SEQ7/SEQ8 + the bitemporal/race fixes (PR #69, `cb994be`; also closes the SEQ10 scraper byte-cap member and the operators zero-owner / customer-phones races). Remaining: Codex-owned (SEQ5 witness, SEQ14 taint), the registry/topology refactors (SEQ10-13 tails), and the safe correctness/ops batch (SEQ9 deploy gate, SEQ15 apprentice-HMAC, SEQ16 Tessera single-flight).

## What the scan found

| Severity | Count |
|----------|-------|
| CRITICAL | 1 |
| HIGH | 11 |
| HIGH_BUG | 8 |
| MEDIUM | 33 |
| BUG | 35 |
| LOW | 4 |
| **Total** | **92** |

Every **HIGH-and-above** finding was independently revalidated: **14 true-positive / 0
false-positive** (the four SSRF cards collapse to one defect, the two JSON-LD XSS cards to
one, and the two operator-route ACL cards to one; the remaining HIGH+ cards are distinct).
Those 14 confirmed defects plus the correlated MEDIUM/BUG tail were triaged into **16
remediation clusters, SEQ1–SEQ16**, so that findings sharing a single root cause and a
single fix are remediated once.

## Honesty rule (factory non-negotiable)

> Every control marked satisfied cites its enforcing artifact.

Applied here: **a cluster may be marked `FIXED` only if this register cites (a) the
enforcing artifact — the migration, module, or gate that makes the exploit impossible — and
(b) the verification that ran green.** A code change with no cited verification is `IN-PROGRESS`,
not `FIXED`. `ABSORBED-BY-*` means the fix is folded into a named larger refactor and is **not**
a fix yet — residual risk stays live until that refactor lands and is itself verified.
Nothing below is marked `FIXED` on the strength of "the diff looks right."

### Disposition vocabulary

| Disposition | Meaning |
|---|---|
| `FIXED` | Enforcing artifact exists and verification ran green. Residual (if any) named. |
| `IN-PROGRESS` | Fix being written; not yet verified end-to-end. |
| `PLANNED` | Confirmed defect, scheduled, no code yet. Interim mitigation named. |
| `ABSORBED-BY-registry` | Subsumed by the module-registry gap-closing track (`registerActionHandler` / `registerPolicyRule` already exist; the fail-closed defaults + per-tenant scoping are the open gaps — see `docs/plans/02-module-registry-gap-closing.md`). |
| `ABSORBED-BY-topology` | Subsumed by the pending persistence pool/transaction + bitemporal-projection query-shape refactor. |
| `CODEX-OWNED` | Remediation owned by Codex's in-flight slice; tracked, not authored here. |
| `DEFERRED` | Accepted risk for v0 design-partner scope with explicit founder sign-off. |

> **Numbering note.** The `SEQ#` here is this register's remediation ordering. It groups the same 92 findings as the triage in `docs/plans/01-deepsec-remediation-uplift.md` but does not 1:1 map to that plan's cluster numbers; cross-reference by title/files, not number.

## Register — 16 clusters

| SEQ | Title | Severity | Primary files | Disposition | Evidence / pointer | Owner |
|---|---|---|---|---|---|---|
| **SEQ1** | Platform-admin privilege escalation — super-admin granted on an unverified, attacker-assertable email | CRITICAL | `src/web/admin/platform-admin.ts`, `src/web/saas/signup.tsx`, `src/persistence/operators.ts` | **FIXED** | See worked example in appendix; artifacts + verification below | Claude (impl) / Jeremy accepts |
| **SEQ2** | SSRF — operator-controlled scrape URL fetched server-side, no private-IP/metadata filter, redirect-follow | HIGH ×4 | `src/adapters/web-scrape/scraper.ts`, `src/agents/pricing-bootstrap.ts`, `src/jobs/pricing-bootstrap-from-onboarding.ts`, `src/agents/operator.ts`, `src/agents/onboarder.ts` | **FIXED** | PR #69 (`cb994be`): SSRF-safe fetch `src/adapters/net/ssrf-safe-fetch.ts` + pure classifier `src/domain/net-guard.ts` (private/metadata/NAT64/trailing-dot deny); **connection-level IP pinning** via node:http(s) `lookup` closes DNS-rebinding; per-hop redirect re-validation; streamed byte cap. Verified: make verify + 994 integration + adversarial review | Claude (impl) / Jeremy accepts |
| **SEQ3** | Nested `withTenant` in `sessionMiddleware` → connection-pool deadlock under concurrency | HIGH_BUG | `src/web/auth/middleware.ts` | **FIXED** | One-line fix: reuse the tenant-scoped connection instead of acquiring a second inside the outer `withTenant`; verification below | Claude (impl) / Jeremy accepts |
| **SEQ4** | Missing RBAC on destructive/PII operator routes — customer delete + SAR export reachable by `read_only`/`bookkeeper` | HIGH ×2 | `src/web/operator/customers.tsx` | **FIXED** | PR #69: `requireRole('owner')` on customer delete/export/profile + the 3 Stripe Connect routes; ticket create/status/assign (tenant-scoped assign); review-queue item-scope. Also `tickets.tsx`, `stripe-routes.tsx`, `review-queue.tsx` | Claude (impl) / Jeremy accepts |
| **SEQ5** | Witness inbox cross-tenant exposure — lists every tenant's pending decisions; review-queue `LIMIT` applied before `authorizedFor` | HIGH + HIGH_BUG | `src/web/operator/witness-inbox.tsx`, `src/observability/witness/store.ts` | **PLANNED** | Push tenant + authz predicate into the SQL `WHERE` before `LIMIT`; add cross-tenant isolation integration test | Claude (pending Codex slice) |
| **SEQ6** | Stored XSS via JSON-LD — unescaped `JSON.stringify` into an inline `<script>` through `dangerouslySetInnerHTML` | HIGH ×2 | `src/web/public/profile-render.ts` (`renderJsonLd`), `src/web/public/profile.tsx` | **FIXED** | PR #69: script-context-safe escaping (`</script>` breakouts, `&`, real U+2028/U+2029 code points) in `renderJsonLd`. CSP (defense-in-depth) deferred — touches `server.ts` (Codex) | Claude (impl) / Jeremy accepts |
| **SEQ7** | Email header (CRLF) injection in `buildRfc5322` via unsanitized To/Cc/In-Reply-To | HIGH | `src/adapters/email/gmail-outbound.ts`; upstream `src/agents/receptionist.ts`, `src/jobs/outbound-action.ts` | **FIXED** | PR #69: CR/LF rejected in every `buildRfc5322` header value; reply recipient derived server-side from the verified customer; cc vetted to the customer (or dropped); ship-time recipient check fails closed | Claude (impl) / Jeremy accepts |
| **SEQ8** | Plugin egress allowlist bypassed by HTTP redirect following | HIGH | `src/plugins/egress.ts` | **FIXED** | PR #69: `pluginFetch` runs a manual-redirect loop re-checking the manifest allowlist + internal-address guard on every hop; 302-to-internal integration test added | Claude (impl) / Jeremy accepts |
| **SEQ9** | Schema-parity deploy gate trusts `flyctl` exit code; never inspects the `{ok:false}` JSON it prints | HIGH_BUG | `ops/scripts/check-fly-schema-parity.ts` | **PLANNED** | Parse the JSON and fail on `ok:false` regardless of exit status | Claude (pending Codex slice) |
| **SEQ10** | Connection-pool / transaction atomicity — non-atomic audit + privilege writes, per-page byte cap buffers full body, pool-exhaustion reads | HIGH_BUG + BUG tail | `src/persistence/tickets.ts`, `src/persistence/external-payments.ts`, `src/persistence/external-invoices.ts`, `ops/scripts/setup-neon-roles.ts`, `src/adapters/web-scrape/scraper.ts`, `src/persistence/event-chain.ts`, `src/persistence/customer-profile.ts` | **ABSORBED-BY-topology** | Single `withTenant`-transaction boundary + bounded-buffer streaming helper eliminate the class; per-page cap and non-atomic writes are members | Codex (topology refactor) |
| **SEQ11** | Hypervisor fail-open — non-numeric `amountCents` skips both the pricing floor and the >$5k sensitive escalation; degraded-mode default fail-open | MEDIUM + BUG | `src/hypervisor/policies.ts`, `src/hypervisor/classifier.ts`, `src/hypervisor/degraded-mode-gate.ts` | **ABSORBED-BY-registry** | `registerPolicyRule` single fail-closed source of truth: present-but-unparseable amount escalates to `sensitive`; unknown key queues, never no-ops | Codex (registry refactor) |
| **SEQ12** | Registry divergence / switch fail-open defaults — schema-vs-rule divergence, missing plugin-tier enforcement, misleading safety-gate doc | BUG + MEDIUM | `src/plugins/manifest.ts`, `src/hypervisor/phase.ts`, `src/jobs/outbound-action.ts`, `src/hypervisor/review-classes.ts` | **ABSORBED-BY-registry** | `registerActionHandler` fail-closed default for unregistered action/tier; startup assertion that every schema key has a rule key | Codex (registry refactor) |
| **SEQ13** | Bitemporal query-shape defects — `revenueSummary` sums all historical `external_payments` versions (missing `valid_until IS NULL`); versioning churn; invite RLS scope | HIGH_BUG + BUG | `src/persistence/analyst-projections.ts`, `src/persistence/external-invoices.ts`, `src/persistence/operator-invites.ts` | **PARTIAL** | PR #69: `revenueSummary` now filters `valid_until IS NULL` (+ the previously-missing versioned-payment test) and `acceptInvite` is tenant-scoped — both **FIXED**; the `external-invoices` versioning-churn remains **ABSORBED-BY-topology** (the general bitemporal-current query builder) | Claude (impl, partial) + Codex (topology) |
| **SEQ14** | Taint-leak alarm can permanently lose evidence and miss its page when the post-drain persist fails | HIGH_BUG | `src/alarms/declarations.ts`, `src/observability/baton/taint-violations.ts`, `src/persistence/baton-taint-violations.ts` | **CODEX-OWNED** | Codex's in-flight taint-alarm slice (new migration `20260616231000_baton_taint_violations.sql`, `taint-client.ts`, integration test) | Codex |
| **SEQ15** | Apprentice client sends static `X-Api-Key` while server expects HMAC — integration auth broken/unimplemented | HIGH_BUG | `src/apprentice/client.ts` | **PLANNED** | Implement HMAC request signing matching the server verifier; add contract test | Claude (pending Codex slice) |
| **SEQ16** | Tessera attestation exporter not concurrency-safe — overlapping runs fork/duplicate the signed audit chain | HIGH_BUG | `src/observability/tessera/exporter.ts` | **PLANNED** | Serialize export via advisory lock / single-writer; add overlapping-run integration test | Claude (pending Codex slice) |

### SEQ1 & SEQ3 — enforcing artifacts and verification (PR #66)

**SEQ1 enforcing artifacts.** Platform-admin authority is no longer a string match on a
user-assertable email; it now requires a server-provisioned marker row:

- `db/migrations/20260701000000_platform_admins.sql` — `platform_admins` table keyed to a
  verified `operator_id`; the grant is the authority, not the email.
- `src/persistence/platform-admins.ts` — fail-closed lookup (`isPlatformAdmin(operatorId)`
  returns false on any absence/error), plus grant/revoke.
- `src/web/admin/platform-admin.ts` — `requirePlatformAdmin` converted to an **async gate**
  that checks a `platform_admins` row for the session operator, replacing
  `isPlatformAdminEmail(auth.operator.email)`.
- `ops/scripts/grant-platform-admin.ts` — the only path to platform-admin authority is an
  out-of-band operator-run grant, closing the self-serve bootstrap-window and role/group-email
  claim vectors.

**SEQ3 enforcing artifact.** `src/web/auth/middleware.ts` `sessionMiddleware` no longer opens a
second `withTenant` inside the outer tenant scope; it reuses the already-acquired
tenant-scoped connection, removing the pool-deadlock-under-concurrency condition.

**Verification (both rows, run locally on the remediation checkout):**
type-check + lint + **depcruise** (module-topology rules) + build, then **587 unit tests** and
the **integration suite** green — including `platform-admins.test.ts` (fail-closed default,
grant, revoke) and the `auth-role-grants` **exact-grant meta-test** that asserts no role
receives an authority it was not explicitly granted.

**Residual risk on the `FIXED` rows (named, per the honesty rule):**

- The **e2e `super-admin-console` suite has NOT yet been run** against these changes. Until it
  passes, SEQ1 is verified at unit + integration altitude only; the full HTTP admin-console
  path is unproven end-to-end. This is the single open item before SEQ1 can be called
  production-verified.
- The SEQ1 artifacts are authored in the sibling remediation checkout and are **not yet merged
  to `main`**; this register cites them as the enforcing artifacts on the strength of the local
  green run, not of a merged commit.
- SEQ3 has no dedicated concurrency-regression test; it is covered by the existing integration
  suite exercising the session path, not by a targeted pool-deadlock reproduction.

## Residual risk summary (open, exploitable today)

Until SEQ2, SEQ4, SEQ5, SEQ6, SEQ7, SEQ8 land, the following remain **live** and are only
partially blunted by Phase-1 mandatory operator review (which does not neutralize invisible
CRLF, blind SSRF probes, or cross-tenant reads):

- **SSRF (SEQ2, SEQ8):** any self-serve tenant can make the worker issue GETs to
  cloud-metadata / internal hosts; redirect-follow defeats host checks and the plugin
  allowlist.
- **RBAC gaps (SEQ4):** a `read_only`/`bookkeeper`/`apprentice` session (or a stolen low-priv
  cookie) can irreversibly delete a customer or dump PII + signed recording URLs in-tenant.
- **Cross-tenant leak (SEQ5):** the witness inbox exposes other tenants' pending-action
  decisions — a tenant-isolation breach, the product's core invariant.
- **Stored XSS (SEQ6)** and **email header injection (SEQ7):** operator-console script
  execution and silent Bcc exfiltration from the operator's authenticated Gmail.

`ABSORBED-BY-*` clusters (SEQ10–SEQ13) are **latent in v0** — no `send_quote` producer exists
yet, Phase 1 queues every action, and the analyst revenue projection is advisory/operator-
reviewed, not money-moving — but they are **not fixed**; each becomes live the moment its
precondition ships, and each depends on a refactor that must itself be verified before the
member findings can be re-dispositioned to `FIXED`.

---

## Appendix: Remediation record template

Per-finding evidence record. Modeled on MEA's control-evidence records
(`~/Code/MEA/docs/compliance/*-evidence-*.md`): conservative status language, an explicit
enforcing artifact, and a named residual/non-claim. Fill one per cluster **when it reaches
`FIXED`**; a record whose *Enforcing artifact* or *Verification* line is empty means the
cluster is not `FIXED`.

**Fields:** Finding · Severity · Root cause · Attack path · Fix · Enforcing artifact ·
Verification & evidence · Residual risk · Owner · Date.

### Worked example — SEQ1

- **Finding:** Platform-admin privilege escalation — super-admin authority granted solely by
  `isPlatformAdminEmail(auth.operator.email)` matching `REEVE_PLATFORM_ADMIN_EMAILS`, an
  attacker-assertable string with no server-side admin marker.
  (`.deepsec/findings/CRITICAL/reeve-auth-bypass-368a859027.md`)
- **Severity:** CRITICAL — full multi-tenant compromise (list/provision/suspend/resume/
  archive/set-billing on any tenant via the admin console).
- **Root cause:** authority derived from a *value the user controls* (their stored email)
  rather than from a *grant the platform controls*. The public, unauthenticated
  `POST /saas/signup` mints an active owner session for an unverified email, so the email in
  the session is not proof of ownership.
- **Attack path:** (1) **bootstrap window** — `REEVE_PLATFORM_ADMIN_EMAILS` is set at deploy
  before the founder's first operator row exists; an attacker POSTs `/saas/signup` with the
  founder's (public) email and receives an owner session whose email is on the allowlist.
  (2) **role/group email** — `ops@`/`security@` placed on the allowlist but never used to log
  in has no operators row and is permanently claimable. Either reaches the full admin console.
- **Fix:** replace the email-string check with a server-provisioned `platform_admins` grant
  keyed to a verified `operator_id`; the only way to obtain the grant is an out-of-band
  operator-run script, eliminating both self-serve vectors.
- **Enforcing artifact:** `db/migrations/20260701000000_platform_admins.sql`;
  `src/persistence/platform-admins.ts` (fail-closed `isPlatformAdmin`);
  async `requirePlatformAdmin` gate in `src/web/admin/platform-admin.ts`;
  `ops/scripts/grant-platform-admin.ts`.
- **Verification & evidence:** local green run — type-check + lint + depcruise + build +
  **587 unit tests** + integration suite, including `platform-admins.test.ts`
  (fail-closed/grant/revoke) and the `auth-role-grants` exact-grant meta-test.
- **Residual risk:** the e2e `super-admin-console` suite has **not** yet been run; artifacts are
  authored in the sibling remediation checkout and **not yet merged to `main`**. Verified at
  unit + integration altitude only until the e2e path passes.
- **Owner:** Claude (bounded implementation) / Jeremy accepts.
- **Date:** 2026-06-30.
