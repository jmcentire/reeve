// Pino's redact wildcard is single-segment (depth-bounded), so the
// shared PII_FIELD_NAMES list has to be expanded into explicit depth
// tiers. Exercise each tier to guard against the regression where
// `*.email` is treated as "any depth" (it isn't).

import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { PINO_REDACT_PATHS } from '../../src/observability/pii-fields.js';

interface Captured {
  readonly logs: string[];
}

function makeLogger(): { logger: pino.Logger; captured: Captured } {
  const captured: Captured = { logs: [] };
  const stream = {
    write(chunk: string) {
      captured.logs.push(chunk);
      return true;
    },
  };
  const logger = pino(
    {
      level: 'info',
      redact: { paths: [...PINO_REDACT_PATHS], censor: '[REDACTED]' },
    },
    // biome-ignore lint/suspicious/noExplicitAny: pino accepts any writable
    stream as any,
  );
  return { logger, captured };
}

describe('PINO_REDACT_PATHS', () => {
  it('redacts top-level (depth 1) PII fields', () => {
    // server.ts:289 logs {to, subject} top-level; auth/flows.ts:145
    // logs {email}. Both must redact without nesting.
    const { logger, captured } = makeLogger();
    logger.info({ email: 'jane@example.org', to: 'jane@example.org', subject: 'hi' }, 'msg');
    const line = captured.logs.join('');
    expect(line).not.toContain('jane@example.org');
    expect(line).not.toContain('hi');
    expect(line).toContain('[REDACTED]');
  });

  it('redacts depth-2 PII fields', () => {
    const { logger, captured } = makeLogger();
    logger.info({ user: { email: 'jane@example.org' } }, 'msg');
    const line = captured.logs.join('');
    expect(line).not.toContain('jane@example.org');
  });

  it('redacts depth-3 PII fields', () => {
    // The shape that fooled the prior wildcard-only config: a webhook
    // event payload like { req: { body: { email } } }.
    const { logger, captured } = makeLogger();
    logger.info({ req: { body: { email: 'jane@example.org' } } }, 'msg');
    const line = captured.logs.join('');
    expect(line).not.toContain('jane@example.org');
  });

  it('redacts depth-4 PII fields', () => {
    const { logger, captured } = makeLogger();
    logger.info({ outer: { req: { body: { phone: '+15551234567' } } } }, 'msg');
    const line = captured.logs.join('');
    expect(line).not.toContain('+15551234567');
  });
});
