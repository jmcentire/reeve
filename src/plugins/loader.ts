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

import { readFile, realpath } from 'node:fs/promises';
import { extname, isAbsolute, sep as pathSep, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { ZodType } from 'zod';
import { registerComplianceComponent } from '../compliance/registry.js';
import { registerActionTypeReviewClass } from '../hypervisor/review-classes.js';
import { logger } from '../observability/logger.js';
import { PluginLoadError } from './errors.js';
import {
  ManifestValidationError,
  type PluginManifest,
  satisfiesVersion,
  validateManifest,
} from './manifest.js';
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

// A manifest that has been read + validated but not yet wired into the
// registries. Split out (F3) so loadPluginsFromDirectory can parse ALL
// manifests, resolve the dependency graph, and pick a load order BEFORE any
// registration side effect.
interface ParsedPlugin {
  readonly manifest: PluginManifest;
  readonly absDir: string;
}

// Reads + validates a plugin manifest from a directory WITHOUT registering
// anything. Throws PluginLoadError on a missing/invalid manifest.
async function parsePluginDir(pluginDir: string): Promise<ParsedPlugin> {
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
  return { manifest, absDir };
}

// Wires a parsed plugin's contributions into the running registries. Assumes
// every declared dependency is ALREADY loaded (loadPluginsFromDirectory
// guarantees this via topological order; a single loadPlugin requires the
// dependency to have been loaded earlier). Throws PluginLoadError on a
// duplicate id, an unmet/mismatched dependency, or any registration failure.
async function registerParsedPlugin({ manifest, absDir }: ParsedPlugin): Promise<LoadedPlugin> {
  if (loaded.has(manifest.id)) {
    throw new PluginLoadError(
      absDir,
      `plugin '${manifest.id}' already loaded; duplicate ids are not permitted`,
    );
  }

  // F3: every declared dependency must be present, and its loaded version must
  // satisfy the declared constraint. A batch load orders topologically so deps
  // are already in `loaded`; a lone load fails here if a dep is absent.
  if (manifest.dependencies) {
    for (const dep of manifest.dependencies) {
      const provider = loaded.get(dep.id);
      if (provider === undefined) {
        throw new PluginLoadError(
          absDir,
          `plugin '${manifest.id}' depends on '${dep.id}', which is not loaded`,
        );
      }
      if (dep.version !== undefined && !satisfiesVersion(provider.manifest.version, dep.version)) {
        throw new PluginLoadError(
          absDir,
          `plugin '${manifest.id}' requires '${dep.id}' ${dep.version}, ` +
            `but the loaded version is ${provider.manifest.version}`,
        );
      }
    }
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
      // SEQ12: resolve (and containment-check) the handler BEFORE any
      // register* so a traversal/absolute handler ref fails the load with NO
      // registry side effect — never a half-registered review class left
      // behind by a rejected handler.
      const fn = await resolveHandler(absDir, entry.handler);
      // GAP-7: tag both contribution surfaces with THIS plugin's id so the
      // action type is per-tenant-gated (applies only for tenants that enabled
      // this plugin). A first-party registration omits the origin arg and is
      // all-tenant; only these loader-registered contributions become scoped.
      registerActionTypeReviewClass(entry.type, entry.reviewClass, manifest.id);
      // Action handlers register through outbound-action.ts's
      // registerActionHandler. Lazy import so we don't pull
      // jobs/ into a load-time circular dependency.
      const { registerActionHandler } = await import('../jobs/outbound-action.js');
      registerActionHandler(entry.type, fn as never, manifest.id);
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
      // GAP-7: tag the policy rule with the plugin id (recorded for the
      // deferred per-tenant policy-scoping follow-up; see tenant-scope.ts).
      registerPolicyRule(entry.key, fn as never, manifest.id);
    }
  }

  const record: LoadedPlugin = { manifest, pluginDir: absDir };
  loaded.set(manifest.id, record);
  logger.info(
    {
      pluginId: manifest.id,
      version: manifest.version,
      tier: manifest.tier,
      dependencies: manifest.dependencies?.map((d) => d.id) ?? [],
      contributions: summarizeContributions(manifest),
    },
    'plugin loaded',
  );
  return record;
}

