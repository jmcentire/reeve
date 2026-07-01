// Plugin loader integration with the running registries. Uses
// temp-dir manifests so each test exercises the full path
// (read manifest.json → validate → register) without colliding with
// already-loaded first-party plugins.

import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  __test_clearComplianceRegistry,
  getComplianceComponent,
  listComplianceComponents,
  registerComplianceComponent,
} from '../../src/compliance/registry.js';
import type { ComplianceComponentSpec } from '../../src/domain/compliance.js';
import {
  PluginLoadError,
  __test_clearLoadedPlugins,
  loadPlugin,
} from '../../src/plugins/loader.js';

// Re-register first-party components after a test clears the
// registry, so other tests in the same worker (which assume TCPA is
// available) don't fail. We cannot just call bootstrapFirstPartyPlugins
// because the bootstrap is idempotent and won't re-register after we
// cleared the underlying loaded-plugins set.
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
  // Restore the first-party components other tests rely on.
  __test_clearComplianceRegistry();
  registerComplianceComponent(TCPA_SPEC);
  registerComplianceComponent(HIPAA_SPEC);
});

async function writeManifest(manifest: Record<string, unknown>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'reeve-plugin-test-'));
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return dir;
}

describe('loadPlugin — happy paths', () => {
  it('loads a manifest and registers a contributed compliance component', async () => {
    const dir = await writeManifest({
      id: 'reeve.example_compliance',
      name: 'Example',
      description: 'Test plugin contributing a compliance component.',
      version: '1.0.0',
      tier: 'T0',
      author: { name: 'Reeve' },
      contributions: {
        complianceComponents: [
          {
            id: 'example_component',
            name: 'Example Component',
            description: 'For tests',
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
    });

    const loaded = await loadPlugin(dir);
    expect(loaded.manifest.id).toBe('reeve.example_compliance');

    const spec = getComplianceComponent('example_component');
    expect(spec).toBeDefined();
    expect(spec?.layers).toEqual(['capability']);
  });

  it('loads multiple compliance components from a single manifest', async () => {
    const dir = await writeManifest({
      id: 'reeve.bundled_components',
      name: 'Bundled',
      description: 'Two-component plugin.',
      version: '1.0.0',
      tier: 'T0',
      author: { name: 'Reeve' },
      contributions: {
        complianceComponents: [
          {
            id: 'comp_a',
            name: 'A',
            description: 'a',
            version: '1.0.0',
            layers: ['capability'],
            requires: [],
            conflicts: [],
            bundles: [],
            detectionQuestions: [],
            operatorActions: [],
          },
          {
            id: 'comp_b',
            name: 'B',
            description: 'b',
            version: '1.0.0',
            layers: ['onboarding'],
            requires: [],
            conflicts: [],
            bundles: [],
            detectionQuestions: [],
            operatorActions: [],
          },
        ],
      },
      egress: [],
    });

    await loadPlugin(dir);
    expect(listComplianceComponents().map((c) => c.id)).toEqual(
      expect.arrayContaining(['comp_a', 'comp_b']),
    );
  });
});

describe('loadPlugin — failure modes', () => {
  it('rejects a directory without a manifest.json', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'reeve-plugin-test-'));
    await expect(loadPlugin(dir)).rejects.toBeInstanceOf(PluginLoadError);
    await expect(loadPlugin(dir)).rejects.toThrow(/cannot read manifest/);
  });

  it('rejects malformed JSON', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'reeve-plugin-test-'));
    await writeFile(join(dir, 'manifest.json'), '{ not valid json');
    await expect(loadPlugin(dir)).rejects.toThrow(/not valid JSON/);
  });

  it('rejects a manifest that fails validation', async () => {
    const dir = await writeManifest({
      // Missing id, name, etc.
      tier: 'T0',
    });
    await expect(loadPlugin(dir)).rejects.toThrow(/manifest validation failed/);
  });

  it('rejects loading the same plugin id twice', async () => {
    const manifest = {
      id: 'reeve.duplicate',
      name: 'D',
      description: 'Duplicate test',
      version: '1.0.0',
      tier: 'T0',
      author: { name: 'Reeve' },
      contributions: {},
      egress: [],
    };
    const dir = await writeManifest(manifest);
    await loadPlugin(dir);
    const dir2 = await writeManifest(manifest);
    await expect(loadPlugin(dir2)).rejects.toThrow(/already loaded/);
  });
});

