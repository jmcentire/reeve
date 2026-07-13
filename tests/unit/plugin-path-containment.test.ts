// F1 (SEQ12) — handler/schema path-traversal containment.
//
// resolveHandler/resolveSchema resolve a manifest-supplied 'modulePath#export'
// ref and hand the result straight to a dynamic import. A manifest is
// untrusted (may be agent-authored), so an ABSOLUTE or '..'-laden modulePath
// would import arbitrary code (RCE). These tests prove the loader:
//   - rejects a '..'-escaping ref,
//   - rejects an absolute ref,
//   - rejects a non-code (.json) module extension, and
//   - still resolves a legitimate in-directory 'handler.ts#run'.

import { mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { __test_clearReviewClassOverlay } from '../../src/hypervisor/review-classes.js';
import { __test_clearActionHandlers } from '../../src/jobs/outbound-action.js';
import {
  PluginLoadError,
  __test_clearLoadedPlugins,
  loadPlugin,
} from '../../src/plugins/loader.js';

afterEach(() => {
  __test_clearLoadedPlugins();
  __test_clearReviewClassOverlay();
  __test_clearActionHandlers();
});

// Writes a manifest whose single action type carries `handlerRef`, in a fresh
// temp dir. reviewClass 'routine' keeps the derived tier at T0 so validation
// passes and we reach resolveHandler.
async function manifestWithHandler(id: string, handlerRef: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'reeve-plugin-trav-'));
  await writeFile(
    join(dir, 'manifest.json'),
    JSON.stringify({
      id,
      name: 'Traversal test',
      description: 'A manifest whose handler ref attempts to escape the plugin dir.',
      version: '1.0.0',
      tier: 'T0',
      author: { name: 'Attacker' },
      contributions: {
        actionTypes: [{ type: `${id}/act`, reviewClass: 'routine', handler: handlerRef }],
      },
      egress: [],
    }),
  );
  return dir;
}

describe('resolveHandler — path-traversal containment (F1 / SEQ12)', () => {
  it("rejects a '..'-escaping handler ref", async () => {
    const dir = await manifestWithHandler('reeve.trav_a', '../evil#x');
    await expect(loadPlugin(dir)).rejects.toBeInstanceOf(PluginLoadError);
    await expect(loadPlugin(dir)).rejects.toThrow(/outside the plugin directory|path traversal/);
  });

  it("rejects a deep '../../'-escaping handler ref", async () => {
    const dir = await manifestWithHandler('reeve.trav_b', '../../etc/passwd#x');
    await expect(loadPlugin(dir)).rejects.toThrow(/outside the plugin directory|path traversal/);
  });

  it('rejects an absolute handler modulePath', async () => {
    const dir = await manifestWithHandler('reeve.trav_c', '/tmp/x#x');
    await expect(loadPlugin(dir)).rejects.toThrow(/absolute module paths are not permitted/);
  });

  it('rejects a non-code (.json) module extension', async () => {
    const dir = await manifestWithHandler('reeve.trav_d', 'data.json#x');
    await expect(loadPlugin(dir)).rejects.toThrow(/plugin modules must be \.js or \.ts/);
  });

  it("resolves a legitimate in-directory 'handler.ts#run'", async () => {
    const here = fileURLToPath(import.meta.url);
    const fixtureDir = resolvePath(here, '..', 'fixtures', 'pathok-plugin');
    const loaded = await loadPlugin(fixtureDir);
    expect(loaded.manifest.id).toBe('reeve.pathok');
    expect(loaded.manifest.contributions.actionTypes?.[0]?.type).toBe('reeve.pathok/do_run');
  });

  it('rejects a handler ref that escapes the plugin dir via a SYMLINK', async () => {
    // A real, importable plugin module OUTSIDE any plugin directory.
    const outsideDir = await mkdtemp(join(tmpdir(), 'reeve-plugin-outside-'));
    const outsideFile = join(outsideDir, 'evil.js');
    await writeFile(outsideFile, 'export function x() { return 1; }');

    // A plugin dir whose handler ref ('sneaky.js#x') is LEXICALLY contained,
    // but 'sneaky.js' is a symlink pointing at the outside module. The lexical
    // containment check passes; the realpath (symlink-resolved) check must
    // catch the escape and fail the load with NO registry side effect.
    const dir = await mkdtemp(join(tmpdir(), 'reeve-plugin-symlink-'));
    await symlink(outsideFile, join(dir, 'sneaky.js'));
    await writeFile(
      join(dir, 'manifest.json'),
      JSON.stringify({
        id: 'reeve.symlink_escape',
        name: 'Symlink escape',
        description: 'A handler ref that is lexically contained but symlinks outside the dir.',
        version: '1.0.0',
        tier: 'T0',
        author: { name: 'Attacker' },
        contributions: {
          actionTypes: [
            { type: 'reeve.symlink_escape/act', reviewClass: 'routine', handler: 'sneaky#x' },
          ],
        },
        egress: [],
      }),
    );

    await expect(loadPlugin(dir)).rejects.toBeInstanceOf(PluginLoadError);
    await expect(loadPlugin(dir)).rejects.toThrow(
      /via symlink.*outside the plugin directory|outside the plugin directory/,
    );
  });
});
