// Plugin loader. Reads a manifest from disk, validates it, resolves
// the handler references against the plugin's directory, and
// registers each contribution with the appropriate core registry.
//
// What "loading" means today (v0):
//   - Read manifest.json from <pluginDir>
//   - Validate the manifest shape
//   - Resolve each handler reference (e.g. 'handler#run' → import
//     <pluginDir>/handler.ts and pull off run)
//   - Call register* for each declared contribution
//   - Emit a 'plugin.registered' event so the audit log captures
//     which plugin contributed what to a tenant
//
// What loading does NOT do today (deferred to Slice 2+):
//   - Manifest signature verification (no signing infrastructure)
//   - Egress allowlist enforcement (just stored on the manifest;
//     the wrapped fetch wrapper consumes it)
//   - Projection-API gating (plugins access projections via direct
//     import today; the gating layer lands in Slice 2)
//   - Scheduled-work registration (the cron declaration parses; the
//     pg-boss registration lands when the first plugin needs it)
//   - Per-tenant install lifecycle (manifests load process-wide
//     today; per-tenant install lands with the operator UI)
//
// The loader runs at process startup. First-party plugins are
// loaded from src/plugins/<name>/ and the registration is global —
// every tenant sees them. Per-tenant install of external plugins
// (the marketplace surface) lands in Slice 4+.

