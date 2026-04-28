// Resources are who/what is being scheduled. Minimal CRUD for Sprint 1
// integration tests; full lifecycle (operator linkage, multi-resource
// capacity rules) lands in Sprint 5+ as scheduling features arrive.

import type { TenantId } from '../domain/types.js';
import { withTenant } from './tenant-context.js';

export interface Resource {
  readonly id: string;
  readonly tenantId: TenantId;
  readonly name: string;
  readonly kind: 'person' | 'vehicle' | 'asset' | 'other';
}

interface ResourceRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly name: string;
  readonly kind: Resource['kind'];
}

export async function createResource(
  tenantId: TenantId,
  name: string,
  kind: Resource['kind'] = 'person',
): Promise<Resource> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<ResourceRow>(
      `INSERT INTO resources (tenant_id, name, kind)
       VALUES ($1, $2, $3)
       RETURNING id, tenant_id, name, kind`,
      [tenantId, name, kind],
    );
    const row = result.rows[0];
    if (!row) throw new Error('insert resource returned no row');
    return { id: row.id, tenantId: row.tenant_id as TenantId, name: row.name, kind: row.kind };
  });
}
