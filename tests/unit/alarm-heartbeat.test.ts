// Dead-man's-switch heartbeat semantics (src/alarms/heartbeat.ts + the
// runtime env wiring). Cycle-level behavior (ping after a clean pass,
// withheld on a broken pass) is covered end-to-end against real Postgres in
// tests/integration/observability/alarms.test.ts; these unit tests pin the
// emitter + configuration contract itself:
//   1. emit GETs the configured URL exactly once per call.
//   2. emission failure (network error / non-2xx / hung endpoint) is logged
//      at warn with the typed error and swallowed — never thrown, and the
//      secret token never appears in the log payload.
//   3. unconfigured (dev/test) → disabled: no fetch, no throw.
//   4. heartbeatBlockers: query_error / query_timeout / dispatch_failed
//      block the ping; every healthy outcome does not.
//   5. configureAlarmHeartbeatFromEnv fails closed in staging/production
//      when ALARM_HEARTBEAT_URL is unset; optional (disabled) elsewhere.

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AlarmHeartbeatEmitError,
  __test_resetAlarmHeartbeat,
  emitAlarmHeartbeat,
  heartbeatBlockers,
  isAlarmHeartbeatConfigured,
  setAlarmHeartbeat,
} from '../../src/alarms/heartbeat.js';
import { configureAlarmHeartbeatFromEnv } from '../../src/alarms/runtime.js';
import type { AlarmRunReport } from '../../src/alarms/types.js';
import { logger } from '../../src/observability/logger.js';

const HEARTBEAT_URL = 'https://uptime.betterstack.com/api/v1/heartbeat/tok_secret_test';

function report(outcome: AlarmRunReport['outcome']): AlarmRunReport {
  return { alarmId: `test.${outcome}`, value: 1, tripped: false, outcome, elapsedMs: 1 };
}

function recordingFetch(status = 200) {
  const calls: Array<{ url: string; method: string | undefined }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), method: init?.method });
    return new Response(null, { status });
  };
  return { calls, fetchImpl };
}

afterEach(() => {
  __test_resetAlarmHeartbeat();
  vi.restoreAllMocks();
});

describe('emitAlarmHeartbeat — success', () => {
  it('GETs the configured URL exactly once per call', async () => {
    const { calls, fetchImpl } = recordingFetch();
    setAlarmHeartbeat({ url: HEARTBEAT_URL, fetchImpl });

    const first = await emitAlarmHeartbeat();
    expect(first.status).toBe('emitted');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(HEARTBEAT_URL);
    expect(calls[0]?.method).toBe('GET');

    const second = await emitAlarmHeartbeat();
    expect(second.status).toBe('emitted');
    expect(calls).toHaveLength(2);
  });
});

describe('emitAlarmHeartbeat — emission failure is logged + swallowed', () => {
  it('network failure resolves to failed with the typed error and warns without the token', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation((() => {}) as never);
    setAlarmHeartbeat({
      url: HEARTBEAT_URL,
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED');
      },
    });

    const result = await emitAlarmHeartbeat();
    expect(result.status).toBe('failed');
    if (result.status === 'failed') {
      expect(result.error).toBeInstanceOf(AlarmHeartbeatEmitError);
      expect(result.error.name).toBe('AlarmHeartbeatEmitError');
      expect(result.error.message).toContain('ECONNREFUSED');
    }
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({ host: 'uptime.betterstack.com' }),
      'alarms.heartbeat_emit_failed',
    );
    // The heartbeat URL carries a secret token; it must never be logged.
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('tok_secret_test');
  });

  it('a non-2xx answer counts as a failed emission (logged + swallowed)', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation((() => {}) as never);
    const { fetchImpl } = recordingFetch(500);
    setAlarmHeartbeat({ url: HEARTBEAT_URL, fetchImpl });

    const result = await emitAlarmHeartbeat();
    expect(result.status).toBe('failed');
    if (result.status === 'failed') {
      expect(result.error.message).toContain('HTTP 500');
    }
    expect(warnSpy).toHaveBeenCalledOnce();
  });

  it('a hung endpoint is bounded by the timeout and swallowed', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation((() => {}) as never);
    const hangingFetch: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation timed out', 'TimeoutError'));
        });
      });
    setAlarmHeartbeat({ url: HEARTBEAT_URL, timeoutMs: 20, fetchImpl: hangingFetch });

    const result = await emitAlarmHeartbeat();
    expect(result.status).toBe('failed');
    expect(warnSpy).toHaveBeenCalledOnce();
  });
});

describe('emitAlarmHeartbeat — unconfigured (dev/test)', () => {
  it('is disabled cleanly: no fetch, no throw', async () => {
    __test_resetAlarmHeartbeat();
    expect(isAlarmHeartbeatConfigured()).toBe(false);
    const result = await emitAlarmHeartbeat();
    expect(result.status).toBe('disabled');
  });
});

describe('heartbeatBlockers — which outcomes withhold the ping', () => {
  it('query_error, query_timeout, and dispatch_failed block', () => {
    for (const outcome of ['query_error', 'query_timeout', 'dispatch_failed'] as const) {
      expect(heartbeatBlockers([report('noop'), report(outcome)])).toHaveLength(1);
    }
  });

  it('every healthy outcome passes', () => {
    const healthy = [
      report('fired'),
      report('delivery_retried'),
      report('suppressed'),
      report('cooldown'),
      report('cleared'),
      report('noop'),
    ];
    expect(heartbeatBlockers(healthy)).toHaveLength(0);
  });

  it('an empty pass has no blockers', () => {
    expect(heartbeatBlockers([])).toHaveLength(0);
  });
});

describe('configureAlarmHeartbeatFromEnv — fail-closed env contract', () => {
  it('throws in production when ALARM_HEARTBEAT_URL is unset', () => {
    expect(() =>
      configureAlarmHeartbeatFromEnv({ NODE_ENV: 'production', ALARM_HEARTBEAT_URL: undefined }),
    ).toThrow(/ALARM_HEARTBEAT_URL/);
    expect(isAlarmHeartbeatConfigured()).toBe(false);
  });

  it('throws in staging when ALARM_HEARTBEAT_URL is unset', () => {
    expect(() =>
      configureAlarmHeartbeatFromEnv({ NODE_ENV: 'staging', ALARM_HEARTBEAT_URL: undefined }),
    ).toThrow(/ALARM_HEARTBEAT_URL/);
    expect(isAlarmHeartbeatConfigured()).toBe(false);
  });

  it('is optional (disabled with a debug log) in development and test', () => {
    const debugSpy = vi.spyOn(logger, 'debug').mockImplementation((() => {}) as never);
    for (const nodeEnv of ['development', 'test'] as const) {
      configureAlarmHeartbeatFromEnv({ NODE_ENV: nodeEnv, ALARM_HEARTBEAT_URL: undefined });
      expect(isAlarmHeartbeatConfigured()).toBe(false);
    }
    expect(debugSpy).toHaveBeenCalledTimes(2);
  });

  it('configures the heartbeat when the URL is present', () => {
    configureAlarmHeartbeatFromEnv({
      NODE_ENV: 'production',
      ALARM_HEARTBEAT_URL: HEARTBEAT_URL,
    });
    expect(isAlarmHeartbeatConfigured()).toBe(true);
  });

  it('does not throw under the real test env (loadEnv path)', () => {
    // setup-env.ts pins NODE_ENV=test, where the heartbeat is optional.
    expect(() => configureAlarmHeartbeatFromEnv()).not.toThrow();
  });
});
