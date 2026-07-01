// Static module-boundary enforcement (GAP-F-010).
//
// CLAUDE.md and docs/repo-structure.md claim the module dependency rules
// are "Enforced by Biome (fails CI on cycle)". That was false — Biome ships
// only its recommended rules plus a handful of style rules; it has no
// import-cycle or layer-boundary check. This config makes the claim true:
// dependency-cruiser encodes the rules below and `npx depcruise` fails the
// `make verify` gate on any violation.
//
// WHAT THESE RULES PROTECT: runtime coupling. A cross-layer `import type`
// (depending on an INTERFACE / a domain TYPE) is dependency inversion — it
// is exactly how the layers are meant to talk to each other (web depends on
// the Telephony CONTRACT, not on TelnyxAdapter; the LLM adapter implements
// the AgentTransport CONTRACT). Type-only edges carry no runtime dependency
// and erase at compile time, so the boundary rules below forbid only
// NON-type-only (value/runtime) cross-layer edges via `dependencyTypesNot:
// ['type-only']`. The cycle rule likewise ignores type-only cycles — a
// type-only cycle is not a runtime cycle and cannot cause an init-order
// hazard.
//
// Rules encoded (from "Module Dependency Rules" in CLAUDE.md /
// repo-structure.md), as RUNTIME constraints:
//   - domain/      no runtime import from adapters|web|jobs|persistence|
//                  agents|hypervisor|signet|apprentice (pure logic)
//   - adapters/    only runtime-import domain/, signet/ (credential vault —
//                  see carve-out), + external SDKs
//   - persistence/ runtime-import domain/ + pg + web/auth/tokens (auth-row
//                  hashing carve-out); never adapters|agents|hypervisor|jobs
//   - signet/      runtime-import domain/ + persistence/tenant-context (v0
//                  Postgres vault carve-out); never web|jobs|agents|
//                  hypervisor|apprentice
//   - apprentice/  runtime-import domain/ (+ persistence Action type, which
//                  is type-only and thus unconstrained); never adapters|web|
//                  jobs|hypervisor|signet at runtime
//   - agents/      NEVER runtime-import adapters/ or web/ (containment:
//                  GAP-F-010 / F-015a — an agent cannot touch a vendor
//                  directly; the side effect goes through the shipper)
//   - hypervisor/  runtime-import domain|signet|persistence|observability
//                  (system-mode + apprentice confidence); never adapters|web
//   - jobs/        domain/persistence/agents/hypervisor/adapters
//   - web/         NEVER runtime-import adapters/ DIRECTLY. The composition
//                  root src/web/server.ts is the ONE allowed exception (the
//                  shipper/hypervisor path: adapters are reached only via
//                  src/jobs/ + src/web/server.ts).
//   - no RUNTIME import cycles anywhere
//
// DOCUMENTED CARVE-OUTS (intended deviations from the aspirational CLAUDE.md
// text, confirmed against the real architecture — see the LOCK-slice report):
//   (a) adapters/ → signet/  : OAuth-backed vendor adapters (gmail, google
//       calendar, qbo, stripe-imports) call signet/token-refresh
//       (ensureFreshAccessToken) to mint a fresh access token from the vault
//       before the vendor call. Signet is INFRASTRUCTURE (a credential
//       vault), not a vendor; the dependency is sound. Allowed below.
//   (b) signet/ → persistence/tenant-context : the v0 Signet stub IS a
//       Postgres-backed encrypted vault (repo-structure.md), so it opens a
//       tenant-scoped connection. Allowed below; no other persistence
//       module is reachable from signet/.
//   (c) persistence/ → web/auth/tokens : auth-row helpers (magic-links,
//       oauth-states, sessions) hash bearer tokens via the shared hasher.
//       Allowed below; no other web module is reachable from persistence/.
//
// NOT carved out — these are genuine violations this slice fixes:
//   - agents/ → adapters/ (pricing-bootstrap imported scrapeWebsite VALUE):
//     fixed by moving the scraper TYPE to domain/web-scrape and injecting the
//     concrete scraper from the jobs layer.
//   - web/webhooks/housecallpro.ts → adapters/fsm/housecallpro VALUE
//     (`new HousecallProAdapter()` inside a route handler): fixed by routing
//     adapter construction through the composition root and injecting it.

