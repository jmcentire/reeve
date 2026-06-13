// Tenant lifecycle CLI — the founder's terminal entry point for the SaaS
// provisioning core, until the super-admin console wraps it. Runs as the
// platform_admin actor (the founder operating the platform from the box).
//
// Usage:
//   tsx ops/scripts/tenant-lifecycle.ts create "Acme Plumbing" [--timezone America/Chicago]
//   tsx ops/scripts/tenant-lifecycle.ts activate <tenant-id> [--reason "..."]
//   tsx ops/scripts/tenant-lifecycle.ts suspend  <tenant-id> [--reason "..."]
//   tsx ops/scripts/tenant-lifecycle.ts resume   <tenant-id> [--reason "..."]
//   tsx ops/scripts/tenant-lifecycle.ts archive  <tenant-id> [--reason "..."]
//   tsx ops/scripts/tenant-lifecycle.ts set-billing      <tenant-id> <state> [--reason "..."]
//   tsx ops/scripts/tenant-lifecycle.ts set-provisioning <tenant-id> <state> [--reason "..."]
//   tsx ops/scripts/tenant-lifecycle.ts set-security     <tenant-id> <state> [--reason "..."]
//   tsx ops/scripts/tenant-lifecycle.ts authority <tenant-id>   # show effective_external_authority
//   tsx ops/scripts/tenant-lifecycle.ts show      <tenant-id>   # show all four dimensions
//
//   --actor <id>   override the recorded platform-admin actor id
//                  (default: lifecycle-cli:<os-user>)
//
// Every transition is idempotent + audited (an event is appended to the
// append-only log). Authority is enforced in the service, not here.

import os from 'node:os';
import { loadEnv } from '../../src/config/env.js';
import type { LifecycleActor } from '../../src/domain/tenant-lifecycle.js';
import {
  parseBillingState,
  parseProvisioningState,
  parseSecurityState,
} from '../../src/domain/tenant-lifecycle.js';
import type { TenantId } from '../../src/domain/types.js';
import { tenantId as toTenantId } from '../../src/domain/types.js';
import {
  activateTenant,
  archiveTenant,
  effectiveExternalAuthorityForTenant,
  provisionTenant,
  resumeTenant,
  setBillingState,
  setProvisioningState,
  setSecurityState,
  suspendTenant,
} from '../../src/jobs/provisioning-service.js';
import { logger } from '../../src/observability/logger.js';
import { closePool } from '../../src/persistence/pool.js';
import { getTenantById } from '../../src/persistence/tenants.js';

const USAGE = `usage: tenant-lifecycle.ts <command> ...
  create "<name>" [--timezone <tz>]
  activate|suspend|resume|archive <tenant-id> [--reason "<why>"]
  set-billing      <tenant-id> <none|trialing|active|past_due|canceled> [--reason "<why>"]
  set-provisioning <tenant-id> <unprovisioned|provisioning|ready|failed> [--reason "<why>"]
  set-security     <tenant-id> <healthy|keys_missing|suspended> [--reason "<why>"]
  authority <tenant-id>
  show      <tenant-id>
  [--actor <id>]`;

interface ParsedFlags {
  readonly reason?: string;
  readonly timezone?: string;
  readonly actor: string;
}

function parseFlags(rest: readonly string[]): { positional: string[]; flags: ParsedFlags } {
  const positional: string[] = [];
  let reason: string | undefined;
  let timezone: string | undefined;
  let actor: string | undefined;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--reason') {
      reason = rest[i + 1];
      i += 1;
    } else if (arg === '--timezone') {
      timezone = rest[i + 1];
      i += 1;
    } else if (arg === '--actor') {
      actor = rest[i + 1];
      i += 1;
    } else if (arg !== undefined) {
      positional.push(arg);
    }
  }
  return {
    positional,
    flags: {
      ...(reason !== undefined ? { reason } : {}),
      ...(timezone !== undefined ? { timezone } : {}),
      actor: actor ?? `lifecycle-cli:${os.userInfo().username}`,
    },
  };
}

function out(line: string): void {
  process.stdout.write(`${line}\n`);
}

function requireTenantId(positional: readonly string[]): TenantId {
  const raw = positional[0];
  if (!raw) throw new Error('missing <tenant-id>');
  return toTenantId(raw);
}