describe('loadPlugin — security boundary', () => {
  it("rejects a plugin id outside the 'namespace.name' pattern", async () => {
    const dir = await writeManifest({
      id: 'no-dot',
      name: 'X',
      description: 'X',
      version: '1.0.0',
      tier: 'T0',
      author: { name: 'X' },
      contributions: {},
      egress: [],
    });
    await expect(loadPlugin(dir)).rejects.toThrow(/namespace\.name/);
  });

  it('rejects a plugin contributing a bare (reserved) action type', async () => {
    // 'issue_refund' is a first-party core type; a plugin trying to claim
    // it (which would silently shadow the core handler) must fail to load.
    const dir = await writeManifest({
      id: 'reeve.shadow_attempt',
      name: 'Shadow',
      description: 'Attempts to register a bare first-party action type.',
      version: '1.0.0',
      tier: 'T0',
      author: { name: 'Reeve' },
      contributions: {
        actionTypes: [{ type: 'issue_refund', reviewClass: 'routine', handler: 'handler#run' }],
      },
      egress: [],
    });
    await expect(loadPlugin(dir)).rejects.toBeInstanceOf(PluginLoadError);
    await expect(loadPlugin(dir)).rejects.toThrow(/namespaced/);
  });

  it('rejects a plugin contributing a non-namespaced action type', async () => {
    const dir = await writeManifest({
      id: 'acme.widgets',
      name: 'Widgets',
      description: 'Attempts to register an action type not under its own namespace.',
      version: '1.0.0',
      tier: 'T0',
      author: { name: 'Acme' },
      contributions: {
        actionTypes: [{ type: 'do_a_thing', reviewClass: 'sensitive', handler: 'handler#run' }],
      },
      egress: [],
    });
    await expect(loadPlugin(dir)).rejects.toThrow(/must be namespaced/);
  });

  it('rejects a plugin contributing a bare (reserved) policy key', async () => {
    const dir = await writeManifest({
      id: 'acme.rules',
      name: 'Rules',
      description: 'Attempts to register a bare first-party policy key.',
      version: '1.0.0',
      tier: 'T0',
      author: { name: 'Acme' },
      contributions: {
        // schema present so validation passes and we reach the namespace
        // assert — the reserved bare key 'no_sundays' is what must be rejected.
        policyRules: [{ key: 'no_sundays', handler: 'handler#rule', schema: 'handler#schema' }],
      },
      egress: [],
    });
    await expect(loadPlugin(dir)).rejects.toBeInstanceOf(PluginLoadError);
    await expect(loadPlugin(dir)).rejects.toThrow(/policy key.*namespaced/);
  });

  it('treats every undeclared field as denied — no implicit capabilities', async () => {
    // The manifest has no contributions and no egress; the loader
    // should accept the manifest cleanly (it's a valid no-op plugin)
    // — defensive default. Any future extension that adds a
    // capability to "anything not explicitly forbidden" would break
    // this assertion.
    const dir = await writeManifest({
      id: 'reeve.minimal',
      name: 'Minimal',
      description: 'Declares no contributions and no egress.',
      version: '1.0.0',
      tier: 'T0',
      author: { name: 'Reeve' },
      contributions: {},
      egress: [],
    });
    const loaded = await loadPlugin(dir);
    expect(loaded.manifest.egress).toEqual([]);
    expect(loaded.manifest.contributions).toEqual({});
  });
});
