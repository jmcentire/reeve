# Backup Restore Runbook

1. Record current production commit and Neon branch.
2. Create a Neon restore into a sibling branch/database.
3. Point a temporary `DATABASE_URL` at the restored branch.
4. Run:
   `make migrate-status`
   `make test-integration`
   `curl -fsS <restored-app>/health/ready` if a temporary Fly app is used.
5. Verify a sample tenant, customer, event-chain head, and recording reference.
6. Record RPO as newest recovered event timestamp.
7. Record RTO from restore start to successful smoke.
8. Delete the sibling branch after evidence is captured.

Block production launch if restore cannot recover schema plus a representative
tenant sample.
