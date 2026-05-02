// TCPA shim. The component spec lives in plugins/reeve-tcpa/manifest.json
// and is registered by the plugin loader at process startup. This
// module exports the shared component-id constant + re-exports the
// SMS keyword helpers, so the rest of the codebase (outbound shipper,
// inbound SMS handler) can keep importing from the same path even
// though the component itself is now plugin-supplied.
//
// Migrated to plugin form in the SDK Slice 1 work (see
// docs/marketplace-threat-model.md). The imperative
// registerComplianceComponent call that used to live here has moved
// into the manifest's contributions.complianceComponents block.
//
// Loading triggered by:
//   - app: src/plugins/bootstrap.ts (called from web/server.ts)
//   - tests: tests/setup-env.ts

export { isStartKeyword, isStopKeyword, type SmsMessageClass } from './sms-keywords.js';

// The id used in tenant_compliance_components.component_id and
// elsewhere when toggling TCPA per-tenant. Matches the id field on
// the component spec inside plugins/reeve-tcpa/manifest.json.
export const TCPA_COMPONENT_ID = 'tcpa';
