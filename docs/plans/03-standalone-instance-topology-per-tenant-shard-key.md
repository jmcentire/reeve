# Standalone-Instance Topology — Per-Tenant Shard + Per-Tenant Key, Shard-Agnostic Core

**Author:** Claude (planning subagent) · **Date:** 2026-06-30
**Authority frame:** This is a bounded implementation plan for Codex to coordinate and Jeremy to direct/accept. It does not self-select a slice or self-merge.
**Grounding decisions:** kindex `c7e598d3e007` (isolation-model decision, Sim-endorsed) and `687a21071349` (registry-already-landed correction). New concrete mapping captured as kindex `58e0b7637c7b` (implements `c7e598d3e007`).

---

## Objective

Make reeve able to run a **top-tier STANDALONE tenant** on its **own Postgres shard with its own encryption key**, while the **same core** continues to serve the **lower tier** (shared shard + RLS). The non-negotiable keystone (per `c7e598d3e007`): **application code stays shard-agnostic** — persistence code knows only "the connection (and key) for THIS tenant," and shard topology is a *deployment/provisioning* concern, not an application concern. Done right, adding a per-tenant shard is a provisioning change, not a code change.

Why physical separation and not more RLS: RLS fails **silently** (a policy bug leaks cross-tenant and is undetectable); per-shard + per-key fails **loudly and recoverably** (provision/rotate/restore failures are immediately observable). For a governance product, "standalone" must mean physical separation or we're selling what we don't deliver.

This plan deliberately lands as **indirection first, topology later**: every phase before shard provisioning is behavior-preserving against the single DB.

---

## Current state (file:line evidence)

### One shared pool, no tenant routing
- `src/persistence/pool.ts:11-23` — a single `pg.Pool` built from `env.DATABASE_URL`, `max: 10`. This is the only pool the business path uses.
- `src/persistence/tenant-context.ts:40-42` — `withTenant(tenantId, fn)` calls `getPool()` with **no tenant routing**; it only sets `app.current_tenant_id` via `set_config(..., true)` inside a `BEGIN/COMMIT` (line 44-49). `withSystem` (line 74-75) and `tenantQuery` (line 85-93) likewise call `getPool()`.
- RLS is the *only* isolation today: `db/migrations/20260427210100_tenant_context_function.sql` defines `app_current_tenant_id()` which raises `P0001` when context is unset; every business table has `FORCE ROW LEVEL SECURITY` (e.g. `db/schema.sql:608` for `events`).

### One global encryption key; PII is plaintext
- `src/signet/stub.ts:41-45` — `deriveKey()` = `SHA-256(env.SIGNET_STUB_ENCRYPTION_KEY)`. **No tenant argument.** One key for the whole fleet, protecting only `signet_vault_stub` (the per-credential AES-256-GCM at `stub.ts:53-70`).
- Customer PII (`customers`, `customer_emails`, `customer_phones`, voice transcripts, etc.) is **plaintext** columns protected only by RLS — there is no column crypto for PII today.
- `src/signet/interface.ts:11-12` already anticipates the swap: "The encryption key is derived from a server-side secret (env-derived in the v0 stub; HSM/KMS in real Signet)" and `stub.ts:13-15` says "v0.1 swaps to real Signet (out-of-process, separately-attested key management) under the same SignetClient interface." The interface boundary for per-tenant keys already exists.

### Runtime role is not the table owner (the property to preserve per-shard)
- `ops/scripts/setup-neon-roles.ts:104-212` provisions two roles on a database: `reeve` (NOBYPASSRLS application role) and `reeve_auth` (BYPASSRLS auth role). Append-only is enforced by REVOKE: `setup-neon-roles.ts:185-197` claws back `UPDATE, DELETE` on `events` + `business_analyses` from `reeve`, matching migrations `20260613075422_events_revoke_update_delete.sql`. This makes the append-only triggers/REVOKE **un-bypassable by the runtime role**. This property must hold on **every shard**, not just the shared DB.

