// Review-class taxonomy — a pure domain type (repo-structure.md places
// "proposed-action types, review classes" in domain/action). It lived in
// hypervisor/review-classes.ts, which made persistence/actions.ts import a
// hypervisor TYPE; that type-only back-edge created a (runtime-harmless but
// noisy) cycle in the module graph that the GAP-F-010 dependency-cruiser
// gate flagged. Hosting the type here — where both persistence/ and
// hypervisor/ may legally depend on it — removes the cycle at the source.
//
// hypervisor/review-classes.ts re-exports these so existing importers are
// unaffected.
//
//   routine     — Phase 3 ships unconditionally
//   standard    — Phase 3 ships if confidence above threshold
//   sensitive   — always queues for review
//   restricted  — never auto-ships, even in Phase 3

export type ReviewClass = 'routine' | 'standard' | 'sensitive' | 'restricted';

export const REVIEW_CLASSES: readonly ReviewClass[] = [
  'routine',
  'standard',
  'sensitive',
  'restricted',
] as const;
