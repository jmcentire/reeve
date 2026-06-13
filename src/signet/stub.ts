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
import { loadEnv } from '../config/env.js';
import type { TenantId } from '../domain/types.js';
import { tenantId as toTenantId } from '../domain/types.js';
import { withTenant } from '../persistence/tenant-context.js';
import { capabilityForActionType } from './capabilities.js';
import type {
  PreflightArgs,
  PutCredentialArgs,
  SignetClient,
  SignetPreflight,
  VaultCredential,
} from './interface.js';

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

class SignetStub implements SignetClient {
  async put(args: PutCredentialArgs): Promise<void> {
    const enc = encryptValue(args.value);
    await withTenant(args.tenantId, async (client) => {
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
    });
  }

  async get(
    tenantId: TenantId,
    vendor: string,
    credentialKey: string,
  ): Promise<VaultCredential | null> {
    return withTenant(tenantId, async (client) => {
      const result = await client.query<VaultRow>(
        `SELECT tenant_id, vendor, credential_key, ciphertext, iv, auth_tag, expires_at
           FROM signet_vault_stub
          WHERE vendor = $1 AND credential_key = $2`,
        [vendor, credentialKey],
      );
      const row = result.rows[0];
      return row ? rowToCredential(row) : null;
    });
  }

  async delete(tenantId: TenantId, vendor: string, credentialKey: string): Promise<void> {
    await withTenant(tenantId, async (client) => {
      await client.query(
        'DELETE FROM signet_vault_stub WHERE vendor = $1 AND credential_key = $2',
        [vendor, credentialKey],
      );
    });
  }

  // Capability hard-gate. FAIL-CLOSED: any error resolving the
  // requirement (DB blip, decryption failure, anything) returns
  // allowed:false so a transient fault never silently waves an external
  // action through. Actions with no external side effect resolve to
  // allowed without a vault read.
  async preflight(args: PreflightArgs): Promise<SignetPreflight> {
    try {
      const requirement = capabilityForActionType(args.actionType);
      if (!requirement) {
        return { allowed: true };
      }
      const cred = await this.get(args.tenantId, requirement.vendor, requirement.credentialKey);
      const reason = `missing capability: ${requirement.vendor}/${requirement.credentialKey}`;
      if (!cred) {
        return { allowed: false, reason };
      }
      // Expired credentials are treated as absent — the capability is
      // not currently usable — unless the send path refreshes the
      // credential on use (OAuth access tokens), in which case an
      // expired-but-present row is still a satisfied capability.
      const expired = cred.expiresAt !== null && cred.expiresAt.getTime() <= Date.now();
      if (expired && requirement.expiryRecoverable !== true) {
        return { allowed: false, reason: `${reason} (expired)` };
      }
      return { allowed: true };
    } catch {
      return { allowed: false, reason: 'signet preflight unavailable' };
    }
  }

  async list(tenantId: TenantId, vendor?: string): Promise<readonly VaultCredential[]> {
    return withTenant(tenantId, async (client) => {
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
    });
  }
}

let singleton: SignetStub | undefined;

export function getSignet(): SignetClient {
  if (!singleton) singleton = new SignetStub();
  return singleton;
}
