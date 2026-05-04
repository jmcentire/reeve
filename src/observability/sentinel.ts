// Sentinel — production attribution via PACT keys (#93).
//
// Reeve has 148 component contracts under contracts/ (one per
// src module under pact governance). Each contract has a
// `component_id` like "src_persistence_events", "src_agents_
// receptionist", etc. When something fails in production, the
// stack trace alone gets us to a file; Sentinel lets us go one
// step further and attribute the failure to a specific contract,
// so the operator/maintainer can read the contract, see what
// invariant was supposed to hold, and tighten it if the failure
// reveals a gap.
//
// Mechanism:
//   1. AsyncLocalStorage holds the active PACT key for the call
//      tree. Setting it is opt-in: callers wrap critical work in
//      `withPactKey('src_persistence_events', () => ...)`.
//   2. The logger reads the current key via `pactMixin` and tags
//      every log line that fires inside the scope.
//   3. Sentry's beforeSend reads the current key and adds it as
//      a tag on every error event. Errors group by contract so
//      "events module failures" surface separately from
//      "receptionist module failures" without per-error code.
//   4. `enrichErrorWithPact(err)` stamps the active key onto an
//      Error before it leaves the contract scope; callers higher
//      up the stack can read it back via `pactKeyOf(err)` if they
//      need to make decisions on which contract failed.
//
// This is the minimal in-process Sentinel. The eventual sidecar
// (Rust binary on its own Fly volume per the kindex plan) consumes
// the tagged log/error stream and proposes contract-tightening
// suggestions. That work is v1+; until then, the tagging is
// reeve's payoff: every error in Sentry has a definitive answer
// to "which contract was running when this fired?"

import { AsyncLocalStorage } from 'node:async_hooks';

interface PactScope {
  readonly key: string;
}

const pactStorage = new AsyncLocalStorage<PactScope>();

// Marker on error objects so enrichErrorWithPact + pactKeyOf can
// communicate without colliding with whatever properties the caller
// also attached.
const PACT_KEY_PROPERTY = Symbol.for('reeve.pact_key');

// Run `fn` with the given PACT key set as the active scope. Nested
// scopes shadow their parent (innermost-key wins) — the contract a
// piece of code is *currently* inside is more specific than the
// outer contract that called into it. AsyncLocalStorage handles
// the unwinding automatically when fn resolves or rejects.
export function withPactKey<T>(key: string, fn: () => Promise<T>): Promise<T> {
  return pactStorage.run({ key }, fn);
}

// Synchronous variant for code paths that aren't async-aware.
export function withPactKeySync<T>(key: string, fn: () => T): T {
  return pactStorage.run({ key }, fn);
}

// Read the current PACT key, or undefined when outside any scope.
// Logger / Sentry call this on every emit; cost is one map lookup.
export function getCurrentPactKey(): string | undefined {
  return pactStorage.getStore()?.key;
}

// Stamp the active PACT key onto an error so it survives unwinding
// past the scope boundary. The receiving Sentry handler can then
// read it back even if the error is captured several layers above
// where it was thrown. Idempotent: re-stamping with the same key is
// a no-op; re-stamping with a different key keeps the *original*
// (innermost) attribution because that's the contract that actually
// failed.
export function enrichErrorWithPact(err: unknown): void {
  if (!(err instanceof Error)) return;
  const existing = (err as { [PACT_KEY_PROPERTY]?: string })[PACT_KEY_PROPERTY];
  if (existing) return;
  const key = getCurrentPactKey();
  if (!key) return;
  Object.defineProperty(err, PACT_KEY_PROPERTY, {
    value: key,
    enumerable: false,
    writable: false,
    configurable: true,
  });
}

// Read the PACT key previously stamped on an error, or undefined.
// Defined on Error directly via a Symbol so it doesn't show up in
// `JSON.stringify(err)` / `Object.keys(err)` etc. — Sentry's pretty-
// printers skip symbol-keyed properties.
export function pactKeyOf(err: unknown): string | undefined {
  if (!(err instanceof Error)) return undefined;
  return (err as { [PACT_KEY_PROPERTY]?: string })[PACT_KEY_PROPERTY];
}

// Pino mixin: returns the structured fields to merge into every log
// line emitted by the logger. Pino calls this once per log call;
// the cost is negligible. When no scope is active, returns an
// empty object so we don't emit a `pact_key: undefined` line.
export function pactLogMixin(): Record<string, unknown> {
  const key = getCurrentPactKey();
  return key ? { pact_key: key } : {};
}
