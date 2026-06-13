// GAP-F-011: scheduled audit-chain verification. verifyEventChain proves
// the per-tenant hash chain over the events table is intact and
// tamper-free, but until now it ran only from the operator UI and tests —
// so silent tampering (a DROP TRIGGER + INSERT, a backup-restore that
// rewrote history) would go undetected between manual checks.
//
// This runner walks every active tenant, verifies its chain, and on a
// tamper finding (tamperedReason != null) raises an alarm: an immutable
// audit event (event_type 'audit_chain_tamper_detected') appended to the
// SAME tenant's chain — which itself extends the chain forward, so the
// alarm is durable and itself tamper-evident — plus a structured error
// log (Sentry groups on 'audit-chain.tamper_detected'). The matching
// SCRAM kill condition (reeve.audit-chain-integrity-break, global-readonly,
// two-person) is registered separately; a human fires it after triage.
//
// Best-effort and isolated per tenant: one tenant's verification throwing
// must not stop the sweep. The cron logs the aggregate; the per-tenant
// tamper events are the load-bearing record.

import type { TenantId } from '../domain/types.js';
import { logger } from '../observability/logger.js';
import { verifyEventChain } from '../persistence/event-chain.js';
import { appendEvent } from '../persistence/events.js';
import { listAllActiveTenants } from '../persistence/tenants.js';

export type ChainVerifyTenantReport = {
  readonly tenantId: TenantId;
  readonly tampered: boolean;
  readonly tamperedReason: string | null;
  readonly tamperedAtEventId: string | null;
  readonly chainedEvents: number;
  readonly error?: string;
};

export type ChainVerifyRunResult = {
  readonly tenantsChecked: number;
  readonly tamperedCount: number;
  readonly errored: number;
  readonly reports: readonly ChainVerifyTenantReport[];
};

// Emit the immutable tamper alarm event into the tenant's own chain.
// Best-effort: an append failure is logged but does not stop the sweep
// (the structured error log below is the backstop signal).
async function emitTamperAlarm(
  tenantId: TenantId,
  reason: string,
  atEventId: string | null,
): Promise<void> {
  try {
    await appendEvent(tenantId, {
      eventType: 'audit_chain_tamper_detected',
      actor: 'system:chain_verifier',
      payload: {
        tampered_reason: reason,
        tampered_at_event_id: atEventId,
        detected_at: new Date().toISOString(),
      },
    });
  } catch (err) {
    logger.error(
      { tenantId, error: err instanceof Error ? err.message : String(err) },
      'audit-chain.tamper_alarm_emit_failed',
    );
  }
}

// Verify one tenant's chain and raise the alarm on tamper. Pure of the
// loop so a test can drive a single tenant.
export async function verifyTenantChain(tenantId: TenantId): Promise<ChainVerifyTenantReport> {
  try {
    const result = await verifyEventChain(tenantId);
    const tampered = result.tamperedReason !== null;
    if (tampered) {
      // Structured error log first (always fires, even if the alarm
      // append later fails) so the signal is never lost.
      logger.error(
        {
          tenantId,
          tamperedReason: result.tamperedReason,
          tamperedAtEventId: result.tamperedAtEventId,
          chainedEvents: result.chainedEvents,
        },
        'audit-chain.tamper_detected',
      );
      await emitTamperAlarm(tenantId, result.tamperedReason ?? 'unknown', result.tamperedAtEventId);
    }
    return {
      tenantId,
      tampered,
      tamperedReason: result.tamperedReason,
      tamperedAtEventId: result.tamperedAtEventId,
      chainedEvents: result.chainedEvents,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ tenantId, error: message }, 'audit-chain.verify_failed');
    return {
      tenantId,
      tampered: false,
      tamperedReason: null,
      tamperedAtEventId: null,
      chainedEvents: 0,
      error: message,
    };
  }
}

export async function verifyAllTenantChains(): Promise<ChainVerifyRunResult> {
  const tenants = await listAllActiveTenants();
  const reports: ChainVerifyTenantReport[] = [];
  let tamperedCount = 0;
  let errored = 0;
  for (const tenant of tenants) {
    const report = await verifyTenantChain(tenant.id);
    reports.push(report);
    if (report.tampered) tamperedCount += 1;
    if (report.error) errored += 1;
  }
  return {
    tenantsChecked: tenants.length,
    tamperedCount,
    errored,
    reports,
  };
}
