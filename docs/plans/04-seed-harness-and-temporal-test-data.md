# Test Harness + Seed-Data Generation

## Objective

Build a single command that seeds a **realistic, temporally-varied, masked, multi-tenant (or per-shard) corpus through reeve's production persistence paths**, reproducibly from a fixed master seed, with **multiple pluggable seeding algorithms**, plus shared assertion helpers and a lint that enforces the "no runtime-timestamp == static-literal" rule. The same generators must seed the factory DEMO instances today and (later) fan out across per-tenant SHARDS without core changes — i.e. the seed driver is **shard-agnostic** (KEYSTONE: it knows only "the target for THIS tenant"; shard topology is a deployment concern).

This plan is **gap-closing**, not greenfield: it reuses the simulation runner's production-path approach (`src/simulation/runner.ts`), the existing wall-clock-relative SQL idiom (`src/persistence/analyst-projections.ts`), the existing temporal-seed pattern in tests (`tests/integration/persistence/analyst-projections.test.ts:36-48`), the PII field list (`src/observability/pii-fields.ts`), the vertical archetypes (`src/domain/vertical-catalog.ts`), and the established registry pattern (`registerRole` in `src/domain/role-catalog.ts:153`).

---

## Current-State (evidence from the repo)

**Production-path approach already exists, but bound to "now".**
`src/simulation/runner.ts` drives reeve through real functions: `ingestInboundSms` (line 196), `insertInboundEmail` (240), `runReceptionist` (279), `decideAction` (325/354), `shipOutboundActions` (371), `findOrCreateCustomerByEmail` (231). It also wires Signet creds + `reconcileTenantSecurityState` so a seeded tenant is send-capable (runner.ts:91-107). **But every inbound step hardcodes `receivedAt: new Date()`** (runner.ts:204, 249) and `types.ts:13-20` explicitly defers "synthetic real-time" and "cross-tenant scenarios." So the runner is the right *path* model but is single-tenant and time-pinned-to-now; the seed harness reuses its production functions directly rather than calling `runScenario`.

**The production inbound paths *do* accept a caller-supplied timestamp.** `ingestInboundSms` threads `message.receivedAt` (`src/jobs/inbound-sms.ts:69`); `insertInboundEmail` accepts `receivedAt` (`src/persistence/messages.ts:110/171/207/261`). So message rows can be born backdated. **Customer/action rows are server-`now()`-stamped** — `createCustomer` inserts without a `created_at` override (`src/persistence/customers.ts:43-47`); those rows need post-insert backdating.

**The wall-clock-relative idiom is the house style.** `src/persistence/analyst-projections.ts` uses `now() - ($1::int || ' days')::interval` in `customerCount` (line 69), `revenueSummary` (108/112), `actionThroughput` (178). The existing temporal-seed helper already models it: `tests/integration/persistence/analyst-projections.test.ts:36-48` `seedCustomer(tenantId, email, daysAgo)` inserts `created_at = now() - ($3::int || ' days')::interval`. This is the exact idiom Jeremy wants, and the reason analyst window-projections will *see* temporal variety.

**Assertion-window model and the whitelist case both exist.**
- Window model (the thing to generalize): `tests/integration/fail-closed.test.ts:241-244` — `expect(leaseUntil?.getTime()).toBeGreaterThan(beforeShip + 45_000)` / `toBeLessThan(beforeShip + 90_000)`. Never `== literal`.
- The legitimate whitelist case: `tests/integration/imports/stripe-imports.test.ts:194` — `expect(p.occurredAt.getTime()).toBe(1729000000 * 1000)` asserts an **externally-supplied fixed timestamp** from a Stripe fixture. This is field-fidelity on vendor data and must be allowed.

