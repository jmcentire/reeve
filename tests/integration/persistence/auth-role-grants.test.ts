import { afterAll, describe, expect, it } from 'vitest';
import { closeAuthPool, getAuthPool } from '../../../src/persistence/auth-pool.js';
import { REEVE_AUTH_TABLE_GRANTS } from '../../../src/persistence/auth-role-grants.js';
import { withPrivilegedClient } from '../_helpers/db-test-fixtures.js';

afterAll(async () => {
  await closeAuthPool();
});

describe('reeve_auth least-privilege grant catalog', () => {
  it('integration/e2e auth pool connects as reeve_auth, not the test superuser', async () => {
    const result = await getAuthPool().query<{
      current_user: string;
      session_user: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
    }>(
      `SELECT current_user,
              session_user,
              r.rolsuper,
              r.rolbypassrls
         FROM pg_roles r
        WHERE r.rolname = current_user`,
    );
    expect(result.rows[0]).toEqual({
      current_user: 'reeve_auth',
      session_user: 'reeve_auth',
      rolsuper: false,
      rolbypassrls: true,
    });
  });

  it('has only the catalogued table-level privileges', async () => {
    const expected = REEVE_AUTH_TABLE_GRANTS.flatMap((grant) =>
      grant.privileges.map((privilege) => ({
        table_name: grant.table,
        privilege_type: privilege,
      })),
    ).sort((a, b) =>
      `${a.table_name}:${a.privilege_type}`.localeCompare(`${b.table_name}:${b.privilege_type}`),
    );

    const actual = await withPrivilegedClient(async (client) => {
      const result = await client.query<{
        table_name: string;
        privilege_type: string;
      }>(
        `SELECT table_name, privilege_type
           FROM information_schema.role_table_grants
          WHERE grantee = 'reeve_auth'
            AND table_schema = 'public'
          ORDER BY table_name, privilege_type`,
      );
      return result.rows.sort((a, b) =>
        `${a.table_name}:${a.privilege_type}`.localeCompare(`${b.table_name}:${b.privilege_type}`),
      );
    });

    expect(actual).toEqual(expected);
  });

  it('has only the catalogued column-level UPDATE grants', async () => {
    const expected = REEVE_AUTH_TABLE_GRANTS.flatMap((grant) =>
      (grant.updateColumns ?? []).map((column_name) => ({
        table_name: grant.table,
        column_name,
        privilege_type: 'UPDATE',
      })),
    ).sort((a, b) =>
      `${a.table_name}:${a.column_name}`.localeCompare(`${b.table_name}:${b.column_name}`),
    );

    const actual = await withPrivilegedClient(async (client) => {
      const result = await client.query<{
        table_name: string;
        column_name: string;
        privilege_type: string;
      }>(
        `SELECT table_name, column_name, privilege_type
           FROM information_schema.role_column_grants
          WHERE grantee = 'reeve_auth'
            AND table_schema = 'public'
            AND privilege_type = 'UPDATE'
          ORDER BY table_name, column_name`,
      );
      return result.rows.sort((a, b) =>
        `${a.table_name}:${a.column_name}`.localeCompare(`${b.table_name}:${b.column_name}`),
      );
    });

    expect(actual).toEqual(expected);
  });

  it('has schema USAGE but not schema CREATE', async () => {
    const privileges = await withPrivilegedClient(async (client) => {
      const result = await client.query<{ usage: boolean; create: boolean }>(
        `SELECT
           has_schema_privilege('reeve_auth', 'public', 'USAGE') AS usage,
           has_schema_privilege('reeve_auth', 'public', 'CREATE') AS create`,
      );
      return result.rows[0];
    });
    expect(privileges).toEqual({ usage: true, create: false });
  });
});
