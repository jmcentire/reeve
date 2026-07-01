import { describe, expect, it } from 'vitest';
import { BatonServerError, HttpBatonTaintClient } from '../../src/observability/baton/index.js';

const sampleViolation = {
  fingerprint: 'a1b2c3d4',
  category: 'email',
  seed_node: 'reeve-ingress',
  observed_node: 'unexpected-egress',
  observed_in: 'response',
  allowed_nodes: ['reeve-ingress'],
  timestamp: '2026-06-16T22:00:00Z',
  trace_id: 'trace-123',
  severity: 'critical',
};

describe('HttpBatonTaintClient', () => {
  it('reads the current Baton control endpoint with bearer auth', async () => {
    let requestedUrl = '';
    let authorization = '';
    const fetchImpl: typeof fetch = async (input, init) => {
      requestedUrl = String(input);
      authorization = new Headers(init?.headers).get('authorization') ?? '';
      return new Response(JSON.stringify({ count: 1, violations: [sampleViolation] }));
    };
    const client = new HttpBatonTaintClient({
      baseUrl: 'https://baton-control.reeve.tools/',
      authToken: 'test-token',
      fetchImpl,
    });

    const result = await client.drainTaintViolations(new AbortController().signal);

    expect(requestedUrl).toBe('https://baton-control.reeve.tools/taint');
    expect(authorization).toBe('Bearer test-token');
    expect(result.sourceUrl).toBe('https://baton-control.reeve.tools');
    expect(result.reportedCount).toBe(1);
    expect(result.violations[0]).toMatchObject({
      fingerprint: sampleViolation.fingerprint,
      seedNode: sampleViolation.seed_node,
      observedIn: sampleViolation.observed_in,
    });
  });

  it('rejects a response whose count and body disagree', async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ count: 2, violations: [sampleViolation] }));
    const client = new HttpBatonTaintClient({
      baseUrl: 'https://baton-control.reeve.tools',
      fetchImpl,
    });

    await expect(client.drainTaintViolations(new AbortController().signal)).rejects.toBeInstanceOf(
      BatonServerError,
    );
  });
});
