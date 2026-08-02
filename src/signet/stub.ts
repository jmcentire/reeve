// Signet stub: in-database vault with AES-256-GCM encryption at the
// column level. The encryption key is derived from a server-side
// environment secret (`SIGNET_STUB_ENCRYPTION_KEY`) via SHA-256.
//
// Threat model (per docs/tech-stack.md):
//   In scope:
//     - DB dump leak alone is useless without the env secret.
//     - Application-binary leak alone is useless without the DB.
//     - Tenant isolation via RLS.
//   Out of scope:
//     - Compromise of both the env secret AND the database.
//
// This is the standard "early-stage SaaS .env discipline" threat profile.
// v0.1 swaps to real Signet (out-of-process, separately-attested key
// management) under the same SignetClient interface.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import { loadEnv } from '../config/env.js';
import type { TenantId } from '../domain/types.js';
import { tenantId as toTenantId } from '../domain/types.js';
import { withTenant } from '../persistence/tenant-context.js';
import { authorityMetadataForActionType, capabilityForActionType } from './capabilities.js';
import type {
  PreflightArgs,
  PutCredentialArgs,
  SignetClient,
  SignetPreflight,
  VaultCredential,
} from './interface.js';
import {
  DEFAULT_REFRESH_WINDOW_MS,
  type OauthRefreshCoordinator,
  type RefreshCredentialStore,
} from './token-refresh.js';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12; // 96-bit IV recommended for GCM
const AUTH_TAG_LENGTH = 16; // 128-bit auth tag

function deriveKey(): Buffer {
  // SHA-256 of the env secret produces a 256-bit key suitable for AES-256.
  const env = loadEnv();
  return createHash('sha256').update(env.SIGNET_STUB_ENCRYPTION_KEY, 'utf8').digest();
}

interface Encrypted {
  readonly ciphertext: Buffer;
  readonly iv: Buffer;
  readonly authTag: Buffer;
}

export function encryptValue(plaintext: string): Encrypted {
  const key = deriveKey();
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH });
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return { ciphertext, iv, authTag };
}

export function decryptValue(encrypted: Encrypted): string {
  const key = deriveKey();
  const decipher = createDecipheriv(ALGORITHM, key, encrypted.iv, {
    authTagLength: AUTH_TAG_LENGTH,
  });
  decipher.setAuthTag(encrypted.authTag);
  const plaintext = Buffer.concat([decipher.update(encrypted.ciphertext), decipher.final()]);
  return plaintext.toString('utf8');
}

interface VaultRow {
  readonly tenant_id: string;
  readonly vendor: string;
  readonly credential_key: string;
  readonly ciphertext: Buffer;
  readonly iv: Buffer;
  readonly auth_tag: Buffer;
  readonly expires_at: Date | null;
}

function rowToCredential(row: VaultRow): VaultCredential {
  const value = decryptValue({
    ciphertext: row.ciphertext,
    iv: row.iv,
    authTag: row.auth_tag,
  });
  return {
    tenantId: toTenantId(row.tenant_id),
    vendor: row.vendor,
    credentialKey: row.credential_key,
    value,
    expiresAt: row.expires_at,
  };
}

class SignetStub implements SignetClient, OauthRefreshCoordinator {
  async put(args: PutCredentialArgs): Promise<void> {
    await withTenant(args.tenantId, async (client) => {
      await this.putIn(client, args);
    });
  }

  async get(
    tenantId: TenantId,
    vendor: string,
    credentialKey: string,
  ): Promise<VaultCredential | null> {
    return withTenant(tenantId, async (client) => {
      return this.getIn(client, tenantId, vendor, credentialKey);
    });
  }

  async delete(tenantId: TenantId, vendor: string, credentialKey: string): Promise<void> {
    await withTenant(tenantId, async (client) => {
      await this.deleteIn(client, vendor, credentialKey);
    });
  }

