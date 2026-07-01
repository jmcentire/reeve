// F3 — module dependencies + topological load order (Shopify-esque
// composability). Exercises the real loader over temp fixture directories:
//   - a dependent wires AFTER its dependency (topological, not alphabetical);
//   - a missing dependency id fails the load;
//   - a dependency cycle fails the load;
//   - a version mismatch fails the load;
//   - independent plugins still load in the default (alphabetical) order.

import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  __test_clearComplianceRegistry,
  registerComplianceComponent,
} from '../../src/compliance/registry.js';
import type { ComplianceComponentSpec } from '../../src/domain/compliance.js';
import {
  PluginLoadError,
  __test_clearLoadedPlugins,
  loadPluginsFromDirectory,
} from '../../src/plugins/loader.js';

// Restore the first-party components other test files in the same worker rely
// on (vitest isolate:false shares module state), mirroring plugin-loader.test.
const TCPA_SPEC: ComplianceComponentSpec = {
  id: 'tcpa',
  name: 'TCPA — SMS consent tracking',
  description: 'Restored after test',
  version: '1.0.0',
  layers: ['capability', 'onboarding', 'audit'],
  requires: [],
  conflicts: [],
  bundles: [],
  detectionQuestions: [],
  operatorActions: [],
};

const HIPAA_SPEC: ComplianceComponentSpec = {
  id: 'hipaa',
  name: 'HIPAA',
  description: 'Restored after test',
  version: '0.1.0',
  layers: [
    'prompt',
    'capability',
    'review_class',
    'logging',
    'audit',
    'retention',
    'onboarding',
    'vendor',
  ],
  requires: [],
  conflicts: [],
  bundles: [],
  detectionQuestions: [],
  operatorActions: [],
};

beforeEach(() => {
  __test_clearLoadedPlugins();
  __test_clearComplianceRegistry();
});

afterEach(() => {
  __test_clearComplianceRegistry();
  registerComplianceComponent(TCPA_SPEC);
  registerComplianceComponent(HIPAA_SPEC);
});

interface PluginSpec {
  readonly subdir: string;
  readonly id: string;
  readonly version?: string;
  readonly dependencies?: ReadonlyArray<{ id: string; version?: string }>;
}

// Writes a parent dir with one manifest.json per plugin spec. Each plugin
// contributes a unique compliance component so registration is observable and
// collision-free in the shared registry.
async function writePluginsDir(specs: readonly PluginSpec[]): Promise<string> {
  const parent = await mkdtemp(join(tmpdir(), 'reeve-plugins-dir-'));
  for (const spec of specs) {
    const dir = join(parent, spec.subdir);
    await mkdir(dir, { recursive: true });
    const componentId = `${spec.id.replace('.', '_')}_component`;
    const manifest: Record<string, unknown> = {
      id: spec.id,
      name: spec.id,
      description: `Dependency-graph test plugin ${spec.id}.`,
      version: spec.version ?? '1.0.0',
      tier: 'T0',
      author: { name: 'Reeve' },
      contributions: {
        complianceComponents: [
          {
            id: componentId,
            name: componentId,
            description: 'test',
            version: '1.0.0',
            layers: ['capability'],
            requires: [],
            conflicts: [],
            bundles: [],
            detectionQuestions: [],
            operatorActions: [],
          },
        ],
      },
      egress: [],
    };
    if (spec.dependencies) manifest.dependencies = spec.dependencies;
    await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  }
  return parent;
}

describe('loadPluginsFromDirectory — dependency ordering (F3)', () => {
  it('wires a dependency BEFORE its dependent, overriding alphabetical dir order', async () => {
    // Dir names are chosen so the DEPENDENT ('a_dep') sorts before the
    // PROVIDER ('z_base'); topological order must still load the provider first.
    const parent = await writePluginsDir([
      { subdir: 'a_dep', id: 'reeve.dependent', dependencies: [{ id: 'reeve.base' }] },
      { subdir: 'z_base', id: 'reeve.base' },
    ]);
    const loaded = await loadPluginsFromDirectory(parent);
    expect(loaded.map((p) => p.manifest.id)).toEqual(['reeve.base', 'reeve.dependent']);
  });

  it('fails when a declared dependency id is absent', async () => {
    const parent = await writePluginsDir([
      { subdir: 'p', id: 'reeve.needy', dependencies: [{ id: 'reeve.absent' }] },
    ]);
    await expect(loadPluginsFromDirectory(parent)).rejects.toBeInstanceOf(PluginLoadError);
    await expect(loadPluginsFromDirectory(parent)).rejects.toThrow(
      /depends on 'reeve.absent', which is not present/,
    );
  });

  it('fails on a circular dependency (A ↔ B)', async () => {
    const parent = await writePluginsDir([
      { subdir: 'a', id: 'reeve.a', dependencies: [{ id: 'reeve.b' }] },
      { subdir: 'b', id: 'reeve.b', dependencies: [{ id: 'reeve.a' }] },
    ]);
    await expect(loadPluginsFromDirectory(parent)).rejects.toThrow(/circular plugin dependency/);
  });

  it('fails when a present dependency version does not satisfy the constraint', async () => {
    const parent = await writePluginsDir([
      { subdir: 'base', id: 'reeve.base', version: '1.0.0' },
      {
        subdir: 'dep',
        id: 'reeve.dependent',
        dependencies: [{ id: 'reeve.base', version: '^2.0.0' }],
      },
    ]);
    await expect(loadPluginsFromDirectory(parent)).rejects.toThrow(
      /requires 'reeve.base' \^2\.0\.0, but the loaded version is 1\.0\.0/,
    );
  });

  it('loads a satisfied version constraint', async () => {
    const parent = await writePluginsDir([
      { subdir: 'base', id: 'reeve.base', version: '1.4.0' },
      {
        subdir: 'dep',
        id: 'reeve.dependent',
        dependencies: [{ id: 'reeve.base', version: '^1.2.0' }],
      },
    ]);
    const loaded = await loadPluginsFromDirectory(parent);
    expect(loaded.map((p) => p.manifest.id)).toEqual(['reeve.base', 'reeve.dependent']);
  });

  it('loads independent plugins in the default (alphabetical) order', async () => {
    const parent = await writePluginsDir([
      { subdir: 'p_one', id: 'reeve.one' },
      { subdir: 'p_two', id: 'reeve.two' },
    ]);
    const loaded = await loadPluginsFromDirectory(parent);
    expect(loaded.map((p) => p.manifest.id)).toEqual(['reeve.one', 'reeve.two']);
  });
});
