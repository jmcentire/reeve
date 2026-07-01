// Machine-checkable release-evidence gate. Code and local tests can prove
// implementation, but they cannot substitute for deployed pager receipts,
// legal approval, or an observed operating history.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';

const scopeSchema = z.enum(['production', 'enterprise_claim']);
export type ReleaseScope = z.infer<typeof scopeSchema>;

const gateSchema = z.object({
  id: z.string().min(1),
  required_for: z.array(scopeSchema).min(1),
  status: z.enum(['pending', 'complete', 'accepted']),
  allow_accepted: z.boolean(),
  owner: z.string().min(1),
  reviewed_at: z.string().datetime().nullable(),
  evidence: z.array(z.string().min(1)),
});

const evidenceSchema = z.object({
  schema_version: z.literal(1),
  release_commit: z.string().min(1),
  gates: z.array(gateSchema).min(1),
});

export type ReleaseEvidence = z.infer<typeof evidenceSchema>;

export type EvidenceCheck = {
  readonly id: string;
  readonly status: 'pass' | 'fail';
  readonly detail: string;
};

export function evaluateReleaseEvidence(args: {
  evidence: ReleaseEvidence;
  scope: ReleaseScope;
  expectedCommit: string;
}): readonly EvidenceCheck[] {
  const checks: EvidenceCheck[] = [];
  checks.push(
    args.evidence.release_commit === args.expectedCommit
      ? { id: 'release_commit', status: 'pass', detail: args.expectedCommit }
      : {
          id: 'release_commit',
          status: 'fail',
          detail: `manifest=${args.evidence.release_commit}, expected=${args.expectedCommit}`,
        },
  );

  const required = args.evidence.gates.filter((gate) => gate.required_for.includes(args.scope));
  for (const gate of required) {
    const statusAccepted = gate.status === 'accepted' && gate.allow_accepted;
    const complete = gate.status === 'complete' || statusAccepted;
    const evidencePresent = gate.evidence.length > 0;
    const reviewed = gate.reviewed_at !== null;
    checks.push(
      complete && evidencePresent && reviewed
        ? {
            id: gate.id,
            status: 'pass',
            detail: `${gate.status}; owner=${gate.owner}; evidence=${gate.evidence.length}`,
          }
        : {
            id: gate.id,
            status: 'fail',
            detail: `status=${gate.status}; reviewed=${String(reviewed)}; evidence=${gate.evidence.length}`,
          },
    );
  }
  return checks;
}

export function readReleaseEvidence(path: string): ReleaseEvidence {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  return evidenceSchema.parse(parsed);
}

function parseArgs(argv: readonly string[]): { file: string; scope: ReleaseScope } {
  const fileIndex = argv.indexOf('--file');
  const scopeIndex = argv.indexOf('--scope');
  const file = fileIndex >= 0 ? argv[fileIndex + 1] : 'ops/release-evidence.json';
  const scopeValue = scopeIndex >= 0 ? argv[scopeIndex + 1] : 'production';
  if (!file) throw new Error('usage: check-release-evidence.ts [--file <path>] [--scope <scope>]');
  return {
    file,
    scope: scopeSchema.parse(scopeValue),
  };
}

function currentCommit(): string {
  if (process.env.GIT_COMMIT_SHA) return process.env.GIT_COMMIT_SHA;
  return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const checks = evaluateReleaseEvidence({
    evidence: readReleaseEvidence(resolve(args.file)),
    scope: args.scope,
    expectedCommit: currentCommit(),
  });
  for (const check of checks) {
    process.stdout.write(
      `[${check.status === 'pass' ? 'ok' : 'FAIL'}] ${check.id} - ${check.detail}\n`,
    );
  }
  if (checks.some((check) => check.status === 'fail')) process.exit(1);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
