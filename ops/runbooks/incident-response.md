# Incident Response Runbook

1. Acknowledge page within SLA.
2. Create `ops/incidents/YYYY-MM-DD-short-name.md`.
3. Capture current commit, Fly release, affected tenant ids, vendor status.
4. Decide: rollback, vendor fallback, readonly/SCRAM, or manual operator mode.
5. Communicate using the template in `docs/operations-runbook-skeleton.md`.
6. Mitigate, then prove recovery with health, smoke, and one affected workflow.
7. Write root cause, corrective action, and follow-up Kindex task.

For any suspected data-integrity issue: stop writes first, then investigate.