### Cross-tenant seams that break under sharding
- `src/persistence/operators.ts:151-161` — `lookupOperatorByEmail()` uses `getAuthPool()` (BYPASSRLS) to find an operator **pre-tenant, by email**. On a shard model the operator's row lives on the tenant's shard; you cannot find it without first knowing the tenant → needs a **control-plane identity directory** (email → tenant).
- `src/persistence/tenants.ts:231-257` — `listAllActiveTenants()` and `listAllTenants()` query `getAuthPool()` to enumerate **all** tenants for the scheduler's per-tenant cron and the admin console. On a shard model there is no single DB that sees all tenants → must enumerate a **tenant directory** then fan out per-shard.
- `src/web/auth/flows.ts:342-343` — tenant lookup by id via `getAuthPool()` in the auth flow.
- `src/persistence/tenants.ts:92-132` — `createTenant()` does a `withSystem` self-referential-context INSERT into the single DB. On a shard model it must target the tenant's **destination shard** and write the **directory row** on the control plane.

### Direct `getPool()` callers are all control-plane / platform tables (the zero-conflict insight)
- The 7 direct `getPool()` callers outside `pool.ts` are: `operation-manifest.ts`, `stack-health.ts`, `trace-samples.ts`, `baton-taint-violations.ts`, `contract-violations.ts`, `alarm-state.ts` (and `pool.ts` itself). **None of these is per-tenant business data** — they are platform/observability/control-plane tables. This means we can re-frame `getPool()` as "the control-plane pool" and change **only** `withTenant`/`withSystem`/`tenantQuery` to route per-tenant, touching **zero** of those 7 files. Two of them (`alarm-state.ts`, `baton-taint-violations.ts`) are in the **live Codex slice** — so this framing avoids conflict entirely (see Codex-coordination).

### Provisioning scaffolding already exists (the hook)
- `src/jobs/provisioning-service.ts:116-129` — `provisionTenant()` is the authority-explicit, audited, idempotent entry point that mints a tenant via `createTenant`. `provisionTenantNumberForLifecycle` (line 149-207) already drives a `provisioning_state` machine (`unprovisioned → provisioning → ready|failed`) around an idempotent external provisioning step (`operation_manifest` + check-then-order). **Shard allocation hangs naturally on this exact pattern.**
- `src/domain/tenant-lifecycle.ts` owns the `provisioning_state` FSM; `ops/scripts/provision-tenant.ts` and `ops/scripts/tenant-lifecycle.ts` are the CLI surfaces.

### Registry subsystem already landed (unification target)
- `src/domain/role-catalog.ts:153` `registerRole`, `src/hypervisor/policies.ts` `registerPolicyRule`, `src/jobs/outbound-action.ts` `registerActionHandler`, plus `src/plugins/{manifest,loader,bootstrap}.ts`. `src/plugins/bootstrap.ts:4-6` states first-party plugins load **process-wide** and "External plugins (Tier 1+, marketplace) will be loaded **per-tenant** from a different surface; that machinery lands in a later slice." **That per-tenant registry scoping is the same unbuilt boundary as the per-tenant shard** (see Unification).

### No AsyncLocalStorage in persistence
- `grep` shows ALS used only in `src/tracing/sampling.ts`, `src/observability/sentinel.ts`, `src/observability/sentry.ts` — **not** in `persistence/`. Today each `withTenant` grabs a fresh connection from `max:10`, and nested calls each grab another (`events.ts:12` "appendEvent: standalone — opens its own withTenant connection"). On a shard model with smaller per-shard pools this nested-acquire pattern is a starvation risk.

---

## Design (the keystone, stated precisely)

1. **Resolver behind the persistence boundary.** A `TenantConnectionResolver` lives in `persistence/` (CLAUDE.md: persistence imports only `domain/` + `pg`). `withTenant(tenantId, fn)` asks the resolver for the pool for `tenantId`; in phase 1 the resolver returns `getPool()` (the single DB) for every tenant. Persistence modules never learn shards exist. **This is the keystone.**

2. **`getPool()` is re-framed as the control-plane pool** — no rename, no edits to its 7 platform-table callers. Only `withTenant/withSystem/tenantQuery` get the resolver.

3. **Per-tenant key rides behind `SignetClient`.** `deriveKey()` → `deriveKey(tenantId)`. The **stub** derives a per-tenant-distinct key via `HKDF(masterSecret, tenantId)` so the per-tenant code path is exercised in dev/test without new infra. **Real** per-tenant keys + **escrow** live in the **out-of-process Signet service's KMS** — reeve's `signet/` module never imports a KMS SDK (CLAUDE.md forbids `signet/ → adapters/`). The per-tenant key boundary **aligns with the shard boundary**: a per-tenant key is only ever issued to a standalone shard; we **never** put a per-tenant key on a shared shard (decision nuance 1 — that is the intractable per-row-crypto version).

