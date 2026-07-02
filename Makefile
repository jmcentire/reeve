# Reeve dev interface. See docs/sprint-deliverables.md for what each target does.

# Default DATABASE_URLs for native-Postgres dev. Override by exporting in .envrc
# or passing on the command line: `make migrate DATABASE_URL=postgres://...`.
DATABASE_URL ?= postgres://reeve:reeve_dev_password@localhost:5432/reeve?sslmode=disable
TEST_DATABASE_URL ?= postgres://reeve:reeve_dev_password@localhost:5432/reeve_test?sslmode=disable
export DATABASE_URL

.PHONY: help install dev test test-integration test-e2e lint lint-fix type-check \
        depcruise seed-lint design-check design-css design-css-check style-check verify build hooks-install \
        preflight containment-probe pre-deploy audit-prod check-release-evidence \
        check-enterprise-evidence check-additive-only \
        ledger-publish ledger-publish-dry-run \
        migrate migrate-create migrate-status migrate-rollback psql \
        check-staging-schema check-prod-schema confirm-prod deploy-staging deploy-prod \
        clean docker-up docker-down

help:
	@echo "Reeve Makefile targets:"
	@echo "  install            Install npm dependencies"
	@echo "  hooks-install      Wire .githooks/ into git (run once after clone)"
	@echo "  dev                Bring up Postgres + reeve dev server"
	@echo "  docker-up          Bring up Postgres only"
	@echo "  docker-down        Stop and remove dev containers"
	@echo "  verify             Run all pre-push gates (lint + type-check + test + build)"
	@echo "  test               Run unit tests"
	@echo "  test-integration   Run integration tests (requires Postgres)"
	@echo "  test-e2e           Run end-to-end tests"
	@echo "  lint               Run Biome linter"
	@echo "  depcruise          Static module-boundary + import-cycle gate (GAP-F-010)"
	@echo "  seed-lint          Forbid runtime-timestamp==literal + hardcoded seed dates"
	@echo "  design-check       Design-system contrast gate (contracts: soundness + conformance)"
	@echo "  design-css         Regenerate src/web/public/assets/design.css from tokens + components"
	@echo "  style-check        Zen-Garden where-rules lint (no utilities/hex/inline-style/token-defs outside design/)"
	@echo "  lint-fix           Auto-fix lint issues"
	@echo "  type-check         Run TypeScript type checker"
	@echo "  audit-prod         Audit production dependencies"
	@echo "  build              Compile TypeScript to dist/"
	@echo "  ledger-publish     Publish ledger-schemas/ to Ledger + Baton"
	@echo "  ledger-publish-dry-run  Verify Ledger + Baton generated files are current"
	@echo "  migrate            Apply pending DB migrations"
	@echo "  migrate-create     Create a new migration (NAME=...)"
	@echo "  migrate-status     Show migration status"
	@echo "  migrate-rollback   Roll back most recent migration"
	@echo "  psql               Open psql against the dev DB"
	@echo "  check-staging-schema  Compare staging DB migrations to local manifest"
	@echo "  check-prod-schema  Compare prod DB migrations to local manifest"
	@echo "  check-release-evidence  Verify current-commit production evidence receipts"
	@echo "  check-enterprise-evidence  Verify evidence before an enterprise-maturity claim"
	@echo "  check-additive-only  Prove a factory module PR diff touches zero core files (NS=<namespace>)"
	@echo "  deploy-staging     Deploy to fly.io staging app"
	@echo "  deploy-prod        Deploy to fly.io prod app (requires CONFIRM=yes)"
	@echo "  clean              Remove build artifacts and caches"

install:
	npm install

hooks-install:
	git config core.hooksPath .githooks
	@echo "Git hooks wired to .githooks/ — pre-push will run 'make verify'."

verify: lint depcruise seed-lint design-check style-check design-css-check type-check test build audit-prod
	@echo "All pre-push gates passed."

