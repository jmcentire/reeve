# Wave 1 agent prompts — aegis, covenant, vigil

Self-contained briefs for three agents who can work in parallel. Each
brief assumes the agent reads the linked ADR first.

---

## Agent AEGIS — extract aegis to ~/Code/aegis/

**Read first:** `~/Code/aegis/ADR-001-extraction.md` and
`~/Code/aegis/SPEC.md`. The ADR is the architecture lock; do not
deviate without coming back to discuss.

**Working tree state:**
- ADR files exist at `~/Code/aegis/`. Repo NOT yet git-init'd.
- Source private implementation lives at
  `~/Code/reeve/src/observability/aegis/` (TypeScript, working,
  13 contract tests passing).

**Deliverables, in order:**

1. `cd ~/Code/aegis && git init` and create the repo skeleton per
   ADR-001 layout. Add `package.json` (workspace root), `pact.yaml`
   (component contract spec), `pyproject.toml` for the Python
   sibling.
2. Port `reeve/src/observability/aegis/` files to `~/Code/aegis/ts/src/`
   unchanged in behavior. Ensure imports resolve. Tests at
   `~/Code/aegis/ts/tests/` ported from Reeve.
3. Author `vectors/budget-cases.json` capturing the named cases AND
   the sim-flagged edge cases (sub-millisecond concurrent arrivals,
   window-expiry boundaries, max timestamps, monotonic vs wall-clock,
   simultaneous primary+fallback exhaustion).
4. Author `~/Code/aegis/py/src/aegis/` Python sibling. Match the public
   contract. Use `contextvars` for tag propagation (parallel of
   AsyncLocalStorage).
5. Author `~/Code/aegis/py/tests/test_golden_vectors.py` consuming
   `vectors/budget-cases.json` — the SAME vectors run against both
   impls.
6. Author the differential fuzzer at
   `~/Code/aegis/ts/tests/differential.test.ts` AND the Python
   sibling. Property-based; random valid inputs; assert byte-identical
   outputs across impls. Use `fast-check` (TS) and `hypothesis`
   (Python).
