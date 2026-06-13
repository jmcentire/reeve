# Tenant Provisioning Runbook

1. Create tenant through platform-admin console or
   `ops/scripts/tenant-lifecycle.ts`.
2. Confirm tenant begins `pending`, `unprovisioned`, and cannot ship.
3. Configure onboarding envelope and tenant policies.
4. Provision Telnyx number through `provisionTenantNumberForLifecycle`.
5. Confirm evidence-bearing transition to `provisioning_state='ready'`.
6. Connect Gmail, Calendar, Stripe Connect, and optional QBO.
7. Run manual validation checklist for the tenant.
8. Activate only after platform-admin review and billing/security/provisioning
   gates are green.
9. Record all vendor ids and credential locations in the tenant runbook.

Self-serve actors may never directly mark a tenant ready or active.