const ADAPTER_SIGNET_VALUE_OK =
  // OAuth token-refresh + the vault interface: infrastructure, not a vendor.
  '^src/signet/(token-refresh|interface|stub)\\.(ts|js)$';

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'no-circular',
      comment:
        'No SYNCHRONOUS RUNTIME import cycles (CLAUDE.md: "the dependency ' +
        'graph has no cycles"). The no-cycle rule exists to prevent ' +
        'module-load-order deadlocks (partially-initialized exports). Edges ' +
        'that cannot cause that are excluded from the TRIGGERING edge: ' +
        'type-only / type-import (compile-erased) and dynamic-import ' +
        '(deferred to call-time, after module init). A cycle whose every ' +
        'TRIGGERING edge is one of these is init-order-safe. A cycle with a ' +
        'plain synchronous value import in it still trips this rule (e.g. ' +
        'the cycle is reported from whichever participant has a value edge).',
      severity: 'error',
      from: {},
      to: {
        circular: true,
        dependencyTypesNot: ['type-only', 'type-import', 'dynamic-import'],
      },
    },
    {
      name: 'domain-is-pure',
      comment:
        'domain/ is pure logic: no runtime import from any other src module ' +
        '(adapters|web|jobs|persistence|agents|hypervisor|signet|apprentice).',
      severity: 'error',
      from: { path: '^src/domain/' },
      to: {
        path: '^src/(adapters|web|jobs|persistence|agents|hypervisor|signet|apprentice)/',
        dependencyTypesNot: ['type-only'],
      },
    },
    {
      name: 'adapters-only-domain-and-signet',
      comment:
        'adapters/ runtime-import only domain/, the Signet credential vault ' +
        '(token-refresh/interface/stub — carve-out a), and external SDKs. ' +
        'Never web|jobs|persistence|agents|hypervisor|apprentice at runtime.',
      severity: 'error',
      from: { path: '^src/adapters/' },
      to: {
        path: '^src/(web|jobs|persistence|agents|hypervisor|apprentice)/',
        dependencyTypesNot: ['type-only'],
      },
    },
    {
      name: 'adapters-signet-only-vault',
      comment:
        'adapters/ may runtime-reach signet/ ONLY at the credential-vault ' +
        'surface (token-refresh/interface/stub). No deeper signet internals.',
      severity: 'error',
      from: { path: '^src/adapters/' },
      to: {
        path: '^src/signet/',
        pathNot: ADAPTER_SIGNET_VALUE_OK,
        dependencyTypesNot: ['type-only'],
      },
    },
    {
      name: 'persistence-domain-and-pg-only',
      comment:
        'persistence/ runtime-import domain/ + pg + web/auth/tokens (carve-out ' +
        'c). Never adapters|agents|hypervisor|jobs at runtime.',
      severity: 'error',
      from: { path: '^src/persistence/' },
      to: {
        path: '^src/(adapters|agents|hypervisor|jobs)/',
        dependencyTypesNot: ['type-only'],
      },
    },
    {
      name: 'persistence-no-web-except-tokens',
      comment:
        'persistence/ may runtime-import web/auth/tokens (token hashing for ' +
        'auth rows) but nothing else from web/.',
      severity: 'error',
      from: { path: '^src/persistence/' },
      to: {
        path: '^src/web/',
        pathNot: '^src/web/auth/tokens\\.(ts|js)$',
        dependencyTypesNot: ['type-only'],
      },
    },
    {
      name: 'signet-domain-and-vault-only',
      comment:
        'signet/ runtime-import domain/ + persistence/tenant-context (v0 ' +
        'Postgres vault, carve-out b). Never web|jobs|agents|hypervisor|' +
        'apprentice at runtime.',
      severity: 'error',
      from: { path: '^src/signet/' },
      to: {
        path: '^src/(web|jobs|agents|hypervisor|apprentice)/',
        dependencyTypesNot: ['type-only'],
      },
    },
    {
      name: 'signet-persistence-only-tenant-context',
      comment:
        'signet/ stub may runtime-reach persistence/tenant-context (the ' +
        'Postgres vault) but no other persistence module.',
      severity: 'error',
      from: { path: '^src/signet/' },
      to: {
        path: '^src/persistence/',
        pathNot: '^src/persistence/tenant-context\\.(ts|js)$',
        dependencyTypesNot: ['type-only'],
      },
    },
    {
      name: 'apprentice-no-infra-at-runtime',
      comment:
        'apprentice/ runtime-import domain/ only (the persistence Action ' +
        'import is type-only and thus allowed). Never adapters|web|jobs|' +
        'hypervisor|signet at runtime.',
      severity: 'error',
      from: { path: '^src/apprentice/' },
      to: {
        path: '^src/(adapters|web|jobs|hypervisor|signet)/',
        dependencyTypesNot: ['type-only'],
      },
    },
    {
      name: 'agents-no-adapters',
      comment:
        'agents/ must NEVER runtime-import adapters/ (GAP-F-010 / F-015a ' +
        'containment: an agent cannot touch a vendor directly; the side ' +
        'effect goes through the shipper). Vendor deps are injected as ' +
        'domain-typed dependencies. (A type-only import would be benign, but ' +
        'agents currently have none — the rule is value-level.)',
      severity: 'error',
      from: { path: '^src/agents/' },
      to: { path: '^src/adapters/', dependencyTypesNot: ['type-only'] },
    },
    {
      name: 'agents-no-web',
      comment: 'agents/ must never runtime-import web/.',
      severity: 'error',
      from: { path: '^src/agents/' },
      to: { path: '^src/web/', dependencyTypesNot: ['type-only'] },
    },
    {
      name: 'hypervisor-allowed-layers',
      comment:
        'hypervisor/ runtime-import domain|signet|persistence (event-log ' +
        'writes)|observability (system-mode)|apprentice (confidence). Never ' +
        'adapters|web|jobs at runtime.',
      severity: 'error',
      from: { path: '^src/hypervisor/' },
      to: {
        path: '^src/(adapters|web|jobs)/',
        dependencyTypesNot: ['type-only'],
      },
    },
    {
      name: 'web-not-adapters-except-server',
      comment:
        'web/ must not runtime-import adapters/ DIRECTLY. The composition ' +
        'root src/web/server.ts is the single allowed exception — it wires ' +
        'the real adapters into the app (the shipper/hypervisor path: ' +
        'adapters are reached only via src/jobs/ + src/web/server.ts). Other ' +
        'web files take an adapter as an injected, interface-typed dependency ' +
        '(import type — which this rule permits).',
      severity: 'error',
      from: {
        path: '^src/web/',
        pathNot: '^src/web/server\\.(ts|js)$',
      },
      to: { path: '^src/adapters/', dependencyTypesNot: ['type-only'] },
    },
    {
      name: 'design-pure-presentation',
      comment:
        'src/web/design/** is the governed styling namespace (the shared Shell ' +
        'now; tokens/contracts/rules in later phases of plan 05). It is pure ' +
        'presentation over domain types and may runtime-import ONLY domain/ and ' +
        'other design/ modules (plus external framework types like hono/jsx). It ' +
        'must NEVER runtime-import adapters|agents|jobs|persistence|hypervisor|' +
        'signet|apprentice|factory, nor any OTHER web/ module — the Shell is the ' +
        'ROOT that pages import, not the reverse. Type-only edges are ' +
        'compile-erased and permitted.',
      severity: 'error',
      from: { path: '^src/web/design/' },
      to: {
        path: '^src/',
        pathNot: '^src/(domain|web/design)/',
        dependencyTypesNot: ['type-only'],
      },
    },
    {
      name: 'factory-not-web',
      comment:
        'factory/ is the software-factory control plane (plan 06): jobs-like / ' +
        'meta-plane. It runtime-imports domain|persistence|jobs|adapters but ' +
        'NEVER web/ — the web-facing factory surface (web/factory/) depends on ' +
        'factory/, not the reverse. (A type-only edge is compile-erased and ' +
        'permitted; this forbids a value/runtime import.)',
      severity: 'error',
      from: { path: '^src/factory/' },
      to: { path: '^src/web/', dependencyTypesNot: ['type-only'] },
    },
    {
      name: 'lower-layers-no-factory',
      comment:
        'The lower layers (domain|adapters|persistence|signet|apprentice|' +
        'agents|hypervisor) must NEVER runtime-import factory/. factory/ sits ' +
        'at the top of the stack (jobs-like control plane); only jobs/ and the ' +
        'web/factory/ surface reach into it. This keeps the meta-plane from ' +
        'leaking back into pure/infra layers (same containment style as the ' +
        'other per-layer rules).',
      severity: 'error',
      from: {
        path: '^src/(domain|adapters|persistence|signet|apprentice|agents|hypervisor)/',
      },
      to: { path: '^src/factory/', dependencyTypesNot: ['type-only'] },
    },
    {
      name: 'seed-generators-no-direct-pool',
      comment:
        'src/seed/generators/** must reach the DB ONLY through the TargetResolver ' +
        'seam (src/seed/types.ts → persistence/shard-resolver), never import ' +
        'persistence/pool directly. This keeps generators shard-agnostic: shard/key ' +
        'knowledge lives behind the resolver, so a generator is unchanged when a ' +
        'per-shard resolver lands (plan 04 KEYSTONE; kindex isolation-model ' +
        'c7e598d3e007). The default resolver (defaultTargetResolver in types.ts) is ' +
        'reference-identical to shard-resolver.resolveTenantPool.',
      severity: 'error',
      from: { path: '^src/seed/generators/' },
      to: { path: '^src/persistence/pool\\.(ts|js)$' },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    tsConfig: { fileName: 'tsconfig.json' },
    tsPreCompilationDeps: true,
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default', 'types'],
      extensions: ['.ts', '.tsx', '.js', '.jsx', '.json'],
    },
    // Only enforce against application source. Tests, scripts, the bin entry
    // points, and generated/pact code are not subject to the layer rules.
    includeOnly: '^src/',
    exclude: {
      path: '^src/(from-pact|bin)/',
    },
  },
};
