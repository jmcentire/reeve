# Deploy And Rollback Runbook

## Deploy

1. Confirm clean tree and current commit:
   `git status --short`
   `git rev-parse --short HEAD`
2. Run local gate:
   `make pre-deploy`
3. Staging first:
   `make deploy-staging`
   - This now includes `make check-staging-schema`, which compares the target
     DB's exact `schema_migrations` manifest to the local migration manifest.
     It fails before Fly promotion on any missing, extra, or divergent
     migration. It does not apply migrations.
4. Verify:
   `curl -fsS https://staging.reeve.tools/health/live`
   `curl -fsS https://staging.reeve.tools/health/ready`
   `STACK_ENV=staging make stack-status`
5. Record commit, deploy timestamp, Fly release id, smoke responses.
6. Production only after staging evidence:
   `make check-prod-env`
   `make deploy-prod CONFIRM=yes`

## Rollback

1. Identify last known-good commit and Fly release.
2. If customer impact exists, set SCRAM readonly or system-mode manual-only
   before changing anything.
3. Deploy the last known-good commit:
   `git checkout <good-commit>`
   `make deploy-prod CONFIRM=yes`
4. Verify health, smoke, and one manual workflow.
5. Open an incident note under `ops/incidents/`.
6. Return to main only after the incident is contained.

Do not roll back a migration destructively without a restore plan. Application
rollback is preferred; schema rollback is a separate decision.
