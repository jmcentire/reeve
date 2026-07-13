// Dead-man's-switch heartbeat for the alarm control plane (doctrine: the
// control plane proves itself alive — its silence pages). After each
// fully-successful alarm evaluation cycle the runner GETs a configured
// heartbeat URL (Better Stack heartbeat pattern:
// https://uptime.betterstack.com/api/v1/heartbeat/<token>); the external
// monitor pages when the pings STOP arriving. A dead pg-boss scheduler, a
// dead poller process, or a runner stuck throwing therefore surfaces as a
// missed heartbeat at the monitor instead of as silent non-evaluation.
//
// Emission failure is the watcher's problem, never the cycle's: emit logs
// a typed warn and swallows — it must never throw into the runner.

import { logger } from '../observability/logger.js';
import type { AlarmRunReport } from './types.js';

export const ALARM_HEARTBEAT_TIMEOUT_MS = 5_000;

export class AlarmHeartbeatEmitError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'AlarmHeartbeatEmitError';
  }
}

export type AlarmHeartbeatConfig = {
  // Full heartbeat URL including its secret token. Never logged — log
  // lines carry only the host.
  readonly url: string;
  // Hard bound on the ping; a hung heartbeat endpoint must not stall the
  // alarm cycle. Defaults to ALARM_HEARTBEAT_TIMEOUT_MS.
  readonly timeoutMs?: number;
  // Test seam: inject a fake fetch so tests never touch the network.
  readonly fetchImpl?: typeof fetch;
};

let heartbeat: AlarmHeartbeatConfig | null = null;

export function setAlarmHeartbeat(config: AlarmHeartbeatConfig | null): void {
  heartbeat = config;
}

export function isAlarmHeartbeatConfigured(): boolean {
  return heartbeat !== null;
}

export function __test_resetAlarmHeartbeat(): void {
  heartbeat = null;
}

// Outcomes that make a pass NOT heartbeat-worthy. query_error/query_timeout
// mean a declaration was not genuinely evaluated; dispatch_failed means a
// claimed alarm could not deliver its action — exactly the situation where
// the independent heartbeat channel must be the one that escalates (the
// broken path IS the paging path). Everything else — fired, delivery_retried,
// suppressed, cooldown, cleared, noop — is a healthy evaluation.
const HEARTBEAT_BLOCKING_OUTCOMES: ReadonlySet<AlarmRunReport['outcome']> = new Set([
  'query_error',
  'query_timeout',
  'dispatch_failed',
]);

export function heartbeatBlockers(reports: readonly AlarmRunReport[]): readonly AlarmRunReport[] {
  return reports.filter((report) => HEARTBEAT_BLOCKING_OUTCOMES.has(report.outcome));
}

export type AlarmHeartbeatEmitResult =
  | { readonly status: 'emitted' }
  | { readonly status: 'disabled' }
  | { readonly status: 'failed'; readonly error: AlarmHeartbeatEmitError };

function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'invalid-url';
  }
}

// Never throws. A failed ping is logged (Recovered disposition — the cycle
// stays healthy) and the missing ping itself is the external monitor's
// signal: a paging monitor that stops receiving pings IS the escalation.
export async function emitAlarmHeartbeat(): Promise<AlarmHeartbeatEmitResult> {
  const config = heartbeat;
  if (!config) return { status: 'disabled' };
  const timeoutMs = config.timeoutMs ?? ALARM_HEARTBEAT_TIMEOUT_MS;
  const fetchImpl = config.fetchImpl ?? fetch;
  const host = safeHost(config.url);
  try {
    const response = await fetchImpl(config.url, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      throw new AlarmHeartbeatEmitError(`heartbeat endpoint answered HTTP ${response.status}`);
    }
    logger.debug({ host }, 'alarms.heartbeat_emitted');
    return { status: 'emitted' };
  } catch (err) {
    const error =
      err instanceof AlarmHeartbeatEmitError
        ? err
        : new AlarmHeartbeatEmitError(
            `heartbeat emission failed: ${err instanceof Error ? err.message : String(err)}`,
            { cause: err },
          );
    logger.warn({ host, timeoutMs, error: error.message }, 'alarms.heartbeat_emit_failed');
    return { status: 'failed', error };
  }
}