4. **PII protection on standalone = shard-level encryption-at-rest keyed by the tenant key** (KMS-managed at the database/storage layer), **not** per-column crypto. On the shared tier, PII stays RLS-protected plaintext (status quo). This honors nuance 1 directly.

5. **Preserve runtime-role ≠ owner on every shard** (property c): `setup-neon-roles.ts` runs as a **per-shard provisioning step**; append-only REVOKE + triggers stay un-bypassable on each shard.

6. **Append-only events + bitemporal are per-shard, unaffected** (decision nuance 2). Each shard has its own hash chain + Tessera attestation root. Cross-shard temporal/meta queries are out of scope by design.

7. **AsyncLocalStorage connection reuse** so a nested `withTenant` (same tenant, same request) reuses the open connection instead of acquiring a second — protects against per-request connection-count starvation that a small per-shard pool would expose.

8. **Key rotation / backup-restore / break-glass** are **per-shard** operations (decision nuances 3, 4): rotation = transactional old+new-valid window then KMS swap; backup/restore per-tenant; escrow in a **separate** KMS with its own DR, never co-located with the data; break-glass via Shamir per the playbook.

9. **Cross-tenant analytics = a separate encrypted read path** (decision nuance 2), never by weakening a shard boundary.

---

## Phased plan with exit criteria

### Phase 0 — Resolver indirection (behavior-preserving)
Introduce the seam with no topology change.

- **New `src/persistence/shard-resolver.ts`**: `resolveTenantPool(tenantId): Promise<pg.Pool>` and `resolveControlPlanePool(): pg.Pool`. Phase-0 impl: both return `getPool()`. Add `withSystemOn(target, fn)` variant that accepts an optional shard target (defaults to control-plane pool).
- **Edit `src/persistence/tenant-context.ts`** (mine — NOT in the live set): `withTenant`/`tenantQuery` acquire from `await resolveTenantPool(tenantId)` instead of `getPool()` directly. Keep `set_config` + BEGIN/COMMIT semantics identical, and keep the `isolationSink` path (line 65-67) intact.
- **No edits** to `pool.ts` or the 7 direct `getPool()` callers.
- **Tests:** `tests/integration/persistence/shard-resolver.test.ts` — assert resolver returns the control-plane pool for any tenant in phase 0; assert all existing tenant-isolation property tests (`tests/.../cross-tenant-isolation`) still pass unchanged.

**Exit criteria:** full `make verify` + integration suite green with zero behavioral diff; `grep` confirms `withTenant` no longer calls `getPool()` directly; the keystone test "persistence module references no shard concept" passes (a lint/grep assertion).

### Phase 1 — Tenant directory + key-ref catalog (control plane)
Record topology metadata; still all-on-single-DB.

- **New migration `db/migrations/<ts>_tenant_directory.sql`** on the **control plane**: `tenant_directory(tenant_id PK, tier text check (tier in ('shared','standalone')), shard_id text, connection_ref text, key_ref text, status text, created_at, updated_at)`. Lives outside RLS (it is control-plane metadata keyed by tenant_id but read pre-routing). The `connection_ref`/`key_ref` are **opaque pointers** (a secret name / KMS key id), never the secret itself.
- **New `src/persistence/tenant-directory.ts`**: read/write the directory via the control-plane pool, with an **in-process LRU + short TTL cache** (directory lookups happen on every `withTenant`). Cache invalidation hook on provisioning transitions.
- **Resolver upgrade:** `resolveTenantPool` consults the directory; `tier='shared'` (the default, and every existing tenant) → control-plane pool; `tier='standalone'` → a lazily-built, cached per-shard `pg.Pool` from `connection_ref` (resolved from Fly secrets / env, not stored in the row).
- **Backfill:** every existing tenant gets a `tier='shared'` directory row (data migration).
- **New env (additive, coordinate with Codex):** `src/config/env.ts` gains an optional shard-secret naming convention doc + a control-plane URL alias (default to `DATABASE_URL`). Additive only.

**Exit criteria:** directory exists, every tenant has a `shared` row, resolver reads it, all tenants still resolve to the single DB; integration test proves a hand-inserted `standalone` row with a connection_ref pointing at a second local Postgres routes there and RLS+append-only still hold on that second DB.

### Phase 2 — Per-tenant key behind SignetClient
Make encryption tenant-keyed without new infra.