// Loads a single plugin from a directory containing manifest.json.
// Returns the LoadedPlugin record; throws PluginLoadError on
// validation or registration failure (which should fail the
// process — a misconfigured plugin must not silently degrade
// reeve's behavior).
export async function loadPlugin(pluginDir: string): Promise<LoadedPlugin> {
  const parsed = await parsePluginDir(pluginDir);
  return registerParsedPlugin(parsed);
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
  // Parse (read + validate) EVERY plugin manifest first — no registration yet —
  // so we can resolve dependencies and choose a load order before wiring
  // anything into the shared registries (F3).
  const parsedPlugins: ParsedPlugin[] = [];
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
    parsedPlugins.push(await parsePluginDir(dir));
  }

  // F3: order by declared dependencies (every dependency wired BEFORE its
  // dependent) instead of alphabetically. Fails on a missing dependency id or
  // a dependency cycle before any registration happens.
  const ordered = orderByDependencies(parsedPlugins);
  const out: LoadedPlugin[] = [];
  for (const parsed of ordered) {
    out.push(await registerParsedPlugin(parsed));
  }
  return out;
}

// Topologically orders parsed plugins so each is preceded by the plugins it
// depends on (F3). Throws PluginLoadError on a duplicate id in the batch, a
// declared dependency that is neither in the batch nor already loaded, or a
// dependency cycle. Independent plugins keep the alphabetical order they
// arrive in (deterministic — matches the pre-F3 behavior when nothing declares
// a dependency).
function orderByDependencies(plugins: readonly ParsedPlugin[]): ParsedPlugin[] {
  const byId = new Map<string, ParsedPlugin>();
  for (const p of plugins) {
    if (byId.has(p.manifest.id)) {
      throw new PluginLoadError(
        p.absDir,
        `duplicate plugin id '${p.manifest.id}' in the plugins directory`,
      );
    }
    byId.set(p.manifest.id, p);
  }

  // A dependency is satisfied if it is in this batch OR already loaded
  // process-wide (e.g. a first-party plugin loaded by an earlier bootstrap).
  const present = new Set<string>([...byId.keys(), ...loaded.keys()]);
  for (const p of plugins) {
    for (const dep of p.manifest.dependencies ?? []) {
      if (!present.has(dep.id)) {
        throw new PluginLoadError(
          p.absDir,
          `plugin '${p.manifest.id}' depends on '${dep.id}', which is not present in the plugins directory or already loaded`,
        );
      }
    }
  }

  const ordered: ParsedPlugin[] = [];
  const visited = new Set<string>(); // fully processed (already in `ordered`)
  const onStack = new Set<string>(); // in the current DFS path → cycle detector

  function visit(id: string, path: readonly string[]): void {
    if (visited.has(id)) return;
    if (onStack.has(id)) {
      const node = byId.get(id);
      throw new PluginLoadError(
        node?.absDir ?? id,
        `circular plugin dependency: ${[...path, id].join(' -> ')}`,
      );
    }
    const p = byId.get(id);
    // A dependency satisfied by an already-loaded (non-batch) plugin is not a
    // node to order — it is already wired.
    if (p === undefined) return;
    onStack.add(id);
    for (const dep of p.manifest.dependencies ?? []) {
      visit(dep.id, [...path, id]);
    }
    onStack.delete(id);
    visited.add(id);
    ordered.push(p);
  }

  // Seed in arrival (alphabetical) order for a deterministic result.
  for (const p of plugins) {
    visit(p.manifest.id, []);
  }
  return ordered;
}

// Allowed plugin module file extensions. A handler/schema reference must
// resolve to one of these — never a .json, .node, or any other importable a
// manifest could point at to widen the load surface beyond plugin code.
const PLUGIN_MODULE_EXTENSIONS = new Set(['.js', '.ts']);

