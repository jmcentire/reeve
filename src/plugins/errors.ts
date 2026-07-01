// Plugin-subsystem error types. Extracted from loader.ts so pure
// helpers (namespace.ts) can throw PluginLoadError without creating a
// loader → namespace → loader import cycle (the module dependency rules
// fail CI on cycles). loader.ts re-exports PluginLoadError so existing
// importers keep working.

// Thrown when a plugin cannot be loaded: a bad manifest, a handler that
// won't resolve, a namespace/collision violation, or any registration
// failure. A misconfigured plugin must fail the process, not silently
// degrade reeve's behavior — so this is always fatal at load time.
export class PluginLoadError extends Error {
  constructor(pluginRef: string, cause: string) {
    super(`plugin load failed [${pluginRef}]: ${cause}`);
    this.name = 'PluginLoadError';
  }
}
