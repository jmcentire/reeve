// GAP-F-008: active health probe for the components that don't emit a
// passive observation on their own request path. pg and baton already
// record passively (readiness probe + baton emit); this probe fills in
// the rest so deriveMode has REAL inputs for ledger, apprentice,
// sentinel, and tessera instead of treating them as permanently 'cold'.
//
// Run on the aggregator's tick (see scheduler.ts), strictly BEFORE the
// aggregator pass so the freshly-probed observations fold into the mode
// the same cycle. Each probe is independent and best-effort — one
// component's probe throwing must not stop the others, and a failed
// recordComponentHealth write is logged but not propagated (observability
// must not poison the cron).
//
// Probe semantics per component:
//   - ledger: an in-process classification map. There is no network to
//     reach; "reachable" means the map loaded and resolves a known key.
//     Resolving the canonical PII field is the sanity check; a broken
//     module surfaces as 'unreachable' (→ classification-fail-closed).
//   - sentinel: in-process PACT-key plumbing. Available if the module
//     loaded and the with-key wrapper executes. Always 'healthy' when the
//     process is up; this exists so deriveMode counts it as a live input
//     rather than 'cold' (which would mask a real future signal).
//   - apprentice: an HTTP service. When configured (APPRENTICE_REEVE_BASE_URL
//     set), probe GET /v1/status: 2xx → healthy; 5xx → backpressured;
//     network/timeout → unreachable. When unconfigured, 'cold' (not
//     provisioned in this environment; advisory, doesn't degrade the mode).
//   - tessera: signing-material availability. Configured
//     (TESSERA_SIGNING_KEY_PRIVATE_PEM set) → healthy; unset → 'cold'.
//     Tessera is an append-and-sign sidecar; if the key is present the
//     local exporter is live. (Lag/unreachable of the eventual Rust
//     sidecar is a v1+ signal.)

import { getApprenticeClient } from '../../apprentice/index.js';
import { ApprenticeError } from '../../apprentice/types.js';
import { classifyField } from '../../ledger/classifications.js';
import { getCurrentPactKey, withPactKeySync } from '../sentinel.js';
import { isTesseraConfigured } from '../tessera/exporter.js';
import { recordComponentHealth } from './registry.js';
import type { ComponentState } from './types.js';

export type StackHealthProbeResult = {
  readonly ledger: ComponentState;
  readonly sentinel: ComponentState;
  readonly apprentice: ComponentState;
  readonly tessera: ComponentState;
};

// ledger is an in-process map. classifyField must resolve a known
// (domainType, field) to a real Classification; if the module is broken
// it throws or returns a non-classification → unreachable (fail-closed).
function probeLedgerState(): ComponentState {
  try {
    const level = classifyField('Customer', 'displayName');
    return level === 'PII' ? 'healthy' : 'unreachable';
  } catch {
    return 'unreachable';
  }
}

// sentinel is in-process PACT-key plumbing. The wrapper executing and the
// active key reading back is the sanity check.
function probeSentinelState(): ComponentState {
  try {
    const key = withPactKeySync('stack-health.probe', () => getCurrentPactKey());
    return key === 'stack-health.probe' ? 'healthy' : 'unreachable';
  } catch {
    return 'unreachable';
  }
}

// tessera signing material. Present → healthy; absent → cold (not
// provisioned here; advisory).
function probeTesseraState(): ComponentState {
  return isTesseraConfigured() ? 'healthy' : 'cold';
}

// apprentice is an HTTP service. Unconfigured → cold. Configured: probe
// /v1/status. Map the ApprenticeError status onto the state vocabulary.
async function probeApprenticeState(): Promise<ComponentState> {
  if (!process.env.APPRENTICE_REEVE_BASE_URL) return 'cold';
  try {
    await getApprenticeClient().getStatus();
    return 'healthy';
  } catch (err) {
    if (err instanceof ApprenticeError) {
      // status 0 = network/timeout (couldn't connect). 5xx = the service
      // is up but erroring (backpressured). Other non-2xx (4xx) means we
      // reached it — count as healthy-enough for reachability purposes
      // (auth/route problems aren't a stack-down signal).
      if (err.status === 0) return 'unreachable';
      if (err.status >= 500) return 'backpressured';
      return 'healthy';
    }
    return 'unreachable';
  }
}

// Run all four probes and record an observation for each. Best-effort:
// records are awaited (a failed write is logged inside recordComponentHealth)
// but a throw in any one probe is isolated so the others still record.
export async function runStackHealthProbe(): Promise<StackHealthProbeResult> {
  const ledger = probeLedgerState();
  const sentinel = probeSentinelState();
  const tessera = probeTesseraState();
  const apprentice = await probeApprenticeState();

  await Promise.all([
    recordComponentHealth('ledger', ledger),
    recordComponentHealth('sentinel', sentinel),
    recordComponentHealth('tessera', tessera),
    recordComponentHealth('apprentice', apprentice),
  ]);

  return { ledger, sentinel, apprentice, tessera };
}
