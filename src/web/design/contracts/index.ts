// src/web/design/contracts/index.ts — the ContractRegistry (plan 05 Phase 4).
//
// The single list of governed ID-anchored component contracts. The contrast
// gate (ops/scripts/check-design-contrast.ts) and the contract drift test
// (tests/unit/web/contracts.test.ts) both read this registry. Contracts are
// pure data (selectors + token pairings); they import NO component — rendering
// (which imports components) happens in the gate + tests. Adding a governed
// component means adding its `*.contract.ts` here.

import type { ComponentContract } from '../rules.js';
import { chatThreadContract } from './chat-thread.contract.js';
import { dashboardBellContract } from './dashboard-bell.contract.js';
import { inboxSectionContract } from './inbox-section.contract.js';
import { queueListContract } from './queue-list.contract.js';

export const contractRegistry: readonly ComponentContract[] = [
  chatThreadContract,
  queueListContract,
  inboxSectionContract,
  dashboardBellContract,
];