// Resolves a 'modulePath#exportName' reference to an absolute file URL that is
// PROVABLY contained within the plugin's own directory (SEQ12 path-traversal
// containment). A manifest is untrusted (may be agent-authored) and
// resolveHandler/resolveSchema hand the resolved path straight to a dynamic
// import — so an absolute or `..`-laden modulePath would import arbitrary code
// (RCE). We therefore:
//   - reject an absolute modulePath outright;
//   - constrain the module to a plugin code file (.js/.ts);
//   - path.resolve BOTH sides so `..` is NORMALIZED before the containment
//     check (a raw string startsWith on un-normalized paths is not enough); and
//   - re-check containment against the REAL (symlink-resolved) paths so a
//     symlink inside the plugin dir cannot redirect the import outside it.
async function resolveContainedModuleUrl(
  pluginDir: string,
  ref: string,
  kind: 'handler' | 'schema',
): Promise<{ fileUrl: string; exportName: string }> {
  const [modulePath, exportName] = ref.split('#');
  if (!modulePath || !exportName) {
    throw new PluginLoadError(
      pluginDir,
      `${kind} reference '${ref}' must be 'modulePath#exportName'`,
    );
  }
  if (isAbsolute(modulePath)) {
    throw new PluginLoadError(
      pluginDir,
      `${kind} reference '${ref}' must be a plugin-relative path; absolute module paths are not permitted`,
    );
  }
  // The plugin's compiled JS lives at the same path as its source because the
  // build copies src/plugins/* to dist/plugins/*. Resolve an extensionless
  // ref to the .js form (works in both dev via tsx and prod); accept an
  // explicit .js/.ts; reject any other extension.
  const ext = extname(modulePath);
  let relPath: string;
  if (ext === '') {
    relPath = `${modulePath}.js`;
  } else if (PLUGIN_MODULE_EXTENSIONS.has(ext)) {
    relPath = modulePath;
  } else {
    throw new PluginLoadError(
      pluginDir,
      `${kind} reference '${ref}' points at a '${ext}' file; plugin modules must be .js or .ts`,
    );
  }

  const pluginDirAbs = resolvePath(pluginDir);
  const resolvedAbs = resolvePath(pluginDirAbs, relPath);
  if (resolvedAbs !== pluginDirAbs && !resolvedAbs.startsWith(pluginDirAbs + pathSep)) {
    throw new PluginLoadError(
      pluginDir,
      `${kind} reference '${ref}' resolves outside the plugin directory (path traversal); ` +
        `modules must live under '${pluginDirAbs}'`,
    );
  }

  // Symlink containment: normalize BOTH the plugin dir (which exists — we just
  // read its manifest) and the target's real path, then re-check. If the
  // target does not exist yet, the lexical containment above already held and
  // the import will fail loudly.
  const realBase = await realpath(pluginDirAbs);
  let realTarget = resolvedAbs;
  try {
    realTarget = await realpath(resolvedAbs);
  } catch {
    realTarget = resolvedAbs;
  }
  if (realTarget !== realBase && !realTarget.startsWith(realBase + pathSep)) {
    throw new PluginLoadError(
      pluginDir,
      `${kind} reference '${ref}' resolves (via symlink) outside the plugin directory`,
    );
  }

  return { fileUrl: pathToFileURL(resolvedAbs).href, exportName };
}

// Resolves a handler reference of the form 'modulePath#exportName'
// against the plugin's directory. The module path is resolved
// relative to <pluginDir> and containment-checked (resolveContainedModuleUrl);
// the export must be a function. Returns the function bound to the module's
// namespace.
async function resolveHandler(pluginDir: string, ref: string): Promise<unknown> {
  const { fileUrl, exportName } = await resolveContainedModuleUrl(pluginDir, ref, 'handler');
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
  const { fileUrl, exportName } = await resolveContainedModuleUrl(pluginDir, ref, 'schema');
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