**PII field list is centralized and reusable as the maskable-field list.** `src/observability/pii-fields.ts` exports `PII_FIELD_NAMES` (line 18) and the lowercased `PII_FIELD_NAMES_SET` (63). It already covers `email`, `phone`, `phoneE164`, `fromNumber`, `toNumber`, `displayName`, `address*`, `body`, `bodyText`, `subject`, `notes`, `to`, etc. — exactly the fields a corpus row carries.

**Customer dedup paths the masked data must thread.** `findOrCreateCustomerByEmail` lowercases + dedups on `(tenant_id, email::citext)` (`src/persistence/customer-emails.ts:70`, INSERT at line 43-50 of `customers.ts`); `findOrCreateCustomerByPhone` (`src/persistence/customer-phones.ts:117`) keys on E164. **Masked contact values must be valid E164 / valid lowercased email and deterministic**, or dedup silently forks one persona into many customers.

**Business-type variety is a catalog.** `src/domain/vertical-catalog.ts` registers 25+ archetypes (plumbing → solo_professional_services → general_services) each with `typicalServices`, `typicalPricingUnits`, `shape`, `commonOperatorPolicies`. `listVerticals()` / `getVertical(id)` (lines 130-136). `src/persistence/tenant-public-profile-seeder.ts` already shows the "seed a tenant artifact from an archetype, idempotently" pattern (`seedPublicProfileFromVertical`).

**Registry pattern is settled and is what "pluggable algorithms" should mirror.** `src/domain/role-catalog.ts:151-176`: process-wide `Map`, `registerRole` throws on dup, `__test_clearRoleCatalog`, `listRoles`, `getRole`. Same shape as `registerVertical` (`vertical-catalog.ts:117`). The BIG CORRECTION confirms registries largely landed (`registerActionHandler`, `registerPolicyRule`, `registerRole`); a new bespoke abstraction would be wrong — reuse this shape for `registerSeedGenerator`.

**Test-isolation contract (must not be disturbed).** `tests/integration/_helpers/db-test-fixtures.ts`:
- `createTestTenant` (57) provisions `provisioningState:'ready'`, `billingState:'active'`, `securityState:'healthy'`; pushes to `createdTenantIds` (73).
- `trackTenantForCleanup(id)` (52) registers a tenant created *outside* the fixture so cleanup wipes it.
- `discoverTenantChildTables` (106) discovers every `public` base table with a `tenant_id` column via `information_schema` — **any new business table auto-joins cleanup iff it carries `tenant_id`**.
- `truncateAllOncePerProcess` (171) wipes all tenant-child tables + `tenants` + the **platform-wide** `stripe_webhook_events` (192) — platform-wide tables (no `tenant_id`) must be added here by hand.
- The LIMIT-crowding hazard is documented (164-170, kindex `eaca0ccb5397`): cross-tenant cycle handlers (`draftPendingMessages`, `shipOutboundActions`) read `LIMIT 50/500`; leftover rows crowd the new tenant's inserts and flake as "expected 1 got 0."
- Serialized single-worker is enforced in `vitest.config.ts:23` (`fileParallelism:false`, `maxWorkers:1`, `isolate:false`). Clock injection is `now?: Date` (e.g. `src/jobs/morning-summary.ts:32`, `args.now ?? new Date()`); **never fake timers**.

**Shard-agnostic core is real today.** `src/persistence/pool.ts:10` `getPool()` returns one pool over `env.DATABASE_URL`; `createTenant` (`src/persistence/tenants.ts:92`) takes no `shardId`/`encryptionKey`. Application code already knows only "the connection string for THIS tenant" — exactly the KEYSTONE. The seed driver must preserve this: depend on a **target resolver** (tenant → pool/key), defaulting to today's single `getPool()`, never hardcode multi-shard knowledge. (UNIFICATION: this resolver *is* the same unbuilt per-tenant boundary the registry-scoping track sees from the other side.)

