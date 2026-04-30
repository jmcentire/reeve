// Integration tests for the multi-user operator schema: role,
// skill_profile, invited_by/at, joined_at, plus the
// operators_one_owner_per_tenant unique index.

import { afterAll, describe, expect, it } from 'vitest';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { createOperator, listActiveOperatorsByRole } from '../../../src/persistence/operators.js';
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

const uniqueEmail = (label = 'role') =>
  `${label}-${Math.random().toString(36).slice(2, 10)}@example.invalid`;

describe('operator role and skill_profile persistence', () => {
  it('defaults role=owner and skillProfile=null when not specified', async () => {
    const tenant = await createTestTenant();
    const op = await createOperator(tenant.id, {
      email: uniqueEmail('default'),
      displayName: 'Default',
      status: 'active',
    });
    expect(op.role).toBe('owner');
    expect(op.skillProfile).toBeNull();
    expect(op.invitedBy).toBeNull();
    expect(op.invitedAt).toBeNull();
  });

  it('round-trips a journeyman with a full skill profile', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: uniqueEmail('owner'),
      displayName: 'Owner',
      status: 'active',
    });
    const invitedAt = new Date('2026-04-01T00:00:00Z');
    const joinedAt = new Date('2026-04-02T00:00:00Z');
    const tech = await createOperator(tenant.id, {
      email: uniqueEmail('tech'),
      displayName: 'Tech',
      status: 'active',
      role: 'journeyman',
      skillProfile: {
        certifications: ['master_plumber_OR'],
        jobCategories: ['drain', 'water_heater'],
        dailyCapacityHours: 8,
        preferredWindows: [{ start: '08:00', end: '17:00' }],
        serviceRadiusMiles: 25,
      },
      invitedBy: owner.id,
      invitedAt,
      joinedAt,
    });
    expect(tech.role).toBe('journeyman');
    expect(tech.skillProfile?.certifications).toEqual(['master_plumber_OR']);
    expect(tech.skillProfile?.jobCategories).toEqual(['drain', 'water_heater']);
    expect(tech.skillProfile?.dailyCapacityHours).toBe(8);
    expect(tech.skillProfile?.serviceRadiusMiles).toBe(25);
    expect(tech.invitedBy).toBe(owner.id);
    expect(tech.invitedAt?.toISOString()).toBe(invitedAt.toISOString());
    expect(tech.joinedAt?.toISOString()).toBe(joinedAt.toISOString());
  });

  it('rejects a second owner on the same tenant', async () => {
    const tenant = await createTestTenant();
    await createOperator(tenant.id, {
      email: uniqueEmail('first-owner'),
      displayName: 'First Owner',
      status: 'active',
    });
    await expect(
      createOperator(tenant.id, {
        email: uniqueEmail('second-owner'),
        displayName: 'Second Owner',
        status: 'active',
        role: 'owner',
      }),
    ).rejects.toThrow();
  });

  it('allows multiple non-owner operators on the same tenant', async () => {
    const tenant = await createTestTenant();
    await createOperator(tenant.id, {
      email: uniqueEmail('owner'),
      displayName: 'Owner',
      status: 'active',
    });
    const a = await createOperator(tenant.id, {
      email: uniqueEmail('app'),
      displayName: 'Apprentice',
      status: 'active',
      role: 'apprentice',
    });
    const b = await createOperator(tenant.id, {
      email: uniqueEmail('book'),
      displayName: 'Bookkeeper',
      status: 'active',
      role: 'bookkeeper',
    });
    expect(a.role).toBe('apprentice');
    expect(b.role).toBe('bookkeeper');
  });

  it('rejects an unknown role value via the CHECK constraint', async () => {
    const tenant = await createTestTenant();
    await expect(
      createOperator(tenant.id, {
        email: uniqueEmail('bad'),
        displayName: 'Bad',
        status: 'active',
        // biome-ignore lint/suspicious/noExplicitAny: testing a runtime CHECK
        role: 'apprentice_master' as any,
      }),
    ).rejects.toThrow();
  });
});

describe('listActiveOperatorsByRole', () => {
  it('returns only operators in the requested roles', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: uniqueEmail('owner'),
      displayName: 'Owner',
      status: 'active',
    });
    const tech = await createOperator(tenant.id, {
      email: uniqueEmail('tech'),
      displayName: 'Tech',
      status: 'active',
      role: 'journeyman',
    });
    const book = await createOperator(tenant.id, {
      email: uniqueEmail('book'),
      displayName: 'Book',
      status: 'active',
      role: 'bookkeeper',
    });

    const technicians = await listActiveOperatorsByRole(tenant.id, [
      'owner',
      'journeyman',
      'apprentice',
    ]);
    const technicianIds = technicians.map((o) => o.id);
    expect(technicianIds).toContain(owner.id);
    expect(technicianIds).toContain(tech.id);
    expect(technicianIds).not.toContain(book.id);

    const financial = await listActiveOperatorsByRole(tenant.id, ['bookkeeper']);
    expect(financial.map((o) => o.id)).toEqual([book.id]);
  });

  it('returns an empty list when given no roles', async () => {
    const tenant = await createTestTenant();
    await createOperator(tenant.id, {
      email: uniqueEmail('owner'),
      displayName: 'Owner',
      status: 'active',
    });
    expect(await listActiveOperatorsByRole(tenant.id, [])).toEqual([]);
  });
});
