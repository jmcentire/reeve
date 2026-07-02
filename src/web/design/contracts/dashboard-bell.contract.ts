// Contract for the dashboard notification bell region (plan 05 Phase 4).
// Anchor: <div id="dashboard-bell"> in src/web/operator/dashboard.tsx.
//
// The bell is an htmx-hydrated region — empty on first (server) render — so it
// sets no color of its own and inherits the page surface. The dashboard's
// richer cards (skills table, recent-activity, anomalies) do not yet carry
// ids, so they cannot be id-anchored; this documents the one dashboard id that
// exists today. Anchoring those cards awaits stable ids (residual note).

import type { ComponentContract } from '../rules.js';

export const dashboardBellContract: ComponentContract = {
  id: 'dashboard-bell',
  file: 'src/web/operator/dashboard.tsx',
  root: {
    selector: '#dashboard-bell',
    pair: {
      bg: { role: 'neutral', shade: 50 },
      fg: { role: 'neutral', shade: 900 },
      text: 'normal',
    },
  },
};