async function printTenant(id: TenantId): Promise<void> {
  const tenant = await getTenantById(id);
  if (!tenant) {
    out(`tenant ${id} not found`);
    return;
  }
  out(
    [
      `tenant ${tenant.id} (${tenant.name})`,
      `  status             = ${tenant.status}`,
      `  provisioning_state = ${tenant.provisioningState}`,
      `  billing_state      = ${tenant.billingState}`,
      `  security_state     = ${tenant.securityState}`,
    ].join('\n'),
  );
}

async function main(): Promise<number> {
  // Validate config early; the service reads env when provisioning numbers.
  loadEnv();
  const argv = process.argv.slice(2);
  const command = argv[0];
  if (!command) {
    out(USAGE);
    return 1;
  }
  const { positional, flags } = parseFlags(argv.slice(1));

  // The CLI is the founder operating the platform — platform_admin authority.
  const actor: LifecycleActor = { kind: 'platform_admin', id: flags.actor };
  const meta = (id: TenantId) => ({
    actor,
    tenantId: id,
    ...(flags.reason !== undefined ? { reason: flags.reason } : {}),
  });

  switch (command) {
    case 'create': {
      const name = positional[0];
      if (!name) throw new Error('missing "<name>"');
      const tenant = await provisionTenant({
        actor,
        name,
        ...(flags.timezone !== undefined ? { timezone: flags.timezone } : {}),
      });
      out(
        `created tenant ${tenant.id} (status=${tenant.status}, provisioning_state=${tenant.provisioningState})`,
      );
      return 0;
    }
    case 'activate': {
      const id = requireTenantId(positional);
      const r = await activateTenant(meta(id));
      out(`activate ${id}: ${r.changed ? 'status → active' : 'already active (no-op)'}`);
      return 0;
    }
    case 'suspend': {
      const id = requireTenantId(positional);
      const r = await suspendTenant(meta(id));
      out(`suspend ${id}: ${r.changed ? 'status → suspended' : 'already suspended (no-op)'}`);
      return 0;
    }
    case 'resume': {
      const id = requireTenantId(positional);
      const r = await resumeTenant(meta(id));
      out(`resume ${id}: ${r.changed ? 'status → active' : 'already active (no-op)'}`);
      return 0;
    }
    case 'archive': {
      const id = requireTenantId(positional);
      const r = await archiveTenant(meta(id));
      out(`archive ${id}: ${r.changed ? 'status → archived' : 'already archived (no-op)'}`);
      return 0;
    }
    case 'set-billing': {
      const id = requireTenantId(positional);
      const state = parseBillingState(positional[1]);
      if (!state) throw new Error(`invalid billing state '${positional[1] ?? ''}'`);
      const r = await setBillingState({ ...meta(id), billingState: state });
      out(`set-billing ${id}: billing_state → ${state}${r.changed ? '' : ' (no-op)'}`);
      return 0;
    }
    case 'set-provisioning': {
      const id = requireTenantId(positional);
      const state = parseProvisioningState(positional[1]);
      if (!state) throw new Error(`invalid provisioning state '${positional[1] ?? ''}'`);
      const r = await setProvisioningState({ ...meta(id), provisioningState: state });
      out(`set-provisioning ${id}: provisioning_state → ${state}${r.changed ? '' : ' (no-op)'}`);
      return 0;
    }
    case 'set-security': {
      const id = requireTenantId(positional);
      const state = parseSecurityState(positional[1]);
      if (!state) throw new Error(`invalid security state '${positional[1] ?? ''}'`);
      const r = await setSecurityState({ ...meta(id), securityState: state });
      out(`set-security ${id}: security_state → ${state}${r.changed ? '' : ' (no-op)'}`);
      return 0;
    }
    case 'authority': {
      const id = requireTenantId(positional);
      const authority = await effectiveExternalAuthorityForTenant(id);
      const verdict = authority.allowed
        ? 'ALLOWED'
        : `DENIED — ${authority.reason}: ${authority.detail}`;
      out(`effective_external_authority(${id}): ${verdict}`);
      return 0;
    }
    case 'show': {
      await printTenant(requireTenantId(positional));
      return 0;
    }
    default:
      out(`unknown command: ${command}`);
      out(USAGE);
      return 1;
  }
}

main()
  .then(async (code) => {
    await closePool();
    process.exit(code);
  })
  .catch(async (err) => {
    logger.error({ err: err instanceof Error ? err.message : err }, 'tenant-lifecycle: failed');
    await closePool().catch(() => undefined);
    process.exit(1);
  });
