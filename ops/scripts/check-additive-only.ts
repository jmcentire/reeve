// Additive-only path guard (plan 06 Phase 0; WSF SOFTWARE-FACTORY-PLAYBOOK
// §3.7). A factory-produced module MUST be additive-only: a module PR touches
// ZERO core files — only its own plugin directory (`plugins/<ns-dir>/**`) and
// its own NAMESPACED migrations (`db/migrations/<ns-prefix>_*.sql`). This gate
// PROVES that from a PR diff (`git diff --name-only <base>...<head>`), so an
// agent-authored module cannot shadow core, mis-authorize, or escape its dir by
// editing a core file.
//
// Shape mirrors ops/scripts/check-release-evidence.ts and
// ops/scripts/check-no-literal-timestamps.ts EXACTLY: a PURE, no-I/O
// `runChecks(input): Finding[]` (returns only violations — empty means the diff
// is provably additive-only) plus a thin `main()` that is the only I/O boundary
// (reads the diff via git/argv/stdin, loads + zod-validates the config, prints a
// human-readable report, exits non-zero on any violation).
//
// This is a PER-MODULE-PR gate: it needs a diff + a declared namespace, so it is
// deliberately NOT part of the whole-repo `make verify` gate. It is invoked by
// the factory generator pipeline (plan 06 Phase 2) and can be run manually:
//   npx tsx ops/scripts/check-additive-only.ts --namespace acme.scheduling \
//     --base origin/main --head HEAD
//
// Naming derivation (the single source of truth, kept in lockstep with the
// plugin loader's `reeve-tcpa` dir ↔ `reeve.tcpa` id convention):
//   namespace         acme.scheduling
//   plugin directory  plugins/acme-scheduling      (dots → hyphens)
//   migration prefix  acme_scheduling              (dots → underscores)
// so the module's migrations are `db/migrations/acme_scheduling_*.sql`,
// mirroring how first-party migrations are `<prefix>_<name>.sql`.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

// ── config ───────────────────────────────────────────────────────────────────

const protectedPathsSchema = z.object({
  schema_version: z.literal(1),
  // `_doc` is human documentation only; ignored by the checker.
  _doc: z.string().optional(),
  // Additive-allowed surface TEMPLATES. `<pluginDir>` / `<migrationPrefix>` /
  // `<namespace>` are substituted per-module before matching.
  allowed_surface: z.array(z.string().min(1)).min(1),
  // Core denylist a module PR may NEVER touch (defense in depth; the module's
  // own namespaced migration is the one carved-out overlap with db/migrations).
  hard_protected: z.array(z.string().min(1)).min(1),
});

export type ProtectedPaths = z.infer<typeof protectedPathsSchema>;

// ── findings ─────────────────────────────────────────────────────────────────

export type FindingKind =
  | 'module-identity'
  | 'unsafe-path'
  | 'symlink-not-allowed'
  | 'other-module-dir'
  | 'non-namespaced-migration'
  | 'hard-protected-core'
  | 'outside-additive-surface';

export interface Finding {
  readonly path: string;
  readonly kind: FindingKind;
  readonly message: string;
}

export interface AdditiveOnlyInput {
  // A PR diff's changed paths (`git diff --name-only <base>...<head>`), repo-
  // relative and POSIX-separated.
  readonly changedPaths: readonly string[];
  // The module's declared namespace, e.g. 'acme.scheduling'.
  readonly namespace: string;
  // The module's plugin directory, e.g. 'plugins/acme-scheduling'. Validated
  // against the namespace so it can never be spoofed to widen the surface.
  readonly pluginDir: string;
  readonly config: ProtectedPaths;
  // Optional hardening: changed paths whose git mode is a symlink (120000).
  // A module PR may not add symlinks (they defeat a path-only diff review — a
  // link inside the plugin dir could target core). `main()` populates this from
  // `git diff --raw`; the loader's realpath guard is the runtime backstop.
  readonly symlinkPaths?: readonly string[];
}

// ── namespace ↔ dir ↔ migration-prefix derivation ───────────────────────────

// A well-formed namespace id: 'namespace.name' in snake_case. Kept in lockstep
// with PLUGIN_ID_RE in src/plugins/manifest.ts (re-declared, not imported, to
// keep this ops script free of any src/ runtime dependency).
const NAMESPACE_RE = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_-]*$/;

export function migrationPrefixFor(namespace: string): string {
  return namespace.replace(/\./g, '_');
}

export function pluginDirFor(namespace: string): string {
  return `plugins/${namespace.replace(/\./g, '-')}`;
}

// ── glob matching (small, pure, dependency-free) ─────────────────────────────

