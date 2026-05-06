import type { AegisEvent } from '@stack/aegis';
import { setAegisObserver } from '@stack/aegis';
import { recordTraceEntry } from '../tracing/sampling.js';
import type { TraceEntryOutcome } from '../tracing/types.js';
import { logger } from './logger.js';

const TRACE_OUTCOME: Readonly<Record<string, TraceEntryOutcome | undefined>> = {
  ok: 'ok',
  fallback: 'fallback',
  budget_exceeded: 'budget_exceeded',
  fallback_failed: 'error',
  primary_error: undefined,
};

const LOG_LEVEL: Readonly<Record<string, 'info' | 'warn' | 'error'>> = {
  ok: 'info',
  fallback: 'warn',
  budget_exceeded: 'warn',
  fallback_failed: 'error',
  primary_error: 'info',
};

const LOG_MSG: Readonly<Record<string, string>> = {
  ok: 'aegis.ok',
  fallback: 'aegis.fallback_used',
  budget_exceeded: 'aegis.budget_exceeded',
  fallback_failed: 'aegis.fallback_failed',
  primary_error: 'aegis.primary_error',
};

function reeveAegisObserver(event: AegisEvent): void {
  const { tags, outcome, elapsedMs, primaryResourceClass, fallbackResourceClass } = event;
  const level = LOG_LEVEL[outcome] ?? 'info';
  logger[level](
    {
      component: tags.component,
      op: tags.op,
      tenantId: tags.tenantId,
      elapsedMs: Math.round(elapsedMs),
      primaryResourceClass,
      ...(fallbackResourceClass !== undefined ? { fallbackResourceClass } : {}),
      ...(event.errorMessage !== undefined ? { error: event.errorMessage } : {}),
      ...(event.fallbackErrorMessage !== undefined
        ? { fallbackError: event.fallbackErrorMessage }
        : {}),
      ...(outcome === 'budget_exceeded' ? { timeoutMs: event.timeoutMs } : {}),
    },
    LOG_MSG[outcome] ?? `aegis.${outcome}`,
  );

  const traceOutcome = TRACE_OUTCOME[outcome];
  if (traceOutcome !== undefined) {
    recordTraceEntry({
      component: tags.component,
      op: tags.op,
      elapsedMs,
      outcome: traceOutcome,
      ...(tags.tenantId !== undefined ? { tenantId: tags.tenantId } : {}),
    });
  }
}

export function installAegisObserver(): void {
  setAegisObserver(reeveAegisObserver);
}
