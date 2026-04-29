import pino from 'pino';
import { loadEnv } from '../config/env.js';

const env = loadEnv();

const baseLogger = pino({
  level: env.LOG_LEVEL,
  base: { service: 'reeve', env: env.NODE_ENV },
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      '*.password',
      '*.token',
      '*.api_key',
      '*.apiKey',
      '*.secret',
      // Customer PII surfaces. The codebase generally avoids logging
      // these (we log ids and counts), but redaction is the second
      // line of defense if a careless log call sneaks through.
      '*.email',
      '*.phone',
      '*.phoneE164',
      '*.fromNumber',
      '*.toNumber',
      '*.phoneNumber',
      '*.recordingUrl',
      '*.transcript',
    ],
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
