# Plugin Marketplace — Design Sketch (#55)

This is a forward-looking design document, not a build plan. The marketplace is **not** scheduled for v0.x or v1.0. It ships when one of two things is true: (a) a third party shows up wanting to publish a plugin, or (b) a paying tenant asks for a plugin reeve doesn't already provide first-party. Until then, the manifest format and runtime are first-party-only.

The purpose of this document: when one of those triggers fires, we don't start from a blank page. The threat model and tier system are already in `docs/marketplace-threat-model.md`; the manifest, loader, projection API, and egress filter shipped in Plugin SDK Slices 1–3 (#68–#70). What's left for "marketplace" is everything that turns the SDK into a publishing-and-distribution surface.

## Reference marketplaces — what to copy and what to reject

| Marketplace          | Copy                                                       | Reject                                              |
| -------------------- | ---------------------------------------------------------- | --------------------------------------------------- |
| npm                  | Public default, manifest-driven, version-pinned installs   | No curation, dependency-confusion attacks, install-time arbitrary code execution |
| VS Code Marketplace  | Publisher verification, signed manifests, telemetry opt-in | Microsoft-curated bottleneck; closed registry       |
| Chrome Web Store     | Capability declarations enforced at runtime, manifest v3   | Long review queues, opaque rejection process        |
| Stripe Apps          | Vertical capability declarations, audited list             | Strict template; everything else has to fight the platform |
| Docker Hub           | Image signing via Cosign, pull-by-digest, public+private   | Vendor lock-in for paid private; image bloat        |
| iOS App Store        | Strong sandboxing, in-app review process                   | 30% rake, opaque rejections, slow review            |
| Stripe Connect       | Operator-as-merchant model (already used by reeve)         | n/a — the model itself is the right answer          |

The marketplace reeve eventually ships looks more like Stripe Apps than npm: capability-declaration-first, tier-audited, with operator activation as the gating step.

## What's already done (Plugin SDK Slices 1–3)

