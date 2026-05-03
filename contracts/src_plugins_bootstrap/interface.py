# === Plugin Bootstrap (src_plugins_bootstrap) v1 ===
#  Dependencies: node:path, node:url, src.observability.logger, src.plugins.projections.builtin, src.plugins.loader
# Loads first-party plugins from the plugins/ directory at process startup. Provides idempotent initialization that prevents duplicate loading and allows test reset. Registers builtin projections as a side effect of module import.

# Module invariants:
#   - bootstrapped flag starts as false
#   - bootstrapped flag is set to true only after successful plugin load
#   - Multiple calls to bootstrapFirstPartyPlugins are safe (idempotent)
#   - Module imports ./projections/builtin.js for side effects on module load

class LoadedPlugin:
    """Imported from loader module; represents a loaded plugin with manifest"""
    manifest: PluginManifest                 # required, Plugin manifest containing id and other metadata

def pluginsRootDir() -> string:
    """
    Resolves the project's plugins/ directory relative to this module's location. Works in both dev (tsx running from src/) and prod (compiled JS in dist/) environments.

    Preconditions:
      - import.meta.url must be valid and resolvable

    Postconditions:
      - Returns absolute path to plugins/ directory

    Side effects: reads_file
    Idempotent: yes
    """
    ...

async def bootstrapFirstPartyPlugins() -> Promise<readonly LoadedPlugin[]>:
    """
    Idempotent bootstrap function that loads all first-party plugins from the plugins/ directory. On first call, loads plugins and sets bootstrapped flag. Subsequent calls return cached plugin list with debug log.

    Postconditions:
      - bootstrapped flag is set to true on successful first load
      - Returns list of loaded plugins
      - Logs info on successful load with count and plugin IDs

    Errors:
      - plugin_load_error (Error (re-thrown)): loadPluginsFromDirectory throws an error
          logged: true
          message: err.message or String(err)

    Side effects: Mutates module-level bootstrapped flag, Logs to logger (debug/info/error), Calls loadPluginsFromDirectory which may read filesystem, Calls listLoadedPlugins on subsequent invocations
    Idempotent: yes
    """
    ...

def __test_resetBootstrap() -> void:
    """
    Test-only function that resets the bootstrap state by setting bootstrapped flag to false. Allows tests to re-trigger plugin loading.

    Postconditions:
      - bootstrapped flag is set to false

    Side effects: Mutates module-level bootstrapped flag
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['LoadedPlugin', 'pluginsRootDir', 'bootstrapFirstPartyPlugins', 'Error (re-thrown)', '__test_resetBootstrap']
