// Plugin namespace guard (GAP-4, capability-shadowing defense).
//
// A plugin's contributed identifiers — action-type strings and
// policy-rule keys — MUST be namespaced under the plugin's own id:
// `${pluginId}/<name>` (e.g. 'reeve.tcpa/consent_required'). This makes
// capability-shadowing structurally impossible: a plugin can never
// register a bare first-party string ('issue_refund', 'send_email_reply',
// 'no_sundays', …) because those lack the required `${pluginId}/` prefix.
// First-party core strings stay bare and are, by construction, RESERVED —
// nothing a plugin can contribute collides with them.
//
// Pure function (no I/O, no registry access), lives in plugins/ so the
// loader can call it before any register* to convert a would-be silent
// overwrite into a loud PluginLoadError. Paired with the collision guards
// on the low-level registries (which throw on duplicate keys), this closes
// both halves of the shadowing gap: a namespaced key can't collide with a
// bare core key, and a duplicate of any key (core or plugin) is rejected.

import { PluginLoadError } from './errors.js';

// The kind of identifier being validated — only used to make the error
// message legible ("action type 'foo' must be namespaced…").
export type NamespacedKind = 'action type' | 'policy key';

// Asserts that `contributedString` is namespaced under `pluginId`. Throws
// PluginLoadError (typed) on any violation: a bare string, a reserved
// first-party string, a string namespaced under a *different* plugin, or
// an empty name after the prefix. The plugin id is validated elsewhere
// (manifest regex) to contain no '/', so `${pluginId}/` is an unambiguous
// prefix.
export function assertPluginNamespaced(
  pluginId: string,
  contributedString: string,
  kind: NamespacedKind = 'action type',
): void {
  const prefix = `${pluginId}/`;
  if (!contributedString.startsWith(prefix)) {
    throw new PluginLoadError(
      pluginId,
      `${kind} '${contributedString}' must be namespaced under the plugin id ` +
        `('${prefix}…'); bare or reserved first-party ${kind}s are not permitted`,
    );
  }
  if (contributedString.length === prefix.length) {
    throw new PluginLoadError(
      pluginId,
      `${kind} '${contributedString}' has an empty name after the '${prefix}' namespace prefix`,
    );
  }
}
