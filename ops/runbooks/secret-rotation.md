# Secret Rotation Runbook

1. Identify secret, dependent vendor, affected tenants, and rollback key.
2. Rotate in vendor console.
3. Update Fly secrets.
4. Deploy staging and verify affected workflow.
5. Deploy production.
6. Verify health, smoke, and one live integration path.
7. Revoke old secret only after new path is proven.
8. Record rotation event and evidence.

For `SIGNET_STUB_ENCRYPTION_KEY`, do not rotate until a re-encryption procedure
exists. The current stub is a design-partner-only risk boundary.
