// Signed, expiring demo magic-link (plan 06, Phase 3).
//
// A demo link is a bearer capability scoped to one disposable demo tenant: an
// unguessable 256-bit token whose SHA-256 hash is stored on the factory_demos
// row (hash-only — the raw token is shown once, in the URL provisionDemo
// returns, and never persisted). Presenting the token proves possession;
// verification hashes the presented token and matches it against the stored
// hash, then checks expiry. This is exactly reeve's magic_links model.
//
// The token primitive is REIMPLEMENTED here (not imported from
// src/web/auth/tokens.ts) because factory/ may not runtime-import web/
// (.dependency-cruiser.cjs `factory-not-web`). It mirrors that module's shape
// verbatim: 32 random bytes base64url, sha256 hash, timing-safe compare.
//
// "signed" here means the unguessable-secret + hash-verified bearer model
// (matching reeve's magic links), not an HMAC-over-claims — the secret IS the
// signature, and only its hash is at rest.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { TenantId } from '../../domain/types.js';
import {
  type FactoryDemoRecord,
  findActiveDemoByTokenHash,
} from '../../persistence/factory-demos.js';

// 30-minute default TTL: long enough to click in and evaluate a demo, short
// enough that an abandoned link is reaped promptly.
export const DEFAULT_DEMO_LINK_TTL_MS = 30 * 60 * 1000;

// Generate a 256-bit random token, base64url for safe URL use. 32 bytes → a
// 43-char base64url string with no padding.
export function generateDemoToken(): string {
  return randomBytes(32).toString('base64url');
}

// SHA-256 of the token, 32 raw bytes — stored as BYTEA, never the raw token.
export function hashDemoToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

// Constant-time equality between a presented token's hash and the stored hash.
// timingSafeEqual requires equal-length buffers, always true for sha256 (32
// bytes). Pure — unit-tested without a DB.
export function demoTokenMatches(presented: string, expectedHash: Buffer): boolean {
  const presentedHash = hashDemoToken(presented);
  if (presentedHash.length !== expectedHash.length) return false;
  return timingSafeEqual(presentedHash, expectedHash);
}

function trimTrailingSlash(url: string): string {
  return url.endsWith('/') ? url.slice(0, -1) : url;
}

export interface MintDemoLinkArgs {
  // Public base URL of the demo instance (e.g. https://demo.reeve.tools).
  readonly baseUrl: string;
  readonly ownerTenantId: TenantId;
  readonly demoTenantRef: TenantId;
  readonly ttlMs?: number;
  // Injected clock (determinism / test control).
  readonly now?: Date;
}

export interface MintedDemoLink {
  // The raw token — shown ONCE (embedded in fullUrl); never persisted.
  readonly token: string;
  // sha256(token) — this is what the factory_demos row stores.
  readonly tokenHash: Buffer;
  // The token-FREE base URL persisted on the row (carries no secret).
  readonly url: string;
  // The one-time clickable URL (base + owner + token). Returned to the caller
  // once; NOT stored.
  readonly fullUrl: string;
  readonly expiresAt: Date;
}

// Mint a fresh signed, expiring link for a demo tenant. The caller stores
// tokenHash + url on the factory_demos row and returns fullUrl to the user once.
export function mintDemoLink(args: MintDemoLinkArgs): MintedDemoLink {
  const now = args.now ?? new Date();
  const token = generateDemoToken();
  const tokenHash = hashDemoToken(token);
  const base = trimTrailingSlash(args.baseUrl);
  // Path carries the (non-secret) demo tenant id for readability; the owner id
  // + token ride in the query string. The token is the only secret.
  const url = `${base}/factory/demo/${args.demoTenantRef}`;
  const params = new URLSearchParams({ owner: args.ownerTenantId, token });
  const fullUrl = `${url}?${params.toString()}`;
  const expiresAt = new Date(now.getTime() + (args.ttlMs ?? DEFAULT_DEMO_LINK_TTL_MS));
  return { token, tokenHash, url, fullUrl, expiresAt };
}

export interface VerifyDemoTokenArgs {
  // The owner tenant that requested the demo (from the link's `owner` param);
  // scopes the lookup to that owner's RLS context. A tenant id is not a secret
  // — the 256-bit token is; RLS scoping also prevents cross-owner enumeration.
  readonly ownerTenantId: TenantId;
  readonly token: string;
  readonly now?: Date;
}

export interface VerifiedDemoLink {
  readonly demo: FactoryDemoRecord;
  // The disposable demo tenant the link grants access to.
  readonly demoTenantRef: TenantId;
}

// Resolve a presented token to its demo tenant, or null if the token does not
// match a live demo (wrong/forged token, expired, torn down, or not yet
// active). Hashes the raw token in the factory layer, then asks persistence for
// an active, unexpired match — persistence never sees the raw token.
export async function verifyDemoToken(args: VerifyDemoTokenArgs): Promise<VerifiedDemoLink | null> {
  const now = args.now ?? new Date();
  const tokenHash = hashDemoToken(args.token);
  const demo = await findActiveDemoByTokenHash(args.ownerTenantId, tokenHash, now);
  if (!demo || demo.demoTenantRef === null) return null;
  return { demo, demoTenantRef: demo.demoTenantRef };
}
