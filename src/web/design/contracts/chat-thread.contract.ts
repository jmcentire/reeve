// Contract for the operator chat transcript (plan 05 Phase 4).
// Anchor: <section id="chat-thread"> in src/web/operator/chat.tsx.
//
// Rendered with the deterministic empty-turns fixture (matching the Phase-0
// golden philosophy), the only static color-bearing element inside the anchor
// is the empty-state message card (<li>): a white surface with stone-500 body
// text. The section itself sets no color and inherits the page surface
// (body = bg-stone-50 text-stone-900).

import type { ComponentContract } from '../rules.js';

export const chatThreadContract: ComponentContract = {
  id: 'chat-thread',
  file: 'src/web/operator/chat.tsx',
  root: {
    selector: '#chat-thread',
    pair: {
      bg: { role: 'neutral', shade: 50 },
      fg: { role: 'neutral', shade: 900 },
      text: 'normal',
    },
    children: [
      {
        // Empty-state message card rendered when there are no turns.
        selector: '#chat-thread li',
        pair: {
          bg: { base: 'white' },
          fg: { role: 'neutral', shade: 500 },
          text: 'normal',
        },
      },
    ],
  },
};