import { readFile } from 'node:fs/promises';
import { resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { ZodType } from 'zod';
import { registerComplianceComponent } from '../compliance/registry.js';
import { registerActionTypeReviewClass } from '../hypervisor/review-classes.js';
import { logger } from '../observability/logger.js';
import { PluginLoadError } from './errors.js';
import { ManifestValidationError, type PluginManifest, validateManifest } from './manifest.js';
import { assertPluginNamespaced } from './namespace.js';

// Re-export so existing importers (`from './loader.js'`) keep working now
// that the class lives in errors.ts (breaking the loader ↔ namespace cycle).
export { PluginLoadError } from './errors.js';

// Loaded-plugin registry. Mirrors the role catalog and compliance
// registry; the operator UI (Slice 4) reads this to render the
// installed-plugins list.
const loaded = new Map<string, LoadedPlugin>();

export interface LoadedPlugin {
  readonly manifest: PluginManifest;
  // The directory the plugin was loaded from. Resolved against
  // the project root at load time; used by the projection layer
  // and the egress wrapper to attribute reads / fetches back to
  // the right manifest.
  readonly pluginDir: string;
}

// Loads a single plugin from a directory containing manifest.json.
// Returns the LoadedPlugin record; throws PluginLoadError on
// validation or registration failure (which should fail the
// process — a misconfigured plugin must not silently degrade
// reeve's behavior).
export async function loadPlugin(pluginDir: string): Promise<LoadedPlugin> {
  const absDir = resolvePath(pluginDir);
  const manifestPath = `${absDir}/manifest.json`;

  let raw: string;
  try {
    raw = await readFile(manifestPath, 'utf8');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new PluginLoadError(pluginDir, `cannot read manifest at ${manifestPath}: ${msg}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new PluginLoadError(pluginDir, `manifest is not valid JSON: ${msg}`);
  }

  let manifest: PluginManifest;
  try {
    manifest = validateManifest(parsed);
  } catch (err) {
    if (err instanceof ManifestValidationError) {
      throw new PluginLoadError(pluginDir, err.message);
    }
    throw err;
  }

  if (loaded.has(manifest.id)) {
    throw new PluginLoadError(
      pluginDir,
      `plugin '${manifest.id}' already loaded; duplicate ids are not permitted`,
    );
  }

  // Resolve and register every contribution. Order matters: register
  // compliance components first (their action_types may be referenced
  // by review-class entries below), then action types (which depend
  // on review-class registration), then policy rules.
  if (manifest.contributions.complianceComponents) {
    for (const spec of manifest.contributions.complianceComponents) {
      registerComplianceComponent(spec);
    }
  }

  if (manifest.contributions.actionTypes) {
    for (const entry of manifest.contributions.actionTypes) {
      // GAP-4: reject a bare/reserved/non-namespaced action type BEFORE any
      // register* so a plugin can never shadow a first-party capability.
      assertPluginNamespaced(manifest.id, entry.type, 'action type');
      registerActionTypeReviewClass(entry.type, entry.reviewClass);
      const fn = await resolveHandler(absDir, entry.handler);
      // Action handlers register through outbound-action.ts's
      // registerActionHandler. Lazy import so we don't pull
      // jobs/ into a load-time circular dependency.
      const { registerActionHandler } = await import('../jobs/outbound-action.js');
      registerActionHandler(entry.type, fn as never);
      // GAP-3 (Phase 1): a plugin action type carries no explicit operator-
      // authority category in the v0 manifest, so we deliberately do NOT call
      // registerActionCategory here. It therefore resolves to the fail-closed
      // 'unclassified' default (owner-only view/decide) — the correct
      // conservative posture. An explicit manifest category field + category
      // registration lands with the defineAction() factory (Phase 4).
    }
  }

  if (manifest.contributions.policyRules) {
    for (const entry of manifest.contributions.policyRules) {
      // GAP-4: reject a bare/reserved/non-namespaced policy key BEFORE any
      // register* so a plugin can never shadow a first-party brake.
      assertPluginNamespaced(manifest.id, entry.key, 'policy key');
      // GAP-5 / SEQ11: a plugin policy rule and its value schema register
      // ATOMICALLY. Resolve BOTH before registering EITHER so a missing or
      // invalid handler/schema fails the load before any registry side
      // effect — never a half-registered rule-without-schema (enforced
      // against an unvalidated value, and the enforcement gate would read
      // the key as unknown → held fail-closed forever) or schema-without-
      // rule (a 'known', schema-valid ENABLED policy that no-ops at
      // applyRule → the exact fail-open F-013 was built to prevent).
      const fn = await resolveHandler(absDir, entry.handler);
      const schema = await resolveSchema(absDir, entry.schema);
      const { registerPolicyRule } = await import('../hypervisor/policies.js');
      const { registerPolicySchema } = await import('../hypervisor/policy-schema.js');
      registerPolicySchema(entry.key, schema);
      registerPolicyRule(entry.key, fn as never);
    }
  }

  const record: LoadedPlugin = { manifest, pluginDir: absDir };
  loaded.set(manifest.id, record);
  logger.info(
    {
      pluginId: manifest.id,
      version: manifest.version,
      tier: manifest.tier,
      contributions: summarizeContributions(manifest),
    },
    'plugin loaded',
  );
  return record;
}

// Loads every plugin under a parent directory. Each subdirectory
// containing a manifest.json is treated as a plugin; subdirectories
// without one are ignored (so the parent can hold READMEs, fixtures,
// etc.). Used at process startup to bootstrap first-party plugins.
export async function loadPluginsFromDirectory(
  parentDir: string,
): Promise<readonly LoadedPlugin[]> {
  const { readdir, stat } = await import('node:fs/promises');
  let entries: string[];
  try {
    entries = await readdir(parentDir);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`cannot read plugins directory ${parentDir}: ${msg}`);
  }
  const out: LoadedPlugin[] = [];
  for (const name of entries.sort()) {
    const dir = resolvePath(parentDir, name);
    let isDirectory = false;
    try {
      const info = await stat(dir);
      isDirectory = info.isDirectory();
    } catch {
      continue;
    }
    if (!isDirectory) continue;
    try {
      await stat(`${dir}/manifest.json`);
    } catch {
      continue; // not a plugin dir — skip silently
    }
    out.push(await loadPlugin(dir));
  }
  return out;
}

// Resolves a handler reference of the form 'modulePath#exportName'
// against the plugin's directory. The module path is resolved
// relative to <pluginDir>; the export must be a function. Returns
// the function bound to the module's namespace.
async function resolveHandler(pluginDir: string, ref: string): Promise<unknown> {
  const [modulePath, exportName] = ref.split('#');
  if (!modulePath || !exportName) {
    throw new PluginLoadError(
      pluginDir,
      `handler reference '${ref}' must be 'modulePath#exportName'`,
    );
  }
  // The plugin's compiled JS lives at the same path as its source
  // because the build copies src/plugins/* to dist/plugins/*. Resolve
  // to the .js form so it works in both dev (tsx) and prod.
  const resolvedPath = modulePath.endsWith('.js') ? modulePath : `${modulePath}.js`;
  const fileUrl = pathToFileURL(resolvePath(pluginDir, resolvedPath)).href;
  let mod: Record<string, unknown>;
  try {
    mod = (await import(fileUrl)) as Record<string, unknown>;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new PluginLoadError(pluginDir, `cannot import ${ref}: ${msg}`);
  }
  const fn = mod[exportName];
  if (typeof fn !== 'function') {
    throw new PluginLoadError(
      pluginDir,
      `handler '${ref}' did not export a function (got ${typeof fn})`,
    );
  }
  return fn;
}

// Resolves a policy-value schema reference ('modulePath#exportName') against
// the plugin's directory, mirroring resolveHandler but requiring a Zod
// schema (an object with parse/safeParse) rather than a function. Throws
// PluginLoadError if the module can't be imported or the export isn't a Zod
// schema — so a manifest that names a bad schema fails the load rather than
// registering a rule with no usable validator (GAP-5 / SEQ11).
async function resolveSchema(
  pluginDir: string,
  ref: string,
): Promise<ZodType<Record<string, unknown>>> {
  const [modulePath, exportName] = ref.split('#');
  if (!modulePath || !exportName) {
    throw new PluginLoadError(
      pluginDir,
      `schema reference '${ref}' must be 'modulePath#exportName'`,
    );
  }
  const resolvedPath = modulePath.endsWith('.js') ? modulePath : `${modulePath}.js`;
  const fileUrl = pathToFileURL(resolvePath(pluginDir, resolvedPath)).href;
  let mod: Record<string, unknown>;
  try {
    mod = (await import(fileUrl)) as Record<string, unknown>;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new PluginLoadError(pluginDir, `cannot import schema ${ref}: ${msg}`);
  }
  const candidate = mod[exportName];
  if (!isZodSchema(candidate)) {
    throw new PluginLoadError(
      pluginDir,
      `schema '${ref}' did not export a Zod schema (got ${typeof candidate})`,
    );
  }
  return candidate as ZodType<Record<string, unknown>>;
}

// Duck-types a Zod schema without an instanceof (which is fragile across
// module realms / bundled zod copies): a schema is an object exposing both
// parse and safeParse. Sufficient to distinguish it from a plain object, a
// function, or a JSON value in a plugin export.
function isZodSchema(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as { parse?: unknown; safeParse?: unknown };
  return typeof v.parse === 'function' && typeof v.safeParse === 'function';
}

function summarizeContributions(manifest: PluginManifest): Record<string, number> {
  const c = manifest.contributions;
  return {
    actionTypes: c.actionTypes?.length ?? 0,
    policyRules: c.policyRules?.length ?? 0,
    complianceComponents: c.complianceComponents?.length ?? 0,
    projections: c.projections?.length ?? 0,
    egressHosts: manifest.egress.length,
    scheduledWork: manifest.scheduledWork?.length ?? 0,
  };
}

export function listLoadedPlugins(): readonly LoadedPlugin[] {
  return [...loaded.values()].sort((a, b) => a.manifest.id.localeCompare(b.manifest.id));
}

export function getLoadedPlugin(id: string): LoadedPlugin | undefined {
  return loaded.get(id);
}

// Test-only registry reset.
export function __test_clearLoadedPlugins(): void {
  loaded.clear();
}

// Helper for tests: load a plugin from a path computed relative to
// the project root rather than CWD. Reusable across test files.
export function pluginPathRelativeToRoot(...segments: string[]): string {
  const here = fileURLToPath(import.meta.url);
  // src/plugins/loader.ts → project root is two dirs up
  const root = resolvePath(here, '..', '..', '..');
  return resolvePath(root, ...segments);
}
