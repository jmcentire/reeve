# Data Rights Runbook

1. Verify operator authority and customer identity.
2. Export customer spine: customers, messages, conversations, bookings,
   invoices, payments, events, recordings, external ids.
3. Preview redaction versus retained structural audit metadata.
4. Run customer deletion/export path.
5. Verify retained audit rows are redacted, not silently deleted.
6. Return deletion certificate to operator.
7. Record request id, operator id, timestamps, and affected record ids.

Stripe payment method data is not stored by Reeve and remains under Stripe's
retention policy.
