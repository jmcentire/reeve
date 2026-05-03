# === Plugin Loader (src_plugins_loader) v1 ===
#  Dependencies: node:fs/promises, node:path, node:url, ../compliance/registry.js, ../hypervisor/review-classes.js, ../observability/logger.js, ./manifest.js, ../jobs/outbound-action.js, ../hypervisor/policies.js
# Reads plugin manifests from disk, validates them, resolves handler references against the plugin's directory, and registers each contribution (compliance components, action types, policy rules) with the appropriate core registries. Runs at process startup to bootstrap first-party plugins. Maintains a global loaded-plugin registry used by the operator UI.

# Module invariants:
#   - loaded Map maintains uniqueness: each manifest.id appears at most once
#   - Plugin registration order is deterministic: compliance components → action types → policy rules
#   - loadPlugin is atomic: either fully succeeds and registers all contributions, or throws PluginLoadError
#   - pluginDir is always stored as an absolute path in LoadedPlugin records
#   - Handler modules are always resolved with .js extension regardless of source extension
#   - Subdirectories without manifest.json are silently skipped in loadPluginsFromDirectory
#   - The project root is computed as three directories up from src/plugins/loader.ts

class LoadedPlugin:
    """A successfully loaded plugin record containing the validated manifest and the absolute directory path"""
    manifest: PluginManifest                 # required, The validated plugin manifest
    pluginDir: string                        # required, Absolute path to the plugin directory, resolved at load time. Used by projection layer and egress wrapper to attribute reads/fetches back to the right manifest

class PluginLoadError:
    """Error thrown when plugin loading fails due to validation or registration failure. Extends Error with structured error message format."""
    pluginDir: string                        # required, The directory path where loading failed
    cause: string                            # required, Human-readable cause of the failure
    name: string                             # required, Error name, always 'PluginLoadError'
    message: string                          # required, Formatted error message: 'plugin load failed [pluginDir]: cause'

class ContributionsSummary:
    """Count summary of each contribution type in a plugin manifest"""
    actionTypes: number                      # required, Number of action type contributions
    policyRules: number                      # required, Number of policy rule contributions
    complianceComponents: number             # required, Number of compliance component contributions
    projections: number                      # required, Number of projection contributions
    egressHosts: number                      # required, Number of egress hosts declared
    scheduledWork: number                    # required, Number of scheduled work entries

async def loadPlugin(
    pluginDir: string,
) -> Promise<LoadedPlugin>:
    """
    Loads a single plugin from a directory containing manifest.json. Reads the manifest, validates it, resolves all handler references, registers contributions in order (compliance components, action types, policy rules), adds to the loaded registry, and logs success. Throws PluginLoadError on any failure to prevent silent degradation.

    Preconditions:
      - pluginDir must point to a directory containing manifest.json
      - manifest.json must be valid JSON and pass validateManifest
      - manifest.id must not already be in the loaded registry

    Postconditions:
      - Plugin is added to the loaded registry with manifest.id as key
      - All compliance components are registered via registerComplianceComponent
      - All action types are registered via registerActionTypeReviewClass and registerActionHandler
      - All policy rules are registered via registerPolicyRule
      - A logger.info entry is emitted with plugin metadata and contribution summary
      - LoadedPlugin.pluginDir is the absolute resolved path

    Errors:
      - ManifestReadError (PluginLoadError): Cannot read manifest.json from the computed path
          cause: cannot read manifest at {manifestPath}: {originalError}
      - InvalidJSON (PluginLoadError): manifest.json contains invalid JSON
          cause: manifest is not valid JSON: {parseError}
      - ValidationError (PluginLoadError): validateManifest throws ManifestValidationError
          cause: {validationError.message}
      - DuplicatePluginID (PluginLoadError): manifest.id already exists in the loaded registry
          cause: plugin '{manifest.id}' already loaded; duplicate ids are not permitted
      - HandlerResolutionError (PluginLoadError): resolveHandler fails for any handler reference
          cause: {resolveHandler error message}
      - UnknownValidationError (Error): validateManifest throws an error that is not ManifestValidationError
          cause: Re-thrown original error

    Side effects: Reads manifest.json from filesystem, Mutates global loaded registry (Map), Calls registerComplianceComponent for each compliance component, Calls registerActionTypeReviewClass for each action type, Dynamically imports '../jobs/outbound-action.js' and calls registerActionHandler, Dynamically imports '../hypervisor/policies.js' and calls registerPolicyRule, Logs to logger.info with structured plugin metadata
    Idempotent: no
    """
    ...