# Zen-Garden where-rules lint (plan 05, Phase 0). The STATIC half of the
# restricted write-path: fails on a utility class off the pre-migration
# allow-list, or a raw hex / inline <style> / design-token definition outside
# src/web/design/**. Pure runChecks + thin main (mirrors check-prod-env.ts).
style-check:
	@npx tsx ops/scripts/check-style-policy.ts

# Regenerate the built stylesheet from tokens.ts (:root vars) + the component
# library CSS. The output src/web/public/assets/design.css is committed.
design-css:
	@npx tsx ops/scripts/build-design-css.ts

# Fail-closed staleness guard: verify the committed design.css matches what the
# emitter produces now (catches tokens/components changed without re-running
# `make design-css`). Part of `make verify`.
design-css-check:
	@npx tsx ops/scripts/build-design-css.ts --check

# Design-system-as-policy gate (plan 05, Phases 4-5). Runs the contrast rule
# engine over the ID-anchored component contracts: SOUNDNESS (every declared
# bg/fg token pair meets WCAG AA) + CONFORMANCE (the color classes each
# governed component actually emits inside its contracted id-subtree are a
# subset of that contract's declared tokens). Pure data + math + renderToString;
# no DB. Fails the verify gate on a contrast violation or a contract drift.
design-check:
	@npx tsx ops/scripts/check-design-contrast.ts

# Timestamp lint (plan 04, Phase 0). Forbids runtime-timestamp == static-literal
# assertions in tests/** and hardcoded `new Date('literal')` seed data in
# src/seed/**. Pure runChecks + thin main(), modeled on check-prod-env.ts;
# whitelist at ops/seed/timestamp-lint-whitelist.json.
seed-lint:
	npm run lint:timestamps

# Slice 0 of the production-stability roadmap: pre-deploy gate. Verifies the
# deploy environment itself BEFORE substantive tests run. Failure here is
# environment broken (exit 2) or a soft dependency degraded (exit 3); both are
# different signals from a code-test failure.
preflight:
	@DATABASE_URL="$(TEST_DATABASE_URL)" AUTH_DATABASE_URL="$(TEST_DATABASE_URL)" \
		npx tsx scripts/preflight.ts

# Slice 1 of the roadmap: containment proof harness as a standalone probe.
# Same checks the vitest suite runs, but invokable from ops without spinning
# up vitest. Re-run on Node version changes or when slice 2 contracts shift.
containment-probe:
	@DATABASE_URL="$(TEST_DATABASE_URL)" npx tsx scripts/containment-probe.ts

# Composite gate run before any deploy. Fails fast if the environment is bad.
audit-prod:
	npm run audit:prod

check-release-evidence:
	@npx tsx ops/scripts/check-release-evidence.ts --scope production

check-enterprise-evidence:
	@npx tsx ops/scripts/check-release-evidence.ts --scope enterprise_claim

# Additive-only path guard (plan 06 Phase 0 software factory). Per-MODULE-PR
# gate — proves a factory-produced module's diff touches ZERO core files (only
# plugins/<ns-dir>/** + its namespaced db/migrations). NOT part of `make verify`
# (that is a whole-repo gate; this needs a PR diff + a declared namespace). The
# factory generator pipeline (Phase 2) invokes it; run manually with:
#   make check-additive-only NS=acme.scheduling BASE=origin/main
check-additive-only:
	@if [ -z "$(NS)" ]; then echo "Usage: make check-additive-only NS=<namespace> [BASE=<ref>] [HEAD=<ref>]"; exit 1; fi
	@npx tsx ops/scripts/check-additive-only.ts --namespace "$(NS)" \
		$(if $(BASE),--base "$(BASE)") --head "$(if $(HEAD),$(HEAD),HEAD)"

pre-deploy: preflight ledger-publish-dry-run verify audit-prod
	@echo "Pre-deploy code gate clean. Production also requires check-release-evidence."