**No seed tooling exists yet.** `src/bin/` has only `poller.ts` and `simulate.ts`. `package.json` has `simulate`/`test`/`lint` but no `seed`. `make verify = lint depcruise type-check test build` (Makefile:57). The custom-lint model is `ops/scripts/check-prod-env.ts` + pure `runChecks(env)` tested by `tests/unit/check-prod-env.test.ts`; Biome 1.9 has no custom-rule support (`biome.json`), so the timestamp rule **must** be a node script + unit test wired into `verify`, not a Biome rule.

---

## Phased plan

### Phase 0 — Shared time-assertion helpers + the timestamp lint (foundation, no DB)
Unblocks the assertion rule independently of the seeder; lowest-risk, highest-leverage.

- **New `tests/_helpers/time.ts`** (the dir already exists): export
  - `minutesAgo(n, base = Date.now()): number` and `daysAgo(n, base = Date.now()): number` → epoch ms.
  - `expectWithinWindow(actual: Date | number, expected: Date | number, toleranceMs: number)` — generalizes `fail-closed.test.ts:241-244` (assert `> expected - tol && < expected + tol`).
  - `expectRecent(actual, withinMs)` — sugar for "stamped near now."
  These accept an injected `base` so callers honor `now?: Date` clock injection rather than racing the wall clock.
- **New `ops/scripts/check-no-literal-timestamps.ts`** — model `check-prod-env.ts`: a pure exported `runChecks(files: {path, source}[]): Finding[]` (no I/O) plus a thin `main()` that globs `tests/**/*.ts`. Flags:
  - `new Date("…literal…")` / `new Date('…literal…')` inside `tests/**` (the `new Date("2026-04-20")` anti-pattern).
  - `.getTime()).toBe(<numeric-literal>)` and `toEqual(new Date(<literal>))` against runtime-produced values.
  - Honors a whitelist file.
- **New `ops/seed/timestamp-lint-whitelist.json`** — `{ "allow": [{ "file": "tests/integration/imports/stripe-imports.test.ts", "line": 194, "reason": "externally-supplied Stripe fixture timestamp; field-fidelity check" }] }`. Whitelist entries are path+reason; line is advisory.
- **New `tests/unit/check-no-literal-timestamps.test.ts`** — model `check-prod-env.test.ts`: feed synthetic sources, assert flags fire on `new Date("…")` and pass on the relative idiom and on whitelisted lines.
- **Wire-in:** add `lint:timestamps` to `package.json` scripts and fold a `seed-lint` step into `make verify` (Makefile is Codex-live → see Coordination). Keep the script console-free per repo style: structured `runChecks` + `main()` using `console.error` only (Biome `noConsoleLog` flags `console.log` specifically; or add `ops/scripts/**` to the existing `biome.json` `src/bin/**`,`scripts/**` override).

**Exit:** `make verify` fails on a planted `new Date("2026-04-20")` in a test and on a `getTime() == literal`; passes on the relative idiom and the whitelisted Stripe line. `tests/_helpers/time.ts` exported and used by at least one existing window assertion refactored as a proof.

