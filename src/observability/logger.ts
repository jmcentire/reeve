import pino from 'pino';
import { loadEnv } from '../config/env.js';
import { PINO_REDACT_PATHS } from './pii-fields.js';
import { pactLogMixin } from './sentinel.js';

const env = loadEnv();

const baseLogger = pino({
  level: env.LOG_LEVEL,
  base: { service: 'reeve', env: env.NODE_ENV },
  timestamp: pino.stdTimeFunctions.isoTime,
  // Sentinel mixin — attaches the active PACT key (when any) to
  // every log line. Empty object when no scope is active so a
  // missing key doesn't produce `pact_key: undefined` noise.
  mixin: pactLogMixin,
  // Redact paths come from a shared list (pii-fields.ts) so logger
  // and Sentry's scrubber stay in sync. Customer PII and message
  // content are the load-bearing fields here — secrets are
  // belt-and-braces (we shouldn't be logging them, but if a careless
  // call sneaks through, the redact list catches it).
  redact: {
    paths: [...PINO_REDACT_PATHS],
    censor: '[REDACTED]',
  },
  ...(env.NODE_ENV === 'development'
    ? {
        transport: {
          target: 'pino-pretty',
          options: { colorize: true, singleLine: false, translateTime: 'HH:MM:ss.l' },
        },
      }
    : {}),
});

export type Logger = pino.Logger;
export const logger: Logger = baseLogger;

export function withCorrelation(correlationId: string, tenantId?: string): Logger {
  return baseLogger.child({
    correlation_id: correlationId,
    ...(tenantId ? { tenant_id: tenantId } : {}),
  });
}
