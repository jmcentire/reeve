// Slice 7 — taint instrumentation public surface.
//
// Reeve-side fingerprint generator + utilities. Baton's TaintScanner is
// the actual detector; this module produces the canary data + ships
// the schemas Baton consumes (via Ledger's export pipeline; see
// ledger-schemas/ in this repo and docs/production-stability/taint-integration.md).

export {
  CanaryGenerator,
  containsFingerprint,
  type CanaryCategory,
  type CanaryDatum,
  type CanaryGeneratorConfig,
} from './canary.js';