- **Edit `src/signet/stub.ts`**: `deriveKey()` → `deriveKey(tenantId)` using `HKDF-SHA256(masterSecret, salt=tenantId)`; thread `tenantId` through `encryptValue`/`decryptValue`/`putIn`/`getIn`. (mine — not in live set.)
- **Interface:** `src/signet/interface.ts` is already tenant-scoped on every method; no signature change needed for callers. Document that key material is per-tenant.
- **Backward-compat:** a one-shot re-encrypt pass for existing `signet_vault_stub` rows from global-key → per-tenant-key (a `withTenant` loop, idempotent, additive — read with old key, write with new), gated behind a migration flag. **Coordinate carefully**: this is the only data-touching step on the shared tier.
- **Stub stays in-DB; real key escrow is the out-of-process Signet service** (separate KMS, own DR). Document the handoff contract: the standalone shard's key_ref points at the KMS key; the shared tier keeps the single master secret (HKDF-derived per tenant).

**Exit criteria:** vault round-trips per-tenant-keyed; two tenants cannot decrypt each other's credentials even with a forced row swap (extend the existing `stub.ts:270` tenant-mismatch guard with a crypto-level test); re-encrypt pass is idempotent and reversible-forward.

### Phase 3 — Shard provisioning (the topology change)
Make standalone real, driven by the existing lifecycle FSM.

- **New `src/jobs/provision-shard.ts`** (sibling to `provision-tenant.ts`): idempotent (via `operation_manifest`, same pattern as `provisionTenantNumber`) — allocate a Postgres (Neon project/branch or Fly Postgres), run **`setup-neon-roles.ts` per-shard** (property c), apply migrations to the shard, deposit the connection secret, mint the per-tenant KMS key + escrow, write the `tenant_directory` row `tier='standalone'`, then **migrate the tenant's data** from shared → shard (export tenant rows by RLS, import into the shard) and flip the directory atomically.
- **Edit `src/jobs/provisioning-service.ts`**: add `promoteTenantToStandalone(args)` that authorizes (platform_admin only), drives a new `provisioning_state` sub-flow, and calls `provision-shard.ts`. Re-use `transitionProvisioningState` evidence-bearing pattern (line 167-205) so `ready` is only set on real evidence.
- **Edit `createTenant` path** so a tenant born standalone (rare; usually promote-after-the-fact) routes its first insert to the destination shard via `withSystemOn`.
- **CLI:** extend `ops/scripts/tenant-lifecycle.ts` with a `promote-standalone` verb.

**Exit criteria:** an integration test provisions a second local Postgres, promotes a seeded tenant to it, and proves: data moved, directory flipped atomically, old shared-tier rows tombstoned, RLS + append-only REVOKE present on the shard, the tenant's traffic now resolves to the shard, and a different tenant is unaffected. Re-running promotion is a no-op.

### Phase 4 — Connection reuse + rotation + backup/restore + break-glass
Operational durability.

- **ALS connection reuse:** `tenant-context.ts` wraps the request in `AsyncLocalStorage`; nested `withTenant(sameTenant)` reuses the open client. Add a starvation regression test (deeply nested `withTenant` under a small pool).
- **Key rotation:** `src/jobs/rotate-tenant-key.ts` — per-shard transactional rotation (old+new valid window, atomic commit/rollback, KMS swap). Break-glass advantage: rotate one tenant without fleet downtime.
- **Backup/restore:** per-tenant snapshot + restore runbook; **escrow in a separate KMS** with independent DR.
- **Break-glass:** Shamir-split recovery per the playbook; documented runbook under `docs/production-stability/runbooks/`.

**Exit criteria:** nested-withTenant test green under `max:2`; rotation test proves both keys decrypt during the window and only the new key after commit; restore test rebuilds a shard from snapshot + escrowed key; break-glass runbook reviewed.

### Phase 5 — Cross-tenant analytics + scheduler fan-out
Close the cross-tenant seams sharding opened.

- **Scheduler fan-out:** replace `listAllActiveTenants` single-query with "enumerate `tenant_directory` → group by shard → fan out per-shard." Edit callers in `src/jobs/scheduler.ts`.
- **Identity directory:** control-plane `operator_directory(email → tenant_id, operator_id)` populated on operator create/rename; `lookupOperatorByEmail` resolves the tenant via the directory, then authenticates on the tenant's shard. (See Open Questions on auth-table topology.)
- **Cross-tenant analytics:** a **separate encrypted read path** (materialized into a dedicated analytics store under separate access control); never a cross-shard JOIN against live shards.

**Exit criteria:** scheduler iterates standalone + shared tenants correctly in one cycle; admin console lists the full estate via the directory; auth-by-email works for a standalone tenant; analytics path has its own access control and touches no live shard directly.

