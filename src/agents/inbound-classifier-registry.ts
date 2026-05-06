// Pluggable registry for inbound classifiers. The orchestrator
// calls runInboundClassifiers() before runReceptionist(); each
// registered classifier inspects the inbound independently;
// the worst risk across all registrations wins, and signals are
// aggregated.
//
// New classifiers (vertical-specific content filters, plugins
// contributed by tenants, third-party security modules, future
// MEDIUM-tier soft-pattern detectors) plug in via
// registerInboundClassifier() at module load — no orchestrator
// edit required. Removing one is a one-line delete in the
// bootstrap manifest. Same locality discipline as the action-
// handler / policy-rule registries.
//
// Registration is process-wide; module-load only; no runtime
// mutation. The first-party default — domain/inbound-classifier.ts
// — registers itself when this module is imported (see bottom).

import {
  type InboundRiskAssessment,
  type InboundRiskSignal,
  classifyInbound as defaultClassify,
} from '../domain/inbound-classifier.js';

export type InboundClassifierFn = (args: {
  readonly body: string;
  readonly subject?: string | null;
  readonly fromAddress?: string | null;
}) => InboundRiskAssessment;

interface RegisteredClassifier {
  readonly id: string;
  readonly classify: InboundClassifierFn;
}

const registry = new Map<string, RegisteredClassifier>();

export function registerInboundClassifier(id: string, classify: InboundClassifierFn): void {
  if (registry.has(id)) {
    throw new Error(`inbound-classifier-registry: '${id}' already registered`);
  }
  registry.set(id, { id, classify });
}

// Test-only reset hook so registry state stays clean across
// test files. Production never calls this.
export function __test_clearInboundClassifierRegistry(): void {
  registry.clear();
}

export interface AggregatedAssessment {
  readonly risk: InboundRiskAssessment['risk'];
  readonly signals: readonly (InboundRiskSignal & { readonly source: string })[];
}

// Runs every registered classifier; aggregates risk + signals.
// Worst risk wins. 'high' beats 'clean'. (When MEDIUM lands, the
// ordering is high > medium > clean.) Signals are tagged with
// the source classifier id for audit attribution.
export function runInboundClassifiers(args: {
  readonly body: string;
  readonly subject?: string | null;
  readonly fromAddress?: string | null;
}): AggregatedAssessment {
  let worst: InboundRiskAssessment['risk'] = 'clean';
  const aggregated: (InboundRiskSignal & { source: string })[] = [];
  for (const { id, classify } of registry.values()) {
    const assessment = classify(args);
    if (assessment.risk === 'high') worst = 'high';
    for (const s of assessment.signals) {
      aggregated.push({ ...s, source: id });
    }
  }
  return { risk: worst, signals: aggregated };
}

// First-party default: the prompt-injection / suspicious-recipient
// / chat-template-token detector. Lives in domain/ as pure logic;
// registered here at module load. Tenants or plugins that want to
// disable it can rebuild without this import; everything else just
// adds more registerInboundClassifier calls.
registerInboundClassifier('reeve.inbound.default', defaultClassify);