async def loadPluginsFromDirectory(
    parentDir: string,
) -> Promise<readonly LoadedPlugin[]>:
    """
    Loads every plugin from subdirectories under a parent directory. Each subdirectory containing manifest.json is treated as a plugin; subdirectories without manifest.json are silently skipped. Used at process startup to bootstrap first-party plugins. Reads directory entries, sorts them alphabetically, filters to directories with manifest.json, and calls loadPlugin for each.

    Preconditions:
      - parentDir must be a readable directory

    Postconditions:
      - Returns array of LoadedPlugin records for all successfully loaded plugins
      - Plugins are loaded in alphabetical order by subdirectory name
      - Subdirectories without manifest.json are silently ignored
      - All loaded plugins are registered in the global loaded registry

    Errors:
      - DirectoryReadError (Error): Cannot read the parentDir
          message: cannot read plugins directory {parentDir}: {originalError}
      - PluginLoadError (PluginLoadError): Any subdirectory's loadPlugin call fails
          cause: Propagated from loadPlugin

    Side effects: Reads directory entries from parentDir, Calls stat on each entry to determine if it's a directory, Calls stat on {subdir}/manifest.json to check existence, Calls loadPlugin for each valid plugin directory (which has all loadPlugin side effects)
    Idempotent: no
    """
    ...

async def resolveHandler(
    pluginDir: string,
    ref: string,
) -> Promise<unknown>:
    """
    Resolves a handler reference of the form 'modulePath#exportName' against the plugin's directory. Splits the reference, resolves the module path relative to pluginDir, dynamically imports it, and extracts the named export. Validates that the export is a function. Returns the function for registration.

    Preconditions:
      - ref must be in format 'modulePath#exportName' (contain exactly one '#')
      - modulePath must resolve to an importable module relative to pluginDir
      - exportName must exist in the imported module
      - exportName must be a function

    Postconditions:
      - Returns the function exported as exportName from the resolved module

    Errors:
      - InvalidHandlerFormat (PluginLoadError): ref does not contain '#' or either modulePath or exportName is empty
          cause: handler reference '{ref}' must be 'modulePath#exportName'
      - ModuleImportError (PluginLoadError): Dynamic import of the module fails
          cause: cannot import {ref}: {importError}
      - NotAFunction (PluginLoadError): The exported value is not a function
          cause: handler '{ref}' did not export a function (got {typeof fn})

    Side effects: Dynamically imports a module from the filesystem, Appends '.js' to modulePath if not already present
    Idempotent: no
    """
    ...

def summarizeContributions(
    manifest: PluginManifest,
) -> Record<string, number>:
    """
    Creates a summary object counting each contribution type in a plugin manifest. Returns counts for actionTypes, policyRules, complianceComponents, projections, egressHosts, and scheduledWork, with 0 for any undefined arrays.

    Postconditions:
      - Returns an object with exactly 6 numeric fields
      - All counts are non-negative integers
      - egressHosts count is always manifest.egress.length (not optional)
      - Other fields use ?? 0 for undefined arrays

    Side effects: none
    Idempotent: no
    """
    ...

def listLoadedPlugins() -> readonly LoadedPlugin[]:
    """
    Returns all loaded plugins sorted alphabetically by manifest.id. Reads from the global loaded registry and returns a read-only array.

    Postconditions:
      - Returns a sorted array of all LoadedPlugin records in the loaded registry
      - Plugins are sorted by manifest.id using localeCompare
      - Array is a copy (spread from Map.values()), not a reference to internal state

    Side effects: none
    Idempotent: no
    """
    ...

def getLoadedPlugin(
    id: string,
) -> LoadedPlugin | undefined:
    """
    Retrieves a loaded plugin by its manifest ID. Returns undefined if not found.

    Postconditions:
      - Returns the LoadedPlugin if id exists in the loaded registry
      - Returns undefined if id does not exist in the loaded registry

    Side effects: none
    Idempotent: no
    """
    ...

def __test_clearLoadedPlugins() -> void:
    """
    Test-only function that clears the global loaded plugin registry. Used to reset state between tests.

    Postconditions:
      - The loaded registry is empty

    Side effects: Clears the global loaded Map
    Idempotent: no
    """
    ...

def pluginPathRelativeToRoot(
    segments: string[],
) -> string:
    """
    Helper for tests that constructs a path relative to the project root. Uses import.meta.url to locate the current file (src/plugins/loader.ts), navigates up three directories to reach the project root, then resolves the provided path segments.

    Preconditions:
      - import.meta.url is defined and points to this module
      - The module is located at src/plugins/loader.ts relative to project root

    Postconditions:
      - Returns an absolute path constructed from project root and provided segments

    Side effects: none
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['LoadedPlugin', 'PluginLoadError', 'ContributionsSummary', 'loadPlugin', 'Error', 'loadPluginsFromDirectory', 'resolveHandler', 'summarizeContributions', 'listLoadedPlugins', 'getLoadedPlugin', '__test_clearLoadedPlugins', 'pluginPathRelativeToRoot']