---

## File-level change inventory

| File | Change | Phase | Live-Codex? |
|---|---|---|---|
| `src/persistence/shard-resolver.ts` | NEW — resolver + control-plane accessor | 0 | no |
| `src/persistence/tenant-context.ts` | route `withTenant`/`withSystem`/`tenantQuery` via resolver; ALS reuse | 0,4 | no (mine) |
| `src/persistence/pool.ts` | none (re-framed as control-plane pool) | — | no |
| `src/persistence/tenant-directory.ts` | NEW — directory CRUD + LRU cache | 1 | no |
| `db/migrations/<ts>_tenant_directory.sql` | NEW — control-plane directory table | 1 | no |
| `src/config/env.ts` | additive: control-plane URL alias + shard-secret convention | 1 | **YES — coordinate** |
| `src/signet/stub.ts` | `deriveKey(tenantId)` via HKDF; thread tenantId | 2 | no |
| `src/signet/interface.ts` | doc only | 2 | no |
| `src/jobs/provision-shard.ts` | NEW — idempotent shard provisioning | 3 | no |
| `src/jobs/provisioning-service.ts` | `promoteTenantToStandalone` | 3 | no |
| `src/persistence/tenants.ts` | `createTenant` shard-targeted via `withSystemOn` | 3 | no |
| `ops/scripts/setup-neon-roles.ts` | invoked per-shard (no code change; new caller) | 3 | no |
| `ops/scripts/tenant-lifecycle.ts` | `promote-standalone` verb | 3 | no |
| `src/jobs/rotate-tenant-key.ts` | NEW — per-shard rotation | 4 | no |
| `src/jobs/scheduler.ts` | per-shard fan-out | 5 | no |
| `src/persistence/operators.ts` | `lookupOperatorByEmail` via identity directory | 5 | no |
| `src/persistence/operator-directory.ts` | NEW — control-plane email→tenant index | 5 | no |

The 7 direct `getPool()` callers (`operation-manifest`, `stack-health`, `trace-samples`, `baton-taint-violations`, `contract-violations`, `alarm-state`) get **no edits** in any phase.

---

## Risks

1. **Directory-cache staleness during promotion.** `resolveTenantPool` caches the directory; a tenant mid-promotion could resolve to the wrong DB. Mitigation: atomic directory flip is the *last* step; explicit cache-invalidation on the transition; a short TTL; promotion runs the tenant read-only during the cutover window.
2. **Re-encrypt pass (Phase 2) is the one data-touching step on the shared tier.** A bug corrupts vault rows. Mitigation: idempotent read-old/write-new, dry-run mode, per-row verification before delete-of-old, backup first. This is the highest-blast-radius change; gate it behind explicit Jeremy sign-off.
3. **Per-shard pool multiplication.** N standalone tenants = N pools × `max`. Connection budget can blow up. Mitigation: small per-shard `max`, ALS reuse (Phase 4), lazy pool creation + idle eviction, a hard cap on concurrent standalone pools per process.
4. **Migration data-move (Phase 3) correctness.** Moving a tenant's rows across all business tables by RLS export must be exhaustive (FKs, append-only chains, hash-chain continuity). Mitigation: drive from the schema's table list, verify row counts + chain head, keep shared-tier rows tombstoned (not deleted) until verified.
5. **Append-only chain continuity across the move.** The events hash chain (`events_hash_chain`, `events_chain_seq`) must remain verifiable on the shard. Mitigation: move the chain intact; re-anchor Tessera attestation root on the shard; test chain verification post-move.
6. **Auth-by-email is a cross-tenant seam with security weight.** A control-plane identity directory becomes a high-value target (email→tenant enumeration). Mitigation: directory holds no secrets, only routing; magic-link verification still happens on the tenant shard.
7. **KMS as a new hard dependency / SPOF for standalone tenants.** A KMS outage makes a standalone shard undecryptable. Mitigation: escrow with independent DR; break-glass Shamir; the shared tier keeps the env-master path (no new SPOF for the lower tier).
8. **Scope creep into the registry track.** This plan and the registry per-tenant-scoping plan share the resolver; building both abstractions divergently risks two incompatible "per-tenant context" notions. Mitigation: see Unification — one resolver, two consumers.

---

## Dependencies on other tracks

