// GAP-F-005: events must be truly append-only for the application role.
//
// The documented hard rule "Application role has no UPDATE/DELETE on events"
// (CLAUDE.md, docs/build-plan.md) was previously enforced ONLY by the
// append-only triggers, which a table-owning role can DISABLE. The
// 20260613075422_events_revoke_update_delete migration removes UPDATE and
// DELETE at the grant level so the privilege is gone from the catalog,
// independent of triggers.
//
// This test is the load-bearing verification of that invariant: it asserts
// the privilege is actually revoked for the connected application role. It
// runs against a real Postgres connected as `reeve` (the NOBYPASSRLS app
// role) — never a mock.

import { afterAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../../../src/persistence/pool.js';

afterAll(async () => {
  await closePool();
});

describe('events append-only: application role grant', () => {
  it('the application role cannot UPDATE or DELETE events', async () => {
    const pool = getPool();
    const client = await pool.connect();
    try {
      const result = await client.query<{
        current_user: string;
        can_update: boolean;
        can_delete: boolean;
        can_insert: boolean;
        can_select: boolean;
      }>(
        `SELECT
           current_user,
           has_table_privilege(current_user, 'events', 'UPDATE') AS can_update,
           has_table_privilege(current_user, 'events', 'DELETE') AS can_delete,
           has_table_privilege(current_user, 'events', 'INSERT') AS can_insert,
           has_table_privilege(current_user, 'events', 'SELECT') AS can_select`,
      );
      const row = result.rows[0];
      expect(row).toBeDefined();
      // The append-only invariant: no UPDATE, no DELETE.
      expect(row?.can_update).toBe(false);
      expect(row?.can_delete).toBe(false);
      // But the role can still append (INSERT) and read (SELECT).
      expect(row?.can_insert).toBe(true);
      expect(row?.can_select).toBe(true);
    } finally {
      client.release();
    }
  });
});
