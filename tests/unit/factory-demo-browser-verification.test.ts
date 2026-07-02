// Unit tests for the reserved browser-verification seam (plan 06, Phase 3;
// kindex 56de2ec32541). Proves the ONLY shipped implementation is an ADVISORY
// no-op: it returns a 'not-configured' report and NEVER blocks a gate.

import { describe, expect, it } from 'vitest';
import {
  type BrowserVerifyReport,
  browserVerifyIsBlocking,
  unconfiguredBrowserVerification,
} from '../../src/factory/demo/browser-verification.js';
import { queueListContract } from '../../src/web/design/contracts/queue-list.contract.js';

describe('unconfiguredBrowserVerification (reserved Safari-MCP seam)', () => {
  it('returns a not-configured, advisory report with unevaluated checks', async () => {
    const report = await unconfiguredBrowserVerification.verify(
      'https://demo.reeve.tools/factory/demo/abc',
      queueListContract,
    );
    expect(report.status).toBe('not-configured');
    expect(report.advisory).toBe(true);
    expect(report.idsPresent).toBeNull();
    expect(report.consoleClean).toBeNull();
    expect(report.detail).toContain(queueListContract.id);
  });

  it('never blocks a gate (advisory / not-configured is non-blocking)', async () => {
    const report = await unconfiguredBrowserVerification.verify('https://x', queueListContract);
    expect(browserVerifyIsBlocking(report)).toBe(false);
  });

  it('a configured, non-advisory report DOES block when a hard check fails', () => {
    const failing: BrowserVerifyReport = {
      status: 'verified',
      advisory: false,
      idsPresent: false,
      consoleClean: true,
      detail: 'anchor id missing',
    };
    expect(browserVerifyIsBlocking(failing)).toBe(true);
    const passing: BrowserVerifyReport = {
      status: 'verified',
      advisory: false,
      idsPresent: true,
      consoleClean: true,
      contrastOk: true,
      detail: 'ok',
    };
    expect(browserVerifyIsBlocking(passing)).toBe(false);
  });
});