  // Capability hard-gate. FAIL-CLOSED on every axis:
  //   - any error resolving the requirement (DB blip, decryption
  //     failure, anything) returns allowed:false so a transient fault
  //     never silently waves an external action through;
  //   - an UNKNOWN (unclassified) action type is DENIED — deny-by-
  //     default, so a new/plugin/unrecognized action type cannot ship
  //     ungoverned (GAP-F-001 follow-up #1);
  //   - an expired credential is denied unless the send path can
  //     genuinely refresh it (GAP-F-001 follow-up #2): for a
  //     refreshable credential we ALSO require the refresh credential
  //     (oauth_refresh_token) to be present, since ensureFreshAccessToken
  //     cannot refresh without it — allowing it otherwise just defers the
  //     failure to the adapter.
  // Actions classified 'none' (no external side effect) resolve to
  // allowed without a vault read.
  async preflight(args: PreflightArgs): Promise<SignetPreflight> {
    const metadata = authorityMetadataForActionType(args.actionType);
    const result = (allowed: boolean, reason?: string): SignetPreflight => ({
      allowed,
      ...(reason ? { reason } : {}),
      ...metadata,
    });
    try {
      const classification = capabilityForActionType(args.actionType);
      // Deny-by-default: an action type this build does not classify
      // must never ship an external mutation ungoverned.
      if (classification.kind === 'unknown') {
        return result(false, `unclassified action type: ${args.actionType}`);
      }
      // No external side effect → no capability required.
      if (classification.kind === 'none') {
        return result(true);
      }
      // The immediate mutation is internal; the separately proposed dispatch
      // action owns the external capability gate. Surface that reach in the
      // receipt metadata without blocking the source-of-truth write.
      if (classification.kind === 'deferred') {
        return result(true, `external capability deferred to ${classification.dispatchActionType}`);
      }
      const { requirement } = classification;
      const cred = await this.get(args.tenantId, requirement.vendor, requirement.credentialKey);
      const reason = `missing capability: ${requirement.vendor}/${requirement.credentialKey}`;
      if (!cred) {
        return result(false, reason);
      }
      // A credential with an expiry is unusable once it lapses — UNLESS the
      // send path refreshes it on use (OAuth access tokens, expiryRecoverable).
      //
      // PARITY with ensureFreshAccessToken (token-refresh.ts, bcee77cdbd03): a
      // refreshable credential within the SAME refresh window WILL be refreshed
      // at dispatch, and that refresh REQUIRES the refresh credential. So a
      // near-expiry access token with no refresh token must be DENIED here, not
      // passed and then failed at the adapter (ensureFreshAccessToken throws
      // MissingCredentialError on oauth_refresh_token). A non-refreshable
      // credential is usable until it is ACTUALLY expired.
      if (cred.expiresAt !== null) {
        if (requirement.expiryRecoverable === true) {
          const msToExpiry = cred.expiresAt.getTime() - Date.now();
          if (
            msToExpiry < DEFAULT_REFRESH_WINDOW_MS &&
            requirement.refreshCredentialKey !== undefined
          ) {
            const refreshCred = await this.get(
              args.tenantId,
              requirement.vendor,
              requirement.refreshCredentialKey,
            );
            if (!refreshCred) {
              // An already-lapsed token reads 'expired'; a still-valid token
              // inside the refresh window reads 'within the refresh window'.
              const phase = msToExpiry <= 0 ? 'expired' : 'within the refresh window';
              return result(
                false,
                `${reason} (${phase}, and no ${requirement.vendor}/${requirement.refreshCredentialKey} to refresh it)`,
              );
            }
          }
        } else if (cred.expiresAt.getTime() <= Date.now()) {
          return result(false, `${reason} (expired)`);
        }
      }
      return result(true);
    } catch {
      return result(false, 'signet preflight unavailable');
    }
  }

