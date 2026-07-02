// Contract for the review-queue list (plan 05 Phase 4).
// Anchor: <ul id="queue-list"> in src/web/operator/review-queue.tsx.
//
// The list container sets no color of its own; it inherits the page surface.
// The action cards rendered inside it are DYNAMIC (one per queued action, with
// per-review-class accents) and are contracted separately once those accents
// are formalized — the review-queue approve button currently uses emerald-600
// on white text, a real AA finding tracked as residual risk, not silently
// blessed here. The gate renders this surface with the empty-queue fixture, so
// this contract documents the container surface itself.

import type { ComponentContract } from '../rules.js';

export const queueListContract: ComponentContract = {
  id: 'queue-list',
  file: 'src/web/operator/review-queue.tsx',
  root: {
    selector: '#queue-list',
    pair: {
      bg: { role: 'neutral', shade: 50 },
      fg: { role: 'neutral', shade: 900 },
      text: 'normal',
    },
  },
};
