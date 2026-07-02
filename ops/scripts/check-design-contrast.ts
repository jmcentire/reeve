// ops/scripts/check-design-contrast.ts — the design-system contrast GATE
// (plan 05 Phase 5), wired into `make verify`. Mirrors the check-release-
// evidence.ts shape: a pure `runChecks` core + a thin `main()`.
//
// It runs TWO blocking checks over the ID-anchored component contracts:
//
//   1. SOUNDNESS   — every declared ColorPair in every contract meets its WCAG
//                    rule (resolve tokens → hex → luminance → contrast ratio).
//                    Catches a contract author pairing tokens that fail contrast.
//
//   2. CONFORMANCE — render each contracted component and assert the actual
//                    base-state bg/text Tailwind color classes emitted INSIDE
//                    the contracted id-subtree resolve to tokens that are a
//                    SUBSET of that contract's declared tokens. Catches a
//                    component drifting from its contract (e.g. someone adds
//                    text-stone-300 inside #chat-thread that was never blessed)
//                    or introducing an off-palette color.
//
// The engine (`runChecks` + helpers) imports ONLY the pure design modules, so
// it is unit-testable with hand-built fixtures (contrast-engine.test.ts feeds a
// SEEDED bad contract and proves the gate goes red). The real component render
// is loaded via a DYNAMIC import in main() so importing the engine does not
// pull in the component tree.

import { contractRegistry } from '../../src/web/design/contracts/index.js';
import { extractElementHtml } from '../../src/web/design/markup.js';
import {
  type ComponentContract,
  type ContrastRule,
  WCAG_AA,
  declaredTokenKeys,
  flattenNodes,
  tokenKey,
} from '../../src/web/design/rules.js';
import {
  type ResolvedColor,
  resolveColorUtility,
  scanColorClasses,
} from '../../src/web/design/tokens.js';

export type DesignCheckKind = 'soundness' | 'conformance';

export interface DesignCheck {
  readonly id: string;
  readonly kind: DesignCheckKind;
  readonly status: 'pass' | 'fail';
  readonly detail: string;
}

/** Stable key for a resolved emitted color, comparable to a declared tokenKey. */
function resolvedColorKey(rc: ResolvedColor): string {
  return rc.role === 'base' ? `base/${rc.family}` : `${rc.role}/${rc.shade}`;
}

/** SOUNDNESS: every declared ColorPair meets its contrast rule. */
export function runSoundness(
  contracts: readonly ComponentContract[],
  rule: ContrastRule = WCAG_AA,
): DesignCheck[] {
  const checks: DesignCheck[] = [];
  for (const contract of contracts) {
    for (const node of flattenNodes(contract.root)) {
      const res = rule.evaluate(node.pair);
      const pairLabel = `bg=${tokenKey(node.pair.bg)} fg=${tokenKey(node.pair.fg)}`;
      const id = `${contract.id} • ${node.selector}`;
      if (res.unresolved) {
        checks.push({
          id,
          kind: 'soundness',
          status: 'fail',
          detail: `${pairLabel} • token did not resolve`,
        });
        continue;
      }
      const cmp = res.ok ? '>=' : '<';
      checks.push({
        id,
        kind: 'soundness',
        status: res.ok ? 'pass' : 'fail',
        detail: `${pairLabel} • ratio ${res.ratio.toFixed(2)} ${cmp} threshold ${res.threshold.toFixed(1)} (${res.text})`,
      });
    }
  }
  return checks;
}

/**
 * CONFORMANCE: the base-state bg/text color classes emitted inside each
 * contracted id-subtree must resolve to tokens declared by that contract.
 * `rendered` maps contract.id → the full rendered page HTML.
 */
export function runConformance(
  contracts: readonly ComponentContract[],
  rendered: ReadonlyMap<string, string>,
): DesignCheck[] {
  const checks: DesignCheck[] = [];
  for (const contract of contracts) {
    const id = `${contract.id} • ${contract.root.selector}`;
    const html = rendered.get(contract.id);
    if (html === undefined) {
      checks.push({
        id,
        kind: 'conformance',
        status: 'fail',
        detail: 'no rendered markup supplied',
      });
      continue;
    }
    let element: string;
    try {
      element = extractElementHtml(html, contract.id);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      checks.push({ id, kind: 'conformance', status: 'fail', detail: reason });
      continue;
    }
    const declared = declaredTokenKeys(contract);
    const emitted = new Set(
      scanColorClasses(element, { baseStateOnly: true, prefixes: ['bg', 'text'] }),
    );
    const offending: string[] = [];
    for (const util of emitted) {
      const rc = resolveColorUtility(util);
      if (rc === null) {
        offending.push(`${util} (off-palette)`);
        continue;
      }
      const key = resolvedColorKey(rc);
      if (!declared.has(key)) offending.push(`${util} → ${key}`);
    }
    checks.push({
      id,
      kind: 'conformance',
      status: offending.length === 0 ? 'pass' : 'fail',
      detail:
        offending.length === 0
          ? `${emitted.size} emitted color class(es) all within contract`
          : `undeclared color(s): ${offending.join(', ')}`,
    });
  }
  return checks;
}

export interface RunChecksArgs {
  readonly contracts: readonly ComponentContract[];
  readonly rendered: ReadonlyMap<string, string>;
  readonly rule?: ContrastRule;
}

/** Pure gate evaluation: soundness + conformance. */
export function runChecks(args: RunChecksArgs): DesignCheck[] {
  return [
    ...runSoundness(args.contracts, args.rule ?? WCAG_AA),
    ...runConformance(args.contracts, args.rendered),
  ];
}

/** Format a batch of checks as a human-readable report. */
export function formatReport(checks: readonly DesignCheck[]): string {
  return checks
    .map((c) => `[${c.status === 'pass' ? 'ok' : 'FAIL'}] ${c.kind} ${c.id} - ${c.detail}`)
    .join('\n');
}

/**
 * The gate renders components but NEVER touches the database — it only needs
 * the env schema to validate at component-module load. Provide inert defaults
 * for the required vars (mirrors tests/setup-env.ts) so the gate runs without
 * real credentials. Never overrides a value already set.
 */
function ensureEnvDefaults(): void {
  process.env.NODE_ENV = process.env.NODE_ENV ?? 'test';
  process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? 'warn';
  process.env.DATABASE_URL =
    process.env.DATABASE_URL ??
    'postgres://reeve:reeve_dev_password@localhost:5432/reeve_test?sslmode=disable';
  process.env.SIGNET_STUB_ENCRYPTION_KEY =
    process.env.SIGNET_STUB_ENCRYPTION_KEY ?? 'design-check-inert-key-not-for-production-use';
}

async function main(): Promise<void> {
  ensureEnvDefaults();
  // Dynamic import: keep the component render out of the engine's import graph.
  const { renderAllContracts } = await import('./design-render.js');
  const rendered = await renderAllContracts();
  const checks = runChecks({ contracts: contractRegistry, rendered });
  process.stdout.write(`${formatReport(checks)}\n`);
  const failures = checks.filter((c) => c.status === 'fail');
  if (failures.length > 0) {
    process.stdout.write(`\ndesign-contrast: ${failures.length} violation(s)\n`);
    process.exit(1);
  }
  process.stdout.write(`\ndesign-contrast: ${checks.length} checks passed\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