// Translates a restricted glob into an anchored RegExp:
//   `**` → `.*`      (spans path separators)
//   `*`  → `[^/]*`   (within a single path segment)
// every other character is matched literally. Sufficient for the surface /
// denylist patterns here; we do not need brace/char-class glob features.
function globToRegExp(glob: string, caseInsensitive: boolean): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        re += '.*';
        i += 1;
      } else {
        re += '[^/]*';
      }
    } else {
      re += (c ?? '').replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`, caseInsensitive ? 'i' : '');
}

function globMatch(glob: string, path: string, caseInsensitive: boolean): boolean {
  return globToRegExp(glob, caseInsensitive).test(path);
}

// ── path normalization ───────────────────────────────────────────────────────

// Canonicalizes a repo-relative path, or returns null if it is unsafe to match
// (absolute, a `..` traversal, a backslash/NUL escape). Rejecting BEFORE any
// pattern match is what stops a `plugins/x/../../src/core.ts` style escape from
// slipping through as an in-surface path.
function normalizePath(raw: string): string | null {
  if (raw.includes('\0') || raw.includes('\\')) return null;
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed.startsWith('/')) return null;
  const out: string[] = [];
  for (const seg of trimmed.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') return null;
    out.push(seg);
  }
  if (out.length === 0) return null;
  return out.join('/');
}

// ── the pure gate ────────────────────────────────────────────────────────────

// PURE. No I/O. Returns ONLY violations; an empty array means the diff is
// provably additive-only for `namespace`. A bad module identity short-circuits
// (a diff cannot be judged additive against an untrustworthy namespace/dir).
export function runChecks(input: AdditiveOnlyInput): Finding[] {
  const identity = validateModuleIdentity(input.namespace, input.pluginDir);
  if (identity !== null) return [identity];

  const migrationRe = new RegExp(
    `^db/migrations/${escapeRegExp(migrationPrefixFor(input.namespace))}_[^/]*\\.sql$`,
  );
  const allowedGlobs = input.config.allowed_surface.map((tpl) =>
    tpl
      .replaceAll('<pluginDir>', input.pluginDir)
      .replaceAll('<migrationPrefix>', migrationPrefixFor(input.namespace))
      .replaceAll('<namespace>', input.namespace),
  );
  const symlinks = new Set(input.symlinkPaths ?? []);

  const findings: Finding[] = [];
  for (const raw of input.changedPaths) {
    const norm = normalizePath(raw);
    if (norm === null) {
      findings.push({
        path: raw,
        kind: 'unsafe-path',
        message: 'path is absolute, contains a `..` traversal, or a backslash/NUL escape',
      });
      continue;
    }

    // A symlink anywhere in a module PR is rejected: a path-only diff cannot see
    // its target, so an in-dir link could point at a core file.
    if (symlinks.has(raw) || symlinks.has(norm)) {
      findings.push({
        path: norm,
        kind: 'symlink-not-allowed',
        message: 'symlink additions are not permitted in a factory module PR',
      });
      continue;
    }

    const inSurface = allowedGlobs.some((g) => globMatch(g, norm, false));
    const isNamespacedMigration = migrationRe.test(norm);

    if (inSurface) {
      // The module's own namespaced migration is the ONE legitimate overlap with
      // the `db/migrations/**` denylist. Any OTHER hard-protected match on an
      // in-surface path means the surface was mis-derived (an impossible state
      // given the identity binding above) — fail closed as defense in depth.
      if (!isNamespacedMigration && matchesHardProtected(norm, input.config)) {
        findings.push({
          path: norm,
          kind: 'hard-protected-core',
          message: 'path is inside the module surface AND a hard-protected core glob',
        });
      }
      continue;
    }

    // Outside the surface ⇒ a core touch. Classify for a legible report.
    if (norm.startsWith('db/migrations/')) {
      findings.push({
        path: norm,
        kind: 'non-namespaced-migration',
        message: `migration is not namespaced; module migrations must be db/migrations/${migrationPrefixFor(
          input.namespace,
        )}_*.sql`,
      });
    } else if (norm.startsWith('plugins/')) {
      findings.push({
        path: norm,
        kind: 'other-module-dir',
        message: `path is in another module's plugin directory (not ${input.pluginDir}/)`,
      });
    } else if (matchesHardProtected(norm, input.config)) {
      findings.push({
        path: norm,
        kind: 'hard-protected-core',
        message: 'path is a hard-protected core file a module PR may never touch',
      });
    } else {
      findings.push({
        path: norm,
        kind: 'outside-additive-surface',
        message: `path is outside the module's additive surface (${input.pluginDir}/** or the namespaced migration)`,
      });
    }
  }
  return findings;
}

function matchesHardProtected(norm: string, config: ProtectedPaths): boolean {
  return config.hard_protected.some((g) => globMatch(g, norm, true));
}

function escapeRegExp(s: string): string {
  return s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

// Validates the module identity, returning a Finding on any problem (fail
// closed) or null when the namespace + pluginDir are well-formed and bound. The
// binding (pluginDir MUST equal the dir derived from the namespace) is what
// makes the plugin directory non-spoofable: a caller cannot pass
// pluginDir='src' or another module's dir to widen the additive surface.
function validateModuleIdentity(namespace: string, pluginDir: string): Finding | null {
  if (!NAMESPACE_RE.test(namespace)) {
    return {
      path: namespace,
      kind: 'module-identity',
      message: `namespace '${namespace}' must be a 'namespace.name' snake_case id`,
    };
  }
  const expected = pluginDirFor(namespace);
  if (pluginDir !== expected) {
    return {
      path: pluginDir,
      kind: 'module-identity',
      message: `plugin dir '${pluginDir}' does not match namespace '${namespace}' (expected '${expected}')`,
    };
  }
  return null;
}

// ── thin main() — the only I/O boundary ─────────────────────────────────────

interface CliArgs {
  readonly namespace: string;
  readonly pluginDir: string;
  readonly base: string | null;
  readonly head: string;
  readonly diffFile: string | null;
  readonly configPath: string;
}

function repoRoot(): string {
  // ops/scripts/check-additive-only.ts → repo root is two dirs up.
  return fileURLToPath(new URL('../../', import.meta.url)).replace(/\/$/, '');
}

function argValue(argv: readonly string[], flag: string): string | null {
  const i = argv.indexOf(flag);
  if (i < 0) return null;
  const v = argv[i + 1];
  return v === undefined ? null : v;
}

function parseArgs(argv: readonly string[]): CliArgs {
  const namespace = argValue(argv, '--namespace');
  if (namespace === null) {
    throw new Error(
      'usage: check-additive-only.ts --namespace <ns> [--plugin-dir <dir>] ' +
        '[--base <ref> --head <ref>] [--diff-file <path>] [--config <path>]',
    );
  }
  const pluginDir = argValue(argv, '--plugin-dir') ?? pluginDirFor(namespace);
  const configPath = argValue(argv, '--config') ?? `${repoRoot()}/ops/factory/protected-paths.json`;
  return {
    namespace,
    pluginDir,
    base: argValue(argv, '--base'),
    head: argValue(argv, '--head') ?? 'HEAD',
    diffFile: argValue(argv, '--diff-file'),
    configPath,
  };
}

export function readConfig(path: string): ProtectedPaths {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  return protectedPathsSchema.parse(parsed);
}

function readChangedPaths(args: CliArgs): string[] {
  if (args.diffFile !== null) {
    return splitPaths(readFileSync(args.diffFile, 'utf8'));
  }
  if (args.base !== null) {
    // -z keeps exotic filenames NUL-separated (no git path quoting).
    const out = execFileSync('git', ['diff', '--name-only', '-z', `${args.base}...${args.head}`], {
      encoding: 'utf8',
    });
    return out.split('\0').filter((p) => p.length > 0);
  }
  return splitPaths(readFileSync(0, 'utf8')); // stdin
}

function splitPaths(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

// Best-effort symlink detection from `git diff --raw`: each line is
// ':<srcmode> <dstmode> <srcsha> <dstsha> <status>\t<path>'; dstmode 120000 is a
// symlink. Advisory hardening on top of the path check; skipped when no
// base/head range is available (a plain path list carries no mode info).
function readSymlinkPaths(args: CliArgs): string[] {
  if (args.base === null) return [];
  let raw: string;
  try {
    raw = execFileSync('git', ['diff', '--raw', `${args.base}...${args.head}`], {
      encoding: 'utf8',
    });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const line of raw.split('\n')) {
    if (!line.startsWith(':')) continue;
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const meta = line.slice(1, tab).split(/\s+/);
    const dstMode = meta[1];
    if (dstMode === '120000') out.push(line.slice(tab + 1));
  }
  return out;
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const findings = runChecks({
    changedPaths: readChangedPaths(args),
    namespace: args.namespace,
    pluginDir: args.pluginDir,
    config: readConfig(args.configPath),
    symlinkPaths: readSymlinkPaths(args),
  });

  if (findings.length === 0) {
    process.stdout.write(
      `[ok] additive-only: module '${args.namespace}' touches only ${args.pluginDir}/** and its namespaced migrations\n`,
    );
    return;
  }
  for (const f of findings) {
    process.stdout.write(`[FAIL] ${f.kind} ${f.path} - ${f.message}\n`);
  }
  process.stdout.write(
    `\nadditive-only: ${findings.length} violation(s) — module '${args.namespace}' touches core files outside its additive surface\n`,
  );
  process.exit(1);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
