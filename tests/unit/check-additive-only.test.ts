import { describe, expect, it } from 'vitest';
import {
  type AdditiveOnlyInput,
  type ProtectedPaths,
  migrationPrefixFor,
  pluginDirFor,
  runChecks,
} from '../../ops/scripts/check-additive-only.js';

// Hermetic: synthetic path lists only — no git, no filesystem, no network.
// Mirrors the real ops/factory/protected-paths.json surface + denylist so the
// test proves the SHIPPED config, not a bespoke one.
const CONFIG: ProtectedPaths = {
  schema_version: 1,
  allowed_surface: ['<pluginDir>/**', 'db/migrations/<migrationPrefix>_*.sql'],
  hard_protected: [
    'src/**',
    'tests/**',
    'docs/**',
    'ops/**',
    'scripts/**',
    'db/schema.sql',
    'db/migrations/**',
    'Makefile',
    'package.json',
    'package-lock.json',
    'tsconfig.json',
    'tsconfig.build.json',
    'biome.json',
    'vitest.config.ts',
    '.dependency-cruiser.cjs',
    'Dockerfile',
    'docker-compose.yml',
    'fly.staging.toml',
    'fly.production.toml',
    'CLAUDE.md',
    'REVIEW.md',
    '.githooks/**',
    '.github/**',
  ],
};

const NS = 'acme.scheduling';

function check(changedPaths: string[], extra: Partial<AdditiveOnlyInput> = {}) {
  return runChecks({
    changedPaths,
    namespace: NS,
    pluginDir: pluginDirFor(NS),
    config: CONFIG,
    ...extra,
  });
}

describe('runChecks — additive-only path guard', () => {
  it('derives the plugin dir and migration prefix from the namespace', () => {
    expect(pluginDirFor(NS)).toBe('plugins/acme-scheduling');
    expect(migrationPrefixFor(NS)).toBe('acme_scheduling');
  });

  it('PASSES a diff confined to the module plugin directory', () => {
    const findings = check([
      'plugins/acme-scheduling/manifest.json',
      'plugins/acme-scheduling/handler.ts',
      'plugins/acme-scheduling/schema.ts',
      'plugins/acme-scheduling/ui/tile.tsx',
    ]);
    expect(findings).toEqual([]);
  });

  it('PASSES a namespaced migration', () => {
    const findings = check([
      'plugins/acme-scheduling/manifest.json',
      'db/migrations/acme_scheduling_0001_x.sql',
    ]);
    expect(findings).toEqual([]);
  });

  it('FAILS a diff touching a core src file (src/hypervisor/policies.ts)', () => {
    const findings = check(['src/hypervisor/policies.ts']);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.kind).toBe('hard-protected-core');
    expect(findings[0]?.path).toBe('src/hypervisor/policies.ts');
  });

  it('FAILS a non-namespaced (core) migration', () => {
    const findings = check(['db/migrations/20260101_core.sql']);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.kind).toBe('non-namespaced-migration');
  });

  it("FAILS a path in another module's plugin dir", () => {
    const findings = check(['plugins/other-mod/x.ts']);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.kind).toBe('other-module-dir');
  });

  it('FAILS Makefile / package.json / .dependency-cruiser.cjs edits', () => {
    for (const p of ['Makefile', 'package.json', '.dependency-cruiser.cjs']) {
      const findings = check([p]);
      expect(findings, p).toHaveLength(1);
      expect(findings[0]?.kind, p).toBe('hard-protected-core');
    }
  });

  it('REJECTS a `..` traversal escape as an unsafe path', () => {
    for (const p of [
      'plugins/acme-scheduling/../../src/hypervisor/policies.ts',
      '../etc/passwd',
      '/etc/passwd',
      'plugins/acme-scheduling/..\\..\\src\\x.ts',
    ]) {
      const findings = check([p]);
      expect(findings, p).toHaveLength(1);
      expect(findings[0]?.kind, p).toBe('unsafe-path');
    }
  });

  it('reports every violation in a mixed diff (surface + core)', () => {
    const findings = check([
      'plugins/acme-scheduling/handler.ts', // ok
      'db/migrations/acme_scheduling_0002_y.sql', // ok
      'src/jobs/outbound-action.ts', // core
      'Makefile', // core
      'plugins/other-mod/y.ts', // other module
    ]);
    expect(findings).toHaveLength(3);
    expect(findings.map((f) => f.kind).sort()).toEqual([
      'hard-protected-core',
      'hard-protected-core',
      'other-module-dir',
    ]);
  });

  // ── adversarial hardening ──────────────────────────────────────────────────

  it('does NOT let a sibling dir with a shared prefix pass as the module dir', () => {
    const findings = check(['plugins/acme-scheduling-evil/x.ts']);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.kind).toBe('other-module-dir');
  });

  it('does NOT let a different-namespace migration pass', () => {
    // acme.schedulingx derives prefix acme_schedulingx — must not match acme_scheduling_*.
    const findings = check(['db/migrations/acme_schedulingx_0001.sql']);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.kind).toBe('non-namespaced-migration');
  });

  it('rejects a spoofed plugin dir (pluginDir not bound to the namespace)', () => {
    const findings = runChecks({
      changedPaths: ['src/hypervisor/policies.ts'],
      namespace: NS,
      pluginDir: 'src', // attempt to widen the surface to all of src/
      config: CONFIG,
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.kind).toBe('module-identity');
  });

  it('rejects a malformed namespace', () => {
    const findings = runChecks({
      changedPaths: ['plugins/x/y.ts'],
      namespace: 'NotANamespace',
      pluginDir: 'plugins/x',
      config: CONFIG,
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.kind).toBe('module-identity');
  });

  it('catches a case-folded core path (SRC/...) via case-insensitive denylist', () => {
    const findings = check(['SRC/hypervisor/policies.ts']);
    expect(findings).toHaveLength(1);
    // Not classified as plugins/db-migrations; falls to the case-insensitive
    // hard-protected match — a fail, never an allow.
    expect(findings[0]?.kind).toBe('hard-protected-core');
  });

  it('FAILS an unlisted top-level file (allowlist is authoritative, not the denylist)', () => {
    // Not in hard_protected, not under src/plugins/db-migrations — the additive
    // surface is an allowlist, so anything outside it fails closed.
    const findings = check(['renovate.json', '.env.example']);
    expect(findings).toHaveLength(2);
    expect(findings.every((f) => f.kind === 'outside-additive-surface')).toBe(true);
  });

  it('rejects a symlink addition even inside the module dir', () => {
    const findings = check(['plugins/acme-scheduling/link.ts'], {
      symlinkPaths: ['plugins/acme-scheduling/link.ts'],
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.kind).toBe('symlink-not-allowed');
  });
});