### Phase 1 — Deterministic primitives (pure, unit-tested)
- **New `src/seed/prng.ts`** — string-seeded deterministic PRNG (e.g. xfnv1a hash → mulberry32). `makeRng(masterSeed: string)`; derive sub-streams via `rng.derive(label)` so each generator/field gets an independent reproducible stream. No `Math.random` anywhere in `src/seed/**`.
- **New `src/seed/mask.ts`** — `maskValue(fieldName, value, rng)` and `maskObject(obj, rng)` that walk keys against `PII_FIELD_NAMES_SET` (imported from `src/observability/pii-fields.ts` — single source of truth). **Decision (recommended): deterministic, format-preserving fakes.** `email → <pseudonym>@<preserved-or-example-domain>` lowercased; `phone/phoneE164/fromNumber/toNumber → +1` + 10 deterministic digits (valid E164); `displayName → "First Last"` from a deterministic name table; `body/bodyText/subject/notes → length-similar lorem`. Determinism + valid shape is what lets masked contacts thread `findOrCreateCustomerByPhone/Email` (same input → same output → dedups identically across re-seeds and shards).
- **New `src/seed/time.ts`** — seed-side relative helpers: `daysAgoDate(n, now): Date`, `minutesAgoDate(n, now): Date` (= `now - offset`, never a literal), and a parameterized SQL fragment builder `relativeInterval(daysAgoParamIndex)` returning `now() - ($n::int || ' days')::interval` for backdating. Mirrors `analyst-projections.ts:69`.
- **New `src/seed/backdate.ts`** — `backdateCreatedAt(target, table, ids, daysAgo)` runs `UPDATE <table> SET created_at = now() - ($::int||' days')::interval WHERE id = ANY(...)` under the tenant target (privileged path where the app role lacks UPDATE, mirroring the fixtures' superuser usage). Covers customers/actions whose production insert stamps `now()`.
- **Unit tests:** `tests/unit/seed/prng.test.ts` (same seed → same sequence; different seed → different), `mask.test.ts` (idempotent, format-preserving, never leaks an un-masked PII key; same input→same output), `time.test.ts` (offsets are relative to injected `now`).

**Exit:** primitives pass unit tests; `maskObject` covers every name in `PII_FIELD_NAMES`; a masked email/phone round-trips through `findOrCreateCustomerBy*` to the *same* customer on re-seed (proven in Phase 5 integration test).

### Phase 2 — Generator registry + shard-agnostic target (the KEYSTONE seam)
- **New `src/seed/types.ts`**:
  - `interface TenantTarget { tenantId: TenantId; /* resolver, not a raw pool */ }` and a `TargetResolver` that maps a tenant to its pool/key. Default impl wraps today's `withTenant`/`getPool`; the interface is the documented place a future per-shard/per-key resolver plugs in **without touching generators** (KEYSTONE + UNIFICATION note).
  - `interface SeedContext { rng: Rng; now: Date; mask: Masker; archetype: VerticalArchetype; target: TenantTarget; }` — `now` is injected (clock-injection contract), never read from a fake timer.
  - `interface SeedGenerator { id: string; describe: string; seed(ctx: SeedContext): Promise<SeedTenantResult>; }`.
  - `interface SeedCorpusSpec { generatorId; archetypeIds; tenantCount; masterSeed; nowOverride?; targetResolver?; }` and `SeedReport { createdTenantIds: TenantId[]; perTenant: SeedTenantResult[]; }`.
- **New `src/seed/registry.ts`** — copy the `role-catalog.ts:151-176` shape exactly: module-level `Map<string, SeedGenerator>`, `registerSeedGenerator` (throws on dup id), `__test_clearSeedRegistry`, `listSeedGenerators`, `getSeedGenerator`. Generators self-register at module load.

**Exit:** registry returns sorted generators; a generator can run against the default resolver; `TenantTarget`/`TargetResolver` are the only place shard/key knowledge would ever live (verified by a dependency-cruiser note that `src/seed/generators/**` never import `pool.ts` directly).

### Phase 3 — First pluggable generators (production paths + temporal variety + masking)
All generators call **production functions directly** (the runner's approach, time-unpinned) and backdate server-`now()` rows via the relative idiom.

- **New `src/seed/provision.ts`** — extract the runner's send-capability wiring (runner.ts:91-107: `signet.put` google+telnyx, `reconcileTenantSecurityState`) into a reusable `provisionSeedTenant(tenantId)` so seeded tenants ship. (Mirrors `provisionSendCapabilities` in the test fixtures, but in `src/` for non-test use.)
- **New `src/seed/corpus.ts`** — orchestrator: for each tenant, `createTenant` (active/ready/active/healthy like `createTestTenant:57`) named from the archetype, `provisionSeedTenant`, optionally `seedPublicProfileFromVertical`, then invoke the chosen generator; collect `createdTenantIds` into `SeedReport`. **Does NOT auto-clean up** (demo wants the data; tests opt into cleanup via the report — see Phase 5).
- **New `src/seed/generators/*.ts`** (≥4, proving "multiple pluggable algorithms"):
  - `long-tail-history.ts` — the temporal-variety flagship: customers/messages/actions/payments spread across `daysAgo ∈ {0,1,3,7,30,90,180}` so analyst window-projections (`customerCount`, `revenueSummary`, `actionThroughput`) show old *and* new. Messages born backdated via `receivedAt` (inbound-sms.ts:69 / messages.ts); customers/actions backdated via `backdate.ts`; payments via `upsertExternalPayment` `occurredAt` (`src/persistence/external-payments.ts:103`).
  - `busy-week.ts` — dense recent activity (last 7 days), high pending-action count.
  - `cold-start.ts` — freshly onboarded tenant, minimal rows (exercises empty-state UI).
  - `adversarial-mix.ts` — injection-flavored inbound bodies (reuse the prompt-injection scenario corpora under `src/simulation/scenarios/*`), masked.
  All persona contacts run through `findOrCreateCustomerByPhone/Email` with **masked** values from `mask.ts`, so dedup threading is exercised, not bypassed.

**Exit:** `corpus.seed(spec)` with a fixed `masterSeed` produces, through production paths, a tenant whose `customerCount(windowDays:7)` < `customerCount(windowDays:180)` (temporal variety is observable), with all contact PII masked, reproducibly (two runs at the same seed → identical masked identities → same customer rows).

### Phase 4 — One command + reproducibility + factory-demo wiring
- **New `src/bin/seed.ts`** — model `src/bin/simulate.ts:17-23` env-bootstrap (set `NODE_ENV`/`DATABASE_URL` defaults *before* any import that calls `loadEnv`, then dynamic-import). Args: `seed <generator-id> [--tenants N] [--seed <master>] [--archetypes a,b,c] [--now <iso>] [--target dev|demo]`. Defaults to a fixed master seed for reproducibility; prints a `SeedReport` summary like `simulate.ts:printReport`. A production-shape guard (mirror `provision-tenant.ts` `--confirm-prod`) blocks seeding a prod-looking `DATABASE_URL` without explicit confirmation.
- **Wire `package.json`** `"seed": "tsx src/bin/seed.ts"`.
- **Factory DEMO path:** `--target demo` seeds the demo instances with the *same* generators (the EXIT requirement that one set of generators serves demo and, later, shards). No generator code differs between demo and shard — only the resolver.
- **Make target:** add `seed:` to the Makefile (Codex-live → Coordination).

**Exit:** `npm run seed -- long-tail-history --tenants 3 --archetypes plumbing,therapy,salon --seed demo-v1` produces a realistic, temporally-varied, masked 3-tenant corpus through production paths; rerun with the same seed is identical (idempotent identities, dedup-stable).

### Phase 5 — Test-isolation integration + the corpus integration test
- **`tests/integration/seed/corpus.test.ts`** (new): `registerTestHooks()`; call `corpus.seed({...small counts...})`; for each `report.createdTenantIds` call `trackTenantForCleanup(id)` (db-test-fixtures.ts:52) so the existing `afterEach` `cleanupTestTenants` wipes them. Assertions use **only** `tests/_helpers/time.ts` window helpers (never `== literal`): temporal variety via `customerCount` windows; masking-threads-dedup by re-seeding and asserting the same customer id; ship path via `shipOutboundActions`.
- **Isolation guardrails (respect the contract):**
  - Keep seeded counts small in the test (the LIMIT-50/500 crowding hazard, db-test-fixtures.ts:164-170); large corpora are for `npm run seed`, not the integration suite.
  - **No new platform-wide tables.** If a `seed_runs` ledger is wanted for provenance, make it **tenant-scoped** (one row per seeded tenant) so it auto-joins `discoverTenantChildTables` (db-test-fixtures.ts:106) — avoid adding to the hand-maintained platform-wide truncate list (192). (Recommendation: skip the table in v1; reproducibility comes from the deterministic seed, not a DB record.)
  - Serialized single-worker (`vitest.config.ts:23`) is untouched.
- **Migration (only if `seed_runs` is adopted):** `make migrate-create NAME=seed_runs_ledger`, plain SQL, `tenant_id` + RLS, forward-only (per CLAUDE.md).

**Exit:** the corpus integration test is green under the existing serialized harness, leaves zero residue (cleanup verified), and uses no `== literal` timestamp assertion. `make verify` (lint+timestamps-lint+type-check+test+build) is green.

### Phase 6 — Multi-shard fan-out + masked-real-import (deferred, design-only here)
- The driver already accepts a `TargetResolver`; multi-shard is "run the same generator against N targets." When per-tenant shards/keys land, implement a shard-aware resolver in `src/persistence/` (deployment concern) and the generators are unchanged. The per-tenant key boundary must align with the shard boundary (ISOLATION DECISION); the seeder never holds keys — it asks the resolver for the target.
- Masked-real-import path: feed a real export through `maskObject` (Phase 1) before the production insert, so realistic distributions arrive with no real PII. Same masker, different source.

**Exit (deferred):** documented seam; no code until the shard topology track lands its resolver.

---

## File-level change summary

New:
- `tests/_helpers/time.ts`; `tests/unit/check-no-literal-timestamps.test.ts`; `tests/unit/seed/{prng,mask,time}.test.ts`; `tests/integration/seed/corpus.test.ts`
- `ops/scripts/check-no-literal-timestamps.ts`; `ops/seed/timestamp-lint-whitelist.json`
- `src/seed/{types,registry,prng,mask,time,backdate,provision,corpus}.ts`; `src/seed/generators/{long-tail-history,busy-week,cold-start,adversarial-mix}.ts`
- `src/bin/seed.ts`
- (optional, Phase 5) `db/migrations/<ts>_seed_runs_ledger.sql`

Modified (coordinate — see below):
- `package.json` (already `M` in worktree): add `seed`, `lint:timestamps` scripts.
- `Makefile` (Codex-live): add `seed` target + `seed-lint` into `verify`.
- `biome.json` (optional): add `ops/scripts/**` to the existing console-override include.

Read-only reuse (no edits): `src/simulation/runner.ts`, `src/persistence/analyst-projections.ts`, `src/observability/pii-fields.ts`, `src/domain/vertical-catalog.ts`, `src/persistence/tenant-public-profile-seeder.ts`, `src/persistence/{customers,customer-emails,customer-phones,external-payments,messages}.ts`, `src/jobs/inbound-sms.ts`, `tests/integration/_helpers/db-test-fixtures.ts`.

---

## Risks

- **Backdating server-`now()` rows requires a privileged UPDATE.** The app role may lack UPDATE on some tables (append-only `events`, etc.). Mitigation: `backdate.ts` targets only mutable business tables (customers, actions); message rows are born-backdated via `receivedAt` and need no UPDATE; never backdate `events` (append-only, CLAUDE.md). If a needed table is UPDATE-revoked for the app role, route through the fixtures' privileged path pattern (db-test-fixtures.ts:260) for tests, and a documented admin path for demo seeding.
- **Masking that breaks dedup.** A non-deterministic or shape-invalid masker forks one persona into many customers and corrupts the corpus. Mitigation: determinism + format-preserving validity is a Phase-1 unit-test gate (round-trip through `findOrCreateCustomerBy*`).
- **LIMIT-crowding flakes** if a generator is run at scale inside the integration suite (db-test-fixtures.ts:164). Mitigation: small counts in tests; large corpora only via `npm run seed`.
- **Lint false-positives/negatives.** A regex-based timestamp lint can over/under-match. Mitigation: pure `runChecks` with a unit-test corpus of true/false cases + an explicit whitelist; keep it conservative (flag the two named anti-patterns, not all `Date` usage).
- **`loadEnv` import-order trap.** `src/bin/seed.ts` must set env defaults before importing anything that calls `loadEnv` (the documented hazard at `simulate.ts:11-23`); a static import will pin a wrong `DATABASE_URL`.
- **Seeding a prod database.** A misaimed `DATABASE_URL` could write masked junk into prod. Mitigation: `--confirm-prod`-style guard mirroring `ops/scripts/provision-tenant.ts`.

---

## Dependencies on other tracks

- **Shard/topology + per-tenant-key track (UNIFICATION).** The seed driver's `TargetResolver` is the same per-tenant boundary that track owns from the registry-scoping side. The default resolver (single `getPool()`) is shippable now; the multi-shard resolver is theirs to land. We expose the seam and consume their resolver — we must not duplicate or hardcode shard/key logic in `src/seed/**` (KEYSTONE).
- **Registry track (BIG CORRECTION).** `registerSeedGenerator` mirrors the landed `registerRole`/`registerActionHandler`/`registerPolicyRule` pattern. If a generic registry helper is extracted there, `src/seed/registry.ts` should adopt it rather than keep a parallel `Map`.
- **Simulation track.** `adversarial-mix` reuses `src/simulation/scenarios/*` corpora; if those move/rename, the generator import updates. No edits to the runner are needed.

---

## Codex-coordination notes (live work in this checkout)

Do **not** edit Codex's live files: `src/alarms/*`, `src/observability/baton/*`, `src/persistence/{alarm-state,baton-taint-violations}.ts`, `src/web/operator/witness-inbox.tsx`, and the live-modified `src/config/env.ts`, `src/web/server.ts`, `src/adapters/email/resend.ts`, `ops/scripts/check-prod-env.ts`. This plan touches none of them.

- **`Makefile` is Codex-live.** Append the `seed` target and the `seed-lint` line into `verify` at EOF / in a separate hunk; do not touch Codex's hunks. Coordinate the exact insertion point before editing.
- **`ops/scripts/check-prod-env.ts` is Codex-live** — we only *model* it; the new lint is a separate file (`check-no-literal-timestamps.ts`). No edit to the prod-env checker.
- **`package.json` already shows `M`.** Adding scripts is a small additive hunk; confirm with Codex it doesn't conflict with their in-flight `package.json` change before committing.
- **New tables auto-join cleanup only if `tenant_id`-scoped.** If `seed_runs` is added, keep it tenant-scoped so it never requires editing the platform-wide truncate list in `db-test-fixtures.ts:192` (which is adjacent to Codex's persistence changes).

---

## Open questions for Jeremy

1. **Masking strategy — confirm the recommendation.** Deterministic, format-preserving fakes (stable input→output, valid E164/email/name/lorem) so masked data threads `findOrCreateCustomerBy*` and reproduces across runs/shards. The alternative (pure random fakes) loses dedup-threading and reproducibility. Recommend deterministic format-preserving. Agree?
2. **`seed_runs` provenance ledger — want it or not?** Reproducibility already comes from the deterministic master seed. A tenant-scoped `seed_runs` table adds auditability (who seeded what, when, which seed) at the cost of a migration. Recommend deferring to v1.5. Keep deferred?
3. **Generator set for v1.** Proposed four: `long-tail-history`, `busy-week`, `cold-start`, `adversarial-mix`. Is there a specific demo shape (e.g. a "design-partner walkthrough" corpus) you want as a named generator now?
4. **Default master seed + corpus size for the factory DEMO instances.** What tenant count / archetype mix should `--target demo` default to, and is there a canonical demo seed string you want pinned?
5. **Timestamp-lint scope.** Restrict to `tests/**` only, or also scan `src/seed/**` (to forbid `new Date("…literal…")` inside generators)? Recommend both, since a literal in a generator defeats temporal variety.
