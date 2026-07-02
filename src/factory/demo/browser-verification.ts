// Browser verification seam (plan 06, Phase 3; kindex decision 56de2ec32541).
//
// RESERVED, ADVISORY seam for driving a real browser against a provisioned demo
// URL and checking a governed component's contract holds in the rendered page:
// the anchor ids are present, the console is clean, (optionally) a screenshot is
// captured, and the WCAG contrast pairing renders correctly. The concrete driver
// — the WebKit Safari-MCP server (https://webkit.org/blog/18136/) or a headless
// Chromium — lands when demo provisioning is wired to the review surface; this
// module reserves the interface so that later slice is drop-in.
//
// ADVISORY, NEVER A HARD GATE: the only implementation shipped here,
// `unconfiguredBrowserVerification`, returns a 'not-configured' report. A gate
// consulting it must treat 'not-configured' (and any advisory report) as
// NON-blocking — browser verification informs the human reviewer; it never
// blocks a merge on its own. `browserVerifyIsBlocking` encodes that rule.
//
// ComponentContract is imported TYPE-ONLY from web/design/rules.ts. factory/ may
// not runtime-import web/ (.dependency-cruiser.cjs `factory-not-web`), but a
// type-only edge is compile-erased and permitted.

import type { ComponentContract } from '../../web/design/rules.js';

export type BrowserVerifyStatus = 'verified' | 'not-configured';

// What a browser run reports back. The boolean checks are `null` when a run
// could not evaluate them (e.g. not configured).
export interface BrowserVerifyReport {
  readonly status: BrowserVerifyStatus;
  // Advisory reports NEVER block a gate (see browserVerifyIsBlocking).
  readonly advisory: boolean;
  // Were the contract's anchor ids present in the rendered page?
  readonly idsPresent: boolean | null;
  // Was the browser console free of errors?
  readonly consoleClean: boolean | null;
  // Did the declared bg/fg token pairing render at adequate contrast?
  readonly contrastOk?: boolean | null;
  // Opaque reference to a captured screenshot (e.g. an R2 key), when captured.
  readonly screenshotRef?: string;
  readonly detail: string;
}

// The seam a real browser driver implements: render `demoUrl` and verify it
// satisfies `contract`.
export interface BrowserVerification {
  verify(demoUrl: string, contract: ComponentContract): Promise<BrowserVerifyReport>;
}

// Whether a report should BLOCK a gate. Advisory reports (including every
// 'not-configured' one) never block. A configured, non-advisory run blocks only
// if a hard check actually failed. Pure — unit-tested.
export function browserVerifyIsBlocking(report: BrowserVerifyReport): boolean {
  if (report.advisory || report.status === 'not-configured') return false;
  return (
    report.idsPresent === false || report.consoleClean === false || report.contrastOk === false
  );
}

// The ONLY implementation shipped in this slice: an advisory no-op that reports
// 'not-configured'. Reserves the Safari-MCP / headless-Chromium seam without a
// real browser driver. Never fails a gate.
export const unconfiguredBrowserVerification: BrowserVerification = {
  async verify(demoUrl: string, contract: ComponentContract): Promise<BrowserVerifyReport> {
    return {
      status: 'not-configured',
      advisory: true,
      idsPresent: null,
      consoleClean: null,
      contrastOk: null,
      detail: `browser verification not configured (advisory) for contract '${contract.id}' at ${demoUrl}`,
    };
  },
};