  async list(tenantId: TenantId, vendor?: string): Promise<readonly VaultCredential[]> {
    return withTenant(tenantId, async (client) => {
      return this.listIn(client, vendor);
    });
  }

  async withOauthRefreshLock<T>(args: {
    readonly tenantId: TenantId;
    readonly vendor: string;
    readonly fn: (store: RefreshCredentialStore) => Promise<T>;
  }): Promise<T> {
    return withTenant(args.tenantId, async (client) => {
      // Transaction-scoped advisory lock: one refresh per tenant/vendor at a
      // time across all Fly machines. The transaction spans the provider
      // refresh call so a rotated refresh token cannot be raced by another
      // worker using the old value.
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `signet.oauth.refresh:${args.tenantId}:${args.vendor}`,
      ]);
      const store: RefreshCredentialStore = {
        get: async (tenantId, vendor, credentialKey) => {
          if (tenantId !== args.tenantId || vendor !== args.vendor) {
            throw new Error('withOauthRefreshLock store may only access its tenant/vendor');
          }
          return this.getIn(client, tenantId, vendor, credentialKey);
        },
        put: async (putArgs) => {
          if (putArgs.tenantId !== args.tenantId || putArgs.vendor !== args.vendor) {
            throw new Error('withOauthRefreshLock store may only write its tenant/vendor');
          }
          await this.putIn(client, putArgs);
        },
      };
      return args.fn(store);
    });
  }

  private async putIn(client: PoolClient, args: PutCredentialArgs): Promise<void> {
    const enc = encryptValue(args.value);
    await client.query(
      `INSERT INTO signet_vault_stub
          (tenant_id, vendor, credential_key, ciphertext, iv, auth_tag, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (tenant_id, vendor, credential_key) DO UPDATE
         SET ciphertext = EXCLUDED.ciphertext,
             iv = EXCLUDED.iv,
             auth_tag = EXCLUDED.auth_tag,
             expires_at = EXCLUDED.expires_at,
             updated_at = now()`,
      [
        args.tenantId,
        args.vendor,
        args.credentialKey,
        enc.ciphertext,
        enc.iv,
        enc.authTag,
        args.expiresAt ?? null,
      ],
    );
  }

  private async getIn(
    client: PoolClient,
    tenantId: TenantId,
    vendor: string,
    credentialKey: string,
  ): Promise<VaultCredential | null> {
    const result = await client.query<VaultRow>(
      `SELECT tenant_id, vendor, credential_key, ciphertext, iv, auth_tag, expires_at
         FROM signet_vault_stub
        WHERE vendor = $1 AND credential_key = $2`,
      [vendor, credentialKey],
    );
    const row = result.rows[0];
    if (!row) return null;
    if (row.tenant_id !== tenantId) {
      throw new Error('signet vault row tenant mismatch');
    }
    return rowToCredential(row);
  }

  private async deleteIn(client: PoolClient, vendor: string, credentialKey: string): Promise<void> {
    await client.query('DELETE FROM signet_vault_stub WHERE vendor = $1 AND credential_key = $2', [
      vendor,
      credentialKey,
    ]);
  }

  private async listIn(client: PoolClient, vendor?: string): Promise<readonly VaultCredential[]> {
    const result = vendor
      ? await client.query<VaultRow>(
          `SELECT tenant_id, vendor, credential_key, ciphertext, iv, auth_tag, expires_at
             FROM signet_vault_stub WHERE vendor = $1
           ORDER BY vendor, credential_key`,
          [vendor],
        )
      : await client.query<VaultRow>(
          `SELECT tenant_id, vendor, credential_key, ciphertext, iv, auth_tag, expires_at
             FROM signet_vault_stub
           ORDER BY vendor, credential_key`,
        );
    return result.rows.map(rowToCredential);
  }
}

let singleton: SignetStub | undefined;

export function getSignet(): SignetClient {
  if (!singleton) singleton = new SignetStub();
  return singleton;
}
