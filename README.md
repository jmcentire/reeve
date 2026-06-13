# Reeve

Software you talk to.

Reeve is the operational layer for small service businesses — scheduling, billing, customer communication, follow-ups, reminders. The operator interacts with reeve through conversation, not through screens. Reeve starts as an apprentice that learns how the operator runs their business; after the first 30 days of teaching, the apprentice handles most of the work and surfaces only what needs human judgment.

This is the implementation. The plan is in [`docs/`](docs/).

## Where to start

- [`docs/architecture.md`](docs/architecture.md) — foundational decisions, principals, domain model, hypervisor, phase model.
- [`docs/build-plan.md`](docs/build-plan.md) — phased roadmap (v0 / v0.5 / v1).
- [`docs/sprint-deliverables.md`](docs/sprint-deliverables.md) — file-level deliverables and exit criteria per sprint.
- [`docs/role-and-scenarios.md`](docs/role-and-scenarios.md) — how reeve operates safely; five operator scenarios.
- [`CLAUDE.md`](CLAUDE.md) — operating manual for Claude when contributing.

## Status

The repo is beyond the original Sprint 0 plan. The foundation containment spine,
operator surfaces, self-serve signup, provisioning control plane, and local test
suite are implemented. The current release-readiness source of truth is
[`docs/release-readiness-checklist.md`](docs/release-readiness-checklist.md).

Current merged main includes:

- tenant isolation, append-only audit chain, ship-time policy gates, system-mode
  safety, operation-manifest recovery, and denial receipts;
- operator chat, review queue, public booking/profile, notifications, customer
  compliance, imports, Telnyx webhooks, Gmail/Calendar polling, and Stripe
  Connect sandbox paths;
- platform-admin console, pending-only self-serve signup, onboarding, tenant
  lifecycle state machines, and authority gates.

The latest merged slices are provisioning `ready` evidence gating plus
self-serve tenant binding, the RLS meta-guard wildcard regression fix, and
direct Stripe platform billing webhooks replacing Herald runtime coupling.

There are no open PRs in the repository as of the readiness snapshot.

The repo is not production-certified yet. Live staging proof, production manual
validation, pager rehearsal, restore drill, vendor-console checks, legal
artifacts, and design-partner evidence remain explicit checklist items.

## Dev quickstart

Prereqs on your machine: Node 20+, Docker (Desktop / Colima / OrbStack), `direnv`, `dbmate` (`brew install dbmate` on macOS), and the API keys in `.envrc.example` populated via `~/.profile` or a private `.envrc`.

```bash
git clone git@github.com:jmcentire/reeve.git
cd reeve
cp .envrc.example .envrc
direnv allow
make install
make hooks-install   # wires .githooks/pre-push for local verification
make dev
```

`make help` lists all targets. `make verify` runs all the pre-push gates manually.

## Verification

No remote CI. Verification is local. `make verify` runs lint + type-check + unit tests + build; the `.githooks/pre-push` hook runs the same gates plus integration tests if Postgres is up. See [`CLAUDE.md`](CLAUDE.md) for details.

## License

Not yet licensed for external use. See `docs/architecture.md` Distribution section.
