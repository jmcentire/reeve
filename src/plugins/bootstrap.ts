// Plugin bootstrap. Called once at process startup (and in test
// setup) to load every first-party plugin shipped under plugins/.
//
// First-party plugins are loaded process-wide. External plugins
// (Tier 1+, marketplace) will be loaded per-tenant from a different
// surface; that machinery lands in a later slice.
//
// Idempotent. Calling bootstrap twice in the same process logs a
// warning the second time and is otherwise a no-op — important for
// the test harness where multiple test files might import this
// transitively.

import { resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { logger } from '../observability/logger.js';
// Importing for side effect: registers the first-party projections
// (customers.list, messages.metadata, events.tenant_summary) at
// module load. Plugins that declare these in their manifest will
// resolve them through the gated readProjection() path.
import './projections/builtin.js';
import { type LoadedPlugin, listLoadedPlugins, loadPluginsFromDirectory } from './loader.js';

let bootstrapped = false;

// Resolves the project's plugins/ directory relative to this module's
// location. Works in both dev (tsx running from src/) and prod
// (compiled JS in dist/).
function pluginsRootDir(): string {
  const here = fileURLToPath(import.meta.url);
  // src/plugins/bootstrap.ts → ../../.. → project root
  const root = resolvePath(here, '..', '..', '..');
  return resolvePath(root, 'plugins');
}

export async function bootstrapFirstPartyPlugins(): Promise<readonly LoadedPlugin[]> {
  if (bootstrapped) {
    logger.debug('plugin bootstrap: already loaded; returning current set');
    return listLoadedPlugins();
  }
  const dir = pluginsRootDir();
  try {
    const loaded = await loadPluginsFromDirectory(dir);
    bootstrapped = true;
    logger.info(
      { count: loaded.length, ids: loaded.map((p) => p.manifest.id) },
      'first-party plugins loaded',
    );
    return loaded;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error({ err: msg }, 'first-party plugin bootstrap failed');
    throw err;
  }
}

// Test-only: reset bootstrap state. Used by tests that need to
// re-trigger loading (e.g., after __test_clearLoadedPlugins).
export function __test_resetBootstrap(): void {
  bootstrapped = false;
}
