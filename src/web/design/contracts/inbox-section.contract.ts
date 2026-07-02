// Contract for the operator notifications inbox (plan 05 Phase 4).
// Anchor: <section id="inbox-section"> in src/web/operator/notifications.tsx.
//
// (The plan/task label this "witness-inbox"; the #inbox-section id in fact
// lives in notifications.tsx — the notifications inbox, an equally high-traffic
// operator surface. The contract follows the real id.)
//
// With the deterministic empty-items fixture, the anchor's only static
// color-bearing element is the empty-state notice (<p>): a white surface with
// stone-600 body text. The section inherits the page surface otherwise.

import type { ComponentContract } from '../rules.js';

export const inboxSectionContract: ComponentContract = {
  id: 'inbox-section',
  file: 'src/web/operator/notifications.tsx',
  root: {
    selector: '#inbox-section',
    pair: {
      bg: { role: 'neutral', shade: 50 },
      fg: { role: 'neutral', shade: 900 },
      text: 'normal',
    },
    children: [
      {
        // Empty-state notice rendered when there are no notifications.
        selector: '#inbox-section p',
        pair: {
          bg: { base: 'white' },
          fg: { role: 'neutral', shade: 600 },
          text: 'normal',
        },
      },
    ],
  },
};