- **Registry per-tenant-scoping track (UNIFICATION):** `src/plugins/bootstrap.ts:4-6` explicitly defers per-tenant plugin loading. "Registry per-tenant scoping" and "topology per-tenant shard" are **the same unbuilt isolation boundary from two sides**: both need a single notion of "the context for THIS tenant." The `TenantConnectionResolver` (Phase 0) should be the substrate the per-tenant registry scoping also consumes (a tenant's resolved context carries both its connection/key AND its active plugin/registry set). **Neither abstraction should be pre-built beyond what a concrete second consumer forces** (per CLAUDE.md's "design the abstraction once the constraint appears"). Coordinate so the registry track does not invent a parallel per-tenant container.
- **Real Signet extraction:** Phase 2's real per-tenant KMS keys depend on the out-of-process Signet service existing. Until then the HKDF stub is the stand-in; the shared tier never needs real Signet.
- **Provisioning-core slice (kindex `1d470381648a`):** Phase 3 builds directly on `provisioning-service.ts` and the `provisioning_state` FSM. Confirm that slice's authority model is settled before adding `promoteTenantToStandalone`.
- **Stack components (Baton/Witness/alarms):** these write to **control-plane** tables (`alarm_state`, `baton_taint_violations`) and must stay on the control-plane pool — they are explicitly *not* sharded. The plan's `getPool()`-is-control-plane framing guarantees this.

---

## Codex coordination

- **Live slice = alarms/baton/witness.** Files Codex is actively editing per the checkout: `src/alarms/*`, `src/observability/baton/*`, `src/persistence/{alarm-state,baton-taint-violations}.ts`, `src/web/operator/witness-inbox.tsx`, plus live-modified `src/config/env.ts`, `src/web/server.ts`, `Makefile`, `src/adapters/email/resend.ts`, `ops/scripts/check-prod-env.ts`. **This plan plans no edits to those alarms/baton/witness files** — and the `getPool()`-is-control-plane framing means `alarm-state.ts` and `baton-taint-violations.ts` need **zero** changes for sharding (they are control-plane tables, correctly so).
- **Only real overlap: `src/config/env.ts`.** Phase 1 needs an additive env key (control-plane URL alias + shard-secret convention). Codex is also editing env.ts. **Coordinate the hunk**: add my keys after their Baton block, as a separate additive section; do not reorder their additions. Land my env change only after their slice merges, or hand them the exact additive block to include.
- **`tenant-context.ts`, `pool.ts`, `tenants.ts`, `signet/stub.ts`, `provisioning-service.ts` are NOT in the live set** — these are mine to edit, but announce ownership so Codex does not pick up the resolver work in parallel.
- **Sequencing ask:** land Phase 0 (pure indirection) first and independently — it has zero behavioral diff and zero overlap, so it can merge without waiting on the alarms slice.

---

## Open questions for Jeremy

1. **Auth-table topology.** Do `magic_links`, `auth_events`, `operator_sessions` stay **control-plane global**, or move **per-shard**? A magic link is issued before the tenant is known but verified after `lookupOperatorByEmail` resolves the tenant. My lean: identity directory (email→tenant) + magic-link issuance on control plane; session + auth_events on the tenant shard. Confirm.
2. **Promotion data-move vs. born-standalone.** Is the common path "create shared, later promote to standalone" (data migration required), or do top-tier customers get born standalone (no migration, simpler)? This decides whether Phase 3's data-move is on the critical path.
3. **Shard substrate.** Neon project-per-tenant (branches/restore points, `NEON_API_KEY` already in env), Fly Postgres per tenant, or customer-hosted? This sets `provision-shard.ts`'s concrete adapter.
4. **KMS choice + escrow location** for real per-tenant keys (Phase 2/4). The decision says "separate KMS with its own DR, not co-located." Which KMS, and where does escrow live?
5. **Shared-tier vault re-encrypt (Phase 2).** Acceptable to run the one data-touching re-encrypt pass on the shared `signet_vault_stub`, or keep the shared tier on the global key and apply per-tenant keys **only** to standalone shards? (The latter is lower-risk and still honors the decision — per-tenant key aligns with the shard boundary; the shared tier arguably doesn't need it.)
6. **Cross-tenant analytics urgency.** Is the separate encrypted analytics read path (Phase 5) needed for v1, or deferred until a concrete cross-tenant report is requested (per nuance 2, "out of scope by design unless needed")?
7. **Registry unification ownership.** Should the per-tenant *registry* scoping and this *topology* track be planned/owned together (shared resolver substrate), or sequenced with topology first and registry consuming it later?