7. Lint plugin scaffolds at `~/Code/aegis/lint/` — biome + ruff. V1
   warn-level (don't fail Reeve CI yet).
8. `~/Code/aegis/README.md` documents how Reeve / Baton / Apprentice
   import the package.

**Not in scope:**
- Reeve migration (Track Wave 3, separate agent).
- npm/PyPI publish (defer until 3+ consumers).
- Memory budget enforcement (ADR-002 follow-up).

**Quality gates:**
- TS test suite runs `vitest` and passes the ported Reeve tests +
  golden vectors + differential fuzzer (1000 random cases minimum).
- Python test suite runs `pytest` and passes the Python port + golden
  vectors + differential fuzzer.
- `pact validate` clean against `pact.yaml`.

**Sign off when:** both impls pass identical vectors AND a 5-minute
fuzzer run produces zero divergences.

---

## Agent COVENANT — extract covenant to ~/Code/covenant/

**Read first:** `~/Code/covenant/ADR-001-extraction.md` and
`~/Code/covenant/SPEC.md`. The ADR is the lock; sim REVERSED the
first draft (was JSON-Schema-canonical with bespoke codegen; is now
Zod-canonical with zod-to-json-schema export). Don't bring back the
codegen.

**Working tree state:**
- ADR files exist at `~/Code/covenant/`. Repo NOT yet git-init'd.
- Source private implementation: `~/Code/reeve/src/covenant/`
  (TypeScript, Zod-native, 9 contract tests passing).

**Deliverables, in order:**

1. `cd ~/Code/covenant && git init`. Create skeleton per ADR-001
   layout. `package.json` for the workspace, `pyproject.toml` for the
   Python sibling.
2. Port `reeve/src/covenant/` to `~/Code/covenant/ts/src/` unchanged.
   Tests in `~/Code/covenant/ts/tests/`. Behavior preserved.
3. Add the `covenant-export` CLI at `~/Code/covenant/ts/bin/`:
   - Reads all `*.contract.ts` files
   - Uses `zod-to-json-schema` to emit JSON Schema
   - Writes to `~/Code/covenant/contracts/<id>.json` (committed)
   - `--check` mode: fails if committed JSON Schema differs from
     re-export
4. Convert Reeve's existing covenant contracts (`reeve.baton.event.shape`)
   to live AT `~/Code/covenant/ts/src/contracts/` and re-export the
   JSON Schema. Commit both Zod source and JSON Schema export.
5. Author `~/Code/covenant/py/src/covenant/` Python sibling.
   - Read JSON Schema files from `~/Code/covenant/contracts/`
   - Use `pydantic.GenerateJsonSchema` to consume them as Pydantic
     models
   - Implement runtime `validate()` matching the TS API shape
6. Author `vectors/policy-cases.json` covering: strict-reject /
   log-and-emit / log-only / budget exhaustion, all four envs.
   Both impls pass identically.
7. CI hook: GitHub Action (or equivalent) runs `covenant-export
   --check`; fails PR if Zod source changed but committed JSON Schema
   wasn't re-exported.
8. `~/Code/covenant/README.md` documents the Zod-canonical workflow
   and how Python consumers wire up.

**Open architectural decision (defer to ADR-002):**
- contract_violations table ownership. V1: Reeve's table stays the
  substrate; covenant doesn't yet have its own DB. Note this in the
  README. Future ADR plans the migration to covenant_main.

**Not in scope:**
- Reeve migration (Wave 3).
- HTTP API for cross-component violation writes (V2).
- Per-env policy admin override (V2).

**Quality gates:**
- TS test suite passes (Reeve's ported tests + golden vectors).
- Python test suite passes (Pydantic models from JSON Schema +
  golden vectors).
- `covenant-export --check` clean on a fresh build.

**Sign off when:** Reeve's existing covenant contracts re-export
identically, Pydantic models for Baton's egress contract validate
correctly against synthetic events.

---

## Agent VIGIL — build vigil at ~/Code/vigil/

**Read first:** `~/Code/vigil/ADR-001-extraction.md` and
`~/Code/vigil/SPEC.md`. The ADR is the lock; sim REPLACED z-score
with quantile-based detection. Do not bring back z-score.

**Working tree state:**
- ADR files at `~/Code/vigil/`. Repo NOT git-init'd.
- No existing private implementation (vigil is net-new).
- Reeve's slice 6.5 trace_samples table is one input source.

**Deliverables, in order:**

1. `cd ~/Code/vigil && git init`. Skeleton per ADR-001:
   `pyproject.toml`, `src/vigil/`, `tests/`, `docs/`.
2. Schema migration at `~/Code/vigil/migrations/001_anomalies.sql`:
   the `anomalies` table from ADR-001. Decide hosting (Neon project
   vs shared cluster) — coordinate with operator before applying.
3. Implement `src/vigil/baseline.py`:
   - Maintain rolling 7-day 95th percentile per (component, op,
     tenant) bucket.
   - Persist baselines (separate `baselines` table, or in-memory
     with periodic snapshots — V1 simplest is in-memory + recompute
     on startup from event sources).
4. Implement `src/vigil/detect.py`:
   - Take recent 5-minute metrics, compare to baseline_p95.
   - Emit Anomaly when observed > 3 * baseline_p95.
   - Threshold (3x) configurable via env var.
5. Implement `src/vigil/ingest.py`:
   - V1: pull mode from Reeve's `trace_samples` table every N
     minutes.
   - V2: Baton event-channel subscription.
6. Implement `src/vigil/api.py` (FastAPI):
   - GET /v1/anomalies (with filters: component, op, tenant, since)
   - GET /v1/anomalies/{id}
   - POST /v1/anomalies/{id}/dismiss { reason }
7. CLI at `src/vigil/cli.py`:
   - `vigil run` — start the ingest+detect loop
   - `vigil query` — ad-hoc anomaly query
   - `vigil migrate` — apply DB migrations
8. Tests at `tests/`:
   - `test_baseline.py` — quantile math; multi-day data shape
   - `test_detect.py` — multiplicative threshold; per-tenant scaling
   - `test_ingest.py` — pull cycle; idempotency on re-run
   - `test_api.py` — query filters; dismiss endpoint
9. `docs/detection-math.md` — formal description of the quantile
   model. Why quantile-not-z-score (sim's argument).
10. `~/Code/vigil/README.md` — deploy story; how to wire from Reeve
    (operator UI tab).

**Quality gates:**
- pytest passes.
- API docs (FastAPI auto-generated) render.
- Detection math doc explicit about distribution assumptions.

**Sign off when:** vigil ingests Reeve's trace_samples for 24+ hours
in staging without producing > 5 anomalies per hour (above that =
miscalibrated; tune the multiplier).

**Followups (ADR-002+):**
- Per-component-class detection math (latency vs rate vs error-rate)
- CUSUM / EWMA / ML clustering
- Operator UI in Reeve's dashboard

---

## Coordination notes

- **Each agent commits to its own repo only.** No cross-repo edits
  during Wave 1.
- **Reeve migration is Wave 3.** Don't touch Reeve's code during
  Wave 1.
- **Codex (operations track) is updating exemplar-stack README in
  parallel.** It links to these ADRs.
- **Sim is available for hostile review.** Spawn a sim review on
  any architectural deviation BEFORE coding.
- **Open issues for each repo are appended to the README's "open
  questions" section** as Wave 1 implementations surface them.