# Operational ping of the Exemplar stack from Reeve's POV. Hits each
# component's health endpoint, reports status. STACK_ENV=local|staging|prod.
stack-status:
	@./scripts/stack-status.sh

ledger-publish:
	@ops/scripts/ledger-publish.sh

ledger-publish-dry-run:
	@ops/scripts/ledger-publish.sh --dry-run

dev:
	npm run dev

docker-up:
	docker compose up -d postgres
	@./ops/scripts/wait-for-postgres.sh

docker-down:
	docker compose down

test:
	npm run test

test-integration: migrate-test
	@DATABASE_URL="$(TEST_DATABASE_URL)" npm run test:integration

test-e2e: migrate-test
	@DATABASE_URL="$(TEST_DATABASE_URL)" npm run test:e2e

lint:
	npm run lint

# GAP-F-010: static module-boundary + import-cycle gate. Encodes the
# CLAUDE.md "Module Dependency Rules" in .dependency-cruiser.cjs. A
# violation FAILS the verify gate (the CLAUDE.md "Enforced by Biome" claim
# was false; this makes it real).
depcruise:
	npm run depcruise

lint-fix:
	npm run lint:fix

type-check:
	npm run type-check

build:
	npm run build
	@# Copy non-TS assets the runtime imports via import.meta.url
	@mkdir -p dist/agents/prompts && cp -r src/agents/prompts/. dist/agents/prompts/
	@# Copy the built Zen-Garden stylesheet (served same-origin from /assets/*
	@# in a dist deploy). Mirrors the Dockerfile copy for the prod image.
	@mkdir -p dist/web/public/assets && cp src/web/public/assets/design.css dist/web/public/assets/design.css

migrate:
	@DBMATE_NO_DUMP_SCHEMA=true ./ops/scripts/migrate.sh up

migrate-test:
	@DBMATE_NO_DUMP_SCHEMA=true DATABASE_URL="$(TEST_DATABASE_URL)" ./ops/scripts/migrate.sh up

# Dump the current schema to db/schema.sql. Uses a superuser connection so
# the dump can read RLS-protected tables (the application role can't because
# we enforce FORCE ROW LEVEL SECURITY).
schema-dump:
	@DATABASE_URL="postgres://jmcentire@localhost:5432/reeve?sslmode=disable" dbmate dump
	@echo "Wrote db/schema.sql"

migrate-create:
	@if [ -z "$(NAME)" ]; then echo "Usage: make migrate-create NAME=descriptive_name"; exit 1; fi
	./ops/scripts/migrate.sh new $(NAME)

migrate-status:
	./ops/scripts/migrate.sh status

migrate-rollback:
	./ops/scripts/migrate.sh rollback

psql: docker-up
	docker compose exec postgres psql -U reeve -d reeve

check-prod-env:
	@npx tsx ops/scripts/check-prod-env.ts

check-staging-schema:
	@npx tsx ops/scripts/check-fly-schema-parity.ts --app reeve-staging

check-prod-schema:
	@npx tsx ops/scripts/check-fly-schema-parity.ts --app reeve

deploy-staging: pre-deploy check-staging-schema
	flyctl deploy --config fly.staging.toml --remote-only

confirm-prod:
	@if [ "$(CONFIRM)" != "yes" ]; then \
		echo "refusing prod deploy without CONFIRM=yes"; \
		echo "usage: make deploy-prod CONFIRM=yes"; \
		exit 1; \
	fi

# Production deploy. Refuses to run unless `make check-prod-env` has
# already verified the live secrets (which #37 delivers). Confirm
# explicitly with CONFIRM=yes to guard against fat-finger deploys.
deploy-prod: confirm-prod pre-deploy check-prod-schema check-release-evidence
	flyctl deploy --config fly.production.toml --remote-only

clean:
	rm -rf dist node_modules .vitest-cache
