# Voicemail smoke test

End-to-end check from a real customer dialing the tenant's reeve
number to a drafted SMS reply landing in the operator's review queue.
Exercises every piece Sprint 3 ships: provisioning, the Telnyx voice
adapter, R2 storage, transcription, the receptionist, and the outbound
shipper. Run before flipping a tenant from staging to production.

## Prereqs

- A Telnyx account with an API key. Set `TELNYX_REEVE_API_KEY` and
  `TELNYX_REEVE_PUBLIC_SIGNING_KEY_PEM` in the shell.
- A Cloudflare R2 bucket + access keys. Set `R2_ACCESS_KEY_ID`,
  `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`, `R2_ENDPOINT` (full URL,
  e.g., `https://<account>.r2.cloudflarestorage.com`).
- `REEVE_BASE_URL` set to a public URL the Telnyx webhooks can reach
  (use ngrok or a staging deploy).
- A test tenant in the production DB. Use `make psql` to verify and
  capture the tenant id.
- A second phone you can dial from (your own cell, a cheap throwaway,
  or another Telnyx number).

## Steps

1. **Provision a number for the test tenant.**
   ```bash
   tsx ops/scripts/provision-tenant.ts <tenant-id>
   ```
   Capture the printed phone number. The script is idempotent — if
   the tenant already has a number, it prints the existing one and
   exits.

2. **Confirm the signet vault has the number.**
   ```bash
   make psql
   ```
   ```sql
   SELECT credential_key, expires_at, created_at
     FROM signet_vault_stub
    WHERE tenant_id = '<tenant-id>'
      AND vendor = 'telnyx';
   ```
   You should see `sender_number` with a recent `created_at`.

3. **Confirm Telnyx-side resources exist.**
   In the Telnyx dashboard:
   - Messaging Profiles → look for `reeve-<first 8 of tenant id>`.
     Webhook URL should be `<REEVE_BASE_URL>/webhooks/telnyx/<tenant-id>/sms`.
   - Call Control Applications → same name. Webhook URL should be
     `<REEVE_BASE_URL>/webhooks/telnyx/<tenant-id>/voice`.
   - Phone Numbers → the new number is assigned to both.

4. **Place a test call from your second phone to the reeve number.**
   The greeting reads:
   > Hi, you've reached \<tenant name\>. Please leave a message after
   > the tone and we'll get back to you.
   Speak a 5–10 second message describing a fake service request.
   Hang up.

5. **Wait for the recording + transcription webhooks** (~10–30s in our
   experience). Then verify in the DB:
   ```sql
   SELECT external_call_id, recording_object_key, transcribed_at,
          message_id, recording_duration_seconds
     FROM voice_calls
    WHERE tenant_id = '<tenant-id>'
    ORDER BY initiated_at DESC LIMIT 1;
   ```
   - `recording_object_key` should be set
   - `transcribed_at` should be set
   - `message_id` should reference a row in `messages` with
     `channel='voice'` and `body` containing your test message.

6. **Verify the recording is in R2.**
   In the Cloudflare R2 dashboard, browse `recordings/<tenant-id>/`.
   The new object should be visible.

7. **Trigger the draft cycle** (the cron runs in production; force it
   manually here).
   ```bash
   tsx -e "
     import('./src/jobs/draft-inbound.js').then(async ({ draftPendingMessages }) => {
       const { AnthropicTransport } = await import('./src/agents/runtime.js');
       const transport = new AnthropicTransport({ apiKey: process.env.ANTHROPIC_API_KEY });
       const result = await draftPendingMessages({ transport });
       console.log(result);
     });
   "
   ```
   The result should report `drafted: 1`.

8. **Verify the action lands in the review queue.**
   Sign into the operator UI, navigate to `/operator/review-queue`,
   and confirm a `send_sms_reply` action is visible with a draft
   that addresses your test message.

9. **Approve the action.**
   Click approve. The outbound shipper sends the SMS.

10. **Receive the SMS** on your second phone. Body should match what
    the operator approved.

## Pass criteria

All ten steps complete; no errors in `Sentry` / `BetterStack`; the
recording, transcript, and SMS reply each exist exactly once
(idempotent on Telnyx retries).

## Common failures

- Step 4 hears silence: Call Control Application webhook URL is
  unreachable from Telnyx (check ngrok or staging is up).
- Step 5 has `recording_object_key=NULL`: R2 credentials are wrong —
  the orchestrator throws and Telnyx retries. Check
  `tail -f` on the app logs for `inbound voice: failed to fetch
  recording`.
- Step 5 has `message_id=NULL`: transcription webhook didn't fire.
  Confirm `transcription: true` is on the `record_start` action
  inside `src/adapters/telephony/telnyx.ts` (it is, but a Telnyx
  feature flag may need to be enabled on the account).
- Step 7 reports `drafted: 0`: the message inserted with
  `action_id != NULL` (already drafted) — likely a stale prior run.
  Or the receptionist threw; check logs.
- Step 10 doesn't arrive: the outbound shipper threw. Check
  `actions.disposition` on the action — if `'failed'`, the rationale
  has `failure_reason`.

## Cleanup

After a successful run, delete the test data so it doesn't pollute
the production DB:
```sql
DELETE FROM tenants WHERE id = '<tenant-id>';
```
This cascades through customers, messages, conversations, voice_calls,
etc. Then delete the R2 objects manually
(`aws s3 rm --recursive s3://<bucket>/recordings/<tenant-id>/`
with R2's S3-compatible endpoint).

The tenant's Telnyx Messaging Profile and Call Control Application
remain after the DB cleanup; release the phone number in Telnyx's
dashboard and delete the resources if you don't intend to re-use the
test tenant.
