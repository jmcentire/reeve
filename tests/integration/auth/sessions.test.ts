// Operator-session lifecycle: creation, validation, expiry, revocation.

import { afterAll, describe, expect, it } from 'vitest';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { createOperator } from '../../../src/persistence/operators.js';
import {
  createSession,
  revokeAllForOperator,
  revokeSession,
  validateSession,
} from '../../../src/persistence/sessions.js';
import {
  closeAllPools,
  createTestTenant,
  registerTestHooks,
} from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

const uniqueEmail = (label = 'test') =>
  `${label}-${Math.random().toString(36).slice(2, 10)}@example.invalid`;

async function makeOperator() {
  const tenant = await createTestTenant();
  const operator = await createOperator(tenant.id, {
    email: uniqueEmail(),
    displayName: 'Test Operator',
    status: 'active',
  });
  return { tenant, operator };
}

describe('session creation and validation', () => {
  it('a freshly-created session validates with the issued token', async () => {
    const { tenant, operator } = await makeOperator();
    const created = await createSession({
      operatorId: operator.id,
      tenantId: tenant.id,
      ipAddress: '127.0.0.1',
      userAgent: 'test-agent/1.0',
    });
    const session = await validateSession(created.token);
    expect(session).not.toBeNull();
    expect(session?.operatorId).toBe(operator.id);
    expect(session?.tenantId).toBe(tenant.id);
    expect(session?.id).toBe(created.sessionId);
  });

  it('returns null for an unknown token', async () => {
    const fake = 'X'.repeat(43);
    expect(await validateSession(fake)).toBeNull();
  });

  it('returns null after the session is explicitly revoked', async () => {
    const { tenant, operator } = await makeOperator();
    const created = await createSession({ operatorId: operator.id, tenantId: tenant.id });
    expect(await validateSession(created.token)).not.toBeNull();
    await revokeSession(created.sessionId, 'logout');
    expect(await validateSession(created.token)).toBeNull();
  });

  it('revokeAllForOperator invalidates every active session for the operator', async () => {
    const { tenant, operator } = await makeOperator();
    const a = await createSession({ operatorId: operator.id, tenantId: tenant.id });
    const b = await createSession({ operatorId: operator.id, tenantId: tenant.id });

    expect(await validateSession(a.token)).not.toBeNull();
    expect(await validateSession(b.token)).not.toBeNull();

    await revokeAllForOperator(operator.id, 'security_event');

    expect(await validateSession(a.token)).toBeNull();
    expect(await validateSession(b.token)).toBeNull();
  });

  it('returns null after absolute expiry', async () => {
    const { tenant, operator } = await makeOperator();
    const created = await createSession({
      operatorId: operator.id,
      tenantId: tenant.id,
      absoluteTtlMs: 1, // already expired
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(await validateSession(created.token)).toBeNull();
  });

  it('updates last_seen_at on each successful validation', async () => {
    const { tenant, operator } = await makeOperator();
    const created = await createSession({ operatorId: operator.id, tenantId: tenant.id });
    const first = await validateSession(created.token);
    await new Promise((r) => setTimeout(r, 30));
    const second = await validateSession(created.token);
    expect(second?.lastSeenAt.getTime()).toBeGreaterThan(first?.lastSeenAt.getTime() ?? 0);
  });
});