- **Manifest format** (`src/plugins/manifest.ts`) — `id`, `name`, `version`, `tier` (T0/T1/T2), `author`, `contributions` (projections, egress destinations, action types, tools), `egress` allowlist, `capabilities` declaration.
- **Loader** (`src/plugins/loader.ts`) — registers plugin contributions, validates manifest, runs init hook in a tenant-aware context.
- **Projection API** (`src/plugins/projections/api.ts`) — plugins query reeve state through projections rather than raw SQL; tier system gates field visibility (Ledger #92 will eventually back this).
- **Egress filter** (`src/plugins/egress.ts`) — `pluginFetch()` enforces hostname allowlist from manifest; emits `plugin.egress_called` / `plugin.egress_blocked` events.
- **Per-plugin audit dashboard** — operator surface listing each plugin's egress + projection activity per tenant.
- **World-simulation harness** — adversarial scenarios run against plugins to surface security regressions before plugins land in production.

## What the marketplace adds

### 1. Registry

**Decision:** GitHub-as-registry to start. Plugin manifests live in a public GitHub repo (e.g. `jmcentire/reeve-plugins`), one directory per plugin with `manifest.yaml`, `README.md`, and the plugin source. Reeve's installer pulls `https://raw.githubusercontent.com/.../manifest.yaml` and validates against the local manifest schema.

**Why GitHub-as-registry first:**
- Free hosting, public discoverability, established trust signals (stars, forks, last commit).
- No registry server to operate. The loader already loads from local paths; pointing it at a fetched URL is a small change.
- Author identity = GitHub identity. We piggyback on GitHub's existing publisher verification (verified emails, signed commits, two-factor enforcement on accounts of record).
- Migration path: when GitHub-as-registry hits a wall (rate limiting, takedowns, monetization), spin up a registry service that mirrors the same manifest format. Plugin authors don't have to relearn anything.

**What the registry does NOT do at v1:**
- Host binaries. Plugin source is loaded from the GitHub repo at install time; reeve compiles/bundles. Binary hosting (R2, etc.) is a v2 concern when plugins get heavy.
- Payment. Free-tier-only first. Paid plugins join when the curve flattens enough that reeve's cut is worth the rake economics.
- Search. Discovery is a flat list ordered by install count, with text search over name+description.

### 2. Manifest signing

**Decision:** Two-key model. Author signs the manifest with their key; reeve countersigns the (manifest, author signature) pair after a tier audit. Operators see "verified by reeve" only on countersigned plugins.

**Why two keys:**
- Author signature alone proves the manifest hasn't been tampered with in transit, but doesn't prove reeve has reviewed it. Tier audits live above the SDK — they're the moat against malicious plugins. Reeve's countersignature is the operator-visible trust signal.
- Audit cadence: T0 plugins (read-only) — automated review (manifest schema + capability declarations). T1 plugins (read PII) — manual code read by reeve maintainer. T2 plugins (write or read PHI) — manual code read + adversarial simulation harness pass.
- Revocation: reeve maintains a CRL (certificate revocation list) of countersigned manifests that have been pulled. Reeve's installer checks the CRL on every install attempt; running plugins poll daily.

**What we do NOT do at v1:**
- Bind signatures to specific reeve versions. The countersignature is on the manifest, not on the runtime that consumes it. If a runtime change breaks the security model, that's a runtime version bump, not a re-sign storm.
- TUF (The Update Framework) or Sigstore. These are mature signing schemes, but they're complex; the two-key model captures 90% of the value with 10% of the operational cost. When the marketplace has 50+ plugins, revisit.

### 3. Discovery

**Decision:** In-app browse + GitHub-link-based install. The operator dashboard adds a `/operator/marketplace` route. Each plugin card shows: name, description, author (with GitHub link), tier, install count, last update, "verified by reeve" badge if countersigned. Click → plugin detail page with full capability declaration + recent audit log entries from other tenants (anonymized).

**Categories:** by capability, not by industry. (Reeve's own positioning is capabilities-not-industries; the marketplace mirrors it.) "Compliance" includes TCPA + HIPAA + PCI plugins. "Vertical context" includes weather + holidays + business-hours plugins. "Channels" includes additional telephony or messaging adapters.

**Search:** full-text over name + description + capability declarations. Ranked by `(installs * 1.0) + (recency_decay * 0.5) + (countersigned * 2.0)`. Recency decay = 30 days half-life.

### 4. Install flow

```
operator browses /operator/marketplace
  → clicks plugin card → /operator/marketplace/<plugin_id>
  → sees: capability declaration, tier badge, audit summary, recent events
  → clicks "Install"
  → reeve fetches manifest from GitHub, verifies signatures, validates schema
  → operator sees install confirmation: "<plugin> wants permission to:
       * read <projections>
       * call out to <egress hosts>
       * propose <action types>
       * activate when <triggers>"
  → operator clicks "Confirm" — single, scoped permission grant
  → plugin loads into the tenant's runtime, becomes active
  → installer emits plugin.installed event (audit chain)
```

**Crucial property:** install is per-tenant, not per-reeve-instance. A plugin installed by Tenant A is not visible to Tenant B's operator. Tenant B independently chooses to install. This is what keeps reeve's multi-tenant model intact through the marketplace.

**Operator authority:** only owners can install. Not journeymen, not apprentices. Plugin scope is real authority; that's an owner decision.

### 5. Update flow

**Default:** notify on new version, manual upgrade. Operator sees a `(2 plugins have updates)` badge on the marketplace surface; clicking shows the diff between installed and latest manifests, especially capability changes.

**Auto-update opt-in:** operators may opt a specific plugin into auto-update for **patch versions only** (semver z bumps). Minor + major bumps always require manual confirmation because they may add capabilities, which requires fresh consent.

**Rollback:** every install records the previous manifest's content hash on the audit chain. Rollback is a one-click "reinstall previous version" from the audit log.

### 6. Revocation

When reeve pulls countersignature from a plugin (e.g., post-publish CVE found), the CRL update propagates within 24h. Tenants running the revoked plugin see:

- Dashboard banner: "Plugin <name> has been revoked. <Reason>. It is currently disabled."
- Plugin's runtime is loader-blocked on next reload; running instances finish their current request and shut down.
- Operator may manually re-enable a revoked plugin (against reeve's recommendation) via a confirm-twice flow that records consent on the audit chain.

The revocation **is not** a forced uninstall. Operators may run revoked plugins at their own risk; reeve's role is to inform, not to coerce.

### 7. Payment

**Free-tier-only at v1.** Plugin authors don't pay; tenants installing don't pay reeve for the plugin (they may pay the author directly via whatever channel — Stripe, Patreon, GitHub Sponsors).

**When monetization makes sense:** when a plugin author wants reeve to handle billing for them (rev share + Stripe Connect payout), and at least 3 tenants want to pay for that plugin, then build the marketplace's payment surface. Until then, defer.

**Pricing model when it lands:** reeve's cut is 5–10% (deliberately below Apple/Google's 15–30%) on plugin revenue, with a `$10/month` floor that activates the payment surface for an author. Authors below the floor stay on free-tier; authors above pay reeve a flat fee for the billing infrastructure regardless of revenue.

### 8. Author identity

**Authentication:** GitHub OAuth at registry-check time. Authors sign the manifest with a GPG key whose public key lives in the GitHub repo's `KEYS` file (alongside `manifest.yaml`). Reeve's installer verifies the signature chain: manifest → author key → KEYS file → GitHub repo provenance.

**Author reputation:** computed from (a) total installs across an author's plugins, (b) days since first verified plugin, (c) revocation history. A new author with no track record gets a "new author" badge; an author with a revocation gets a yellow flag for 90 days.

**Author trust tiers:** opt-in by author. "Reeve-trusted" is the highest tier; reeve maintainers vouch for the author's identity and code review quality. This is what unlocks fast-track audit for T2 plugins. There's no automatic path; the tier is a manual reeve grant.

## Open questions (deferred until trigger fires)

- **Plugin testing in staging tenants** — does reeve provide a "sandbox tenant" for plugin authors to test against, or do they bring their own?
- **Plugin localization** — do manifests carry translations of name + description, or is English the registry default?
- **Cross-plugin dependencies** — can plugin A depend on plugin B? Default: no, until two real-world plugin authors ask.
- **Versioning across breaking changes in reeve's runtime** — manifest schema versioning, runtime API stability, deprecation policy.
- **Adversarial-plugin red team process** — how does reeve discover that a published plugin is malicious before tenants do?
- **Telemetry from plugins back to authors** — what (if anything) can a plugin send home for analytics?

These are all real questions; none are answerable without market signal.

## What this document is NOT

- A roadmap for v1. None of this ships unless a trigger fires.
- A spec. The shape may bend significantly when the first real third-party plugin hits a constraint we didn't anticipate.
- A commitment to free-tier-forever. Payment lands when monetization is worth the build cost.

## Trigger criteria — start building when:

1. A third party shows up with a plugin they want to publish (concrete request, real code), OR
2. A paying tenant wants a plugin reeve doesn't already provide first-party AND would build/buy if available, OR
3. Reeve's own first-party plugin count exceeds 5 (the manifest-schema and registry friction starts to matter at that scale).

Until then, this doc is the canonical answer to "what does reeve's marketplace look like?" and the kindex node `5646d1a7d480` is the canonical answer to "when does it ship?".
