// Operator-facing customers list + profile + compliance gateway. Routes:
//
//   GET  /operator/customers                — scannable roster of the tenant's
//                                            customers, each linking to a profile
//   GET  /operator/customers/:id           — profile page with delete +
//                                            export buttons
//   GET  /operator/customers/:id/export    — JSON dump (SAR)
//   POST /operator/customers/:id/delete    — comprehensive delete +
//                                            R2 sweep
//
// All routes are owner-only (RESTRICTED_OP: PII view + export + delete) and
// tenant-scoped via RLS. VIEWING the list + a profile needs no object storage;
// only export/delete enumerate R2, so those degrade gracefully (a clear
// "not configured" message, never a 404) when storage is absent. The full
// customer profile UX lands in a later sprint.

import { Hono } from 'hono';
import type { FC } from 'hono/jsx';
import type { CustomerId, OperatorRole, TenantId } from '../../domain/types.js';
import { customerId as toCustomerId } from '../../domain/types.js';
import { isUuid } from '../../domain/uuid.js';
import { logger } from '../../observability/logger.js';
import { deleteCustomerData, exportCustomerData } from '../../persistence/customer-compliance.js';
import { type CustomerListItem, listCustomerSummaries } from '../../persistence/customers.js';
import { withTenant } from '../../persistence/tenant-context.js';
import type { ObjectStorage } from '../../storage/r2.js';
import { requireRole } from '../auth/middleware.js';
import { EmptyState, Page, Table } from '../design/components/index.js';
import { Shell } from '../design/shell.js';
import { OperatorHeader } from './page-chrome.js';

export interface CustomerRoutesArgs {
  // Object storage for the export/delete R2 sweep. Optional: when absent, the
  // list + profile still mount (viewing needs no storage) and export/delete
  // return a clear "not configured" response instead of 404.
  readonly storage?: ObjectStorage;
}

export function customerRoutes(args: CustomerRoutesArgs = {}): Hono {
  const app = new Hono();
  const complianceEnabled = args.storage !== undefined;

  // Owner-only roster. No object storage required — viewing is pure read.
  app.get('/operator/customers', async (c) => {
    const auth = requireRole(c, ['owner']);
    if (auth instanceof Response) return auth;
    const customers = await listCustomerSummaries(auth.tenantId);
    return c.html(
      <CustomersListPage
        customers={customers}
        operatorName={auth.operator.displayName}
        operatorRole={auth.operator.role}
      />,
    );
  });

  app.get('/operator/customers/:id', async (c) => {
    // Owner-only compliance gateway (RESTRICTED_OP: PII export + delete).
    const auth = requireRole(c, ['owner']);
    if (auth instanceof Response) return auth;
    const raw = c.req.param('id');
    if (!isUuid(raw)) return c.html(<NotFoundPage />, 404);
    const id = toCustomerId(raw);
    const summary = await loadCustomerSummary(auth.tenantId, id);
    if (!summary) return c.html(<NotFoundPage />, 404);
    return c.html(
      <CustomerProfilePage
        summary={summary}
        operatorName={auth.operator.displayName}
        operatorRole={auth.operator.role}
        complianceEnabled={complianceEnabled}
      />,
    );
  });

  app.get('/operator/customers/:id/export', async (c) => {
    // Owner-only compliance gateway (RESTRICTED_OP: PII export + delete).
    const auth = requireRole(c, ['owner']);
    if (auth instanceof Response) return auth;
    const raw = c.req.param('id');
    if (!isUuid(raw)) return c.json({ error: 'customer not found' }, 404);
    const storage = args.storage;
    if (!storage) {
      // No R2 configured: the SAR dump enumerates R2 recordings, so it would
      // be incomplete. Fail with a clear, non-404 signal.
      return c.json({ error: 'Attachment export is not configured for this deployment.' }, 501);
    }
    const id = toCustomerId(raw);
    const dump = await exportCustomerData({
      tenantId: auth.tenantId,
      customerId: id,
      storage,
    });
    if (!dump) return c.json({ error: 'customer not found' }, 404);
    return c.json(dump, 200, {
      'content-disposition': `attachment; filename="customer-${id}.json"`,
    });
  });

  app.post('/operator/customers/:id/delete', async (c) => {
    // Owner-only compliance gateway (RESTRICTED_OP: PII export + delete).
    const auth = requireRole(c, ['owner']);
    if (auth instanceof Response) return auth;
    const raw = c.req.param('id');
    if (!isUuid(raw)) return c.html(<ErrorFragment message="Customer not found." />, 404);
    const storage = args.storage;
    if (!storage) {
      // No R2 configured: the delete sweeps R2 recordings, so it would be
      // partial. Refuse cleanly rather than half-deleting.
      return c.html(
        <ErrorFragment message="Customer delete is not configured for this deployment (object storage is unavailable)." />,
        501,
      );
    }
    const id = toCustomerId(raw);
    try {
      const result = await deleteCustomerData({
        tenantId: auth.tenantId,
        customerId: id,
        storage,
        operatorId: auth.operator.id,
      });
      logger.warn(
        {
          tenantId: auth.tenantId,
          operatorId: auth.operator.id,
          customerIds: result.customerIdsDeleted,
          recordingsDeleted: result.recordingsDeleted.length,
          recordingDeleteErrors: result.recordingDeleteErrors.length,
        },
        'compliance gateway: customer data deleted',
      );
      return c.html(<DeletedConfirmationCard result={result} />);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error(
        { tenantId: auth.tenantId, customerId: id, err: msg },
        'compliance gateway: delete failed',
      );
      // Generic message back to the operator — the underlying error
      // can leak schema or constraint names, which we keep in logs only.
      return c.html(<ErrorFragment message="Delete failed. See server logs for details." />, 500);
    }
  });

  return app;
}

interface CustomerSummary {
  readonly id: CustomerId;
  readonly displayName: string | null;
  readonly status: string;
  readonly mergedIntoId: CustomerId | null;
  readonly emails: readonly string[];
  readonly phones: readonly string[];
  readonly messageCount: number;
  readonly voiceCallCount: number;
}

async function loadCustomerSummary(
  tenantId: TenantId,
  customerId: CustomerId,
): Promise<CustomerSummary | null> {
  return withTenant(tenantId, async (client) => {
    const cust = await client.query<{
      id: string;
      display_name: string | null;
      status: string;
      merged_into_id: string | null;
    }>(
      `SELECT id, display_name, status, merged_into_id
         FROM customers WHERE id = $1`,
      [customerId],
    );
    const row = cust.rows[0];
    if (!row) return null;

    const emails = await client.query<{ email: string }>(
      'SELECT email::text AS email FROM customer_emails WHERE customer_id = $1 ORDER BY created_at',
      [customerId],
    );
    const phones = await client.query<{ phone_e164: string }>(
      'SELECT phone_e164 FROM customer_phones WHERE customer_id = $1 ORDER BY created_at',
      [customerId],
    );
    const msgCount = await client.query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM messages WHERE customer_id = $1',
      [customerId],
    );
    const voiceCount = await client.query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM voice_calls WHERE customer_id = $1',
      [customerId],
    );
    return {
      id: toCustomerId(row.id),
      displayName: row.display_name,
      status: row.status,
      mergedIntoId: row.merged_into_id ? toCustomerId(row.merged_into_id) : null,
      emails: emails.rows.map((r) => r.email),
      phones: phones.rows.map((r) => r.phone_e164),
      messageCount: Number(msgCount.rows[0]?.count ?? '0'),
      voiceCallCount: Number(voiceCount.rows[0]?.count ?? '0'),
    };
  });
}

export const CustomerProfilePage: FC<{
  summary: CustomerSummary;
  operatorName: string;
  operatorRole: OperatorRole;
  /** Whether object storage is configured — gates the export/delete controls. */
  complianceEnabled: boolean;
}> = ({ summary, operatorName, operatorRole, complianceEnabled }) => (
  <Shell
    title={`${summary.displayName ?? 'Customer'} · Reeve`}
    htmx="2.0.3"
    bodyClass="bg-stone-50 text-stone-900 antialiased"
  >
    <OperatorHeader
      title={summary.displayName ?? 'Customer'}
      operatorName={operatorName}
      role={operatorRole}
      backHref="/operator/customers"
      backLabel="Customers"
    />
    <main class="mx-auto max-w-3xl px-4 py-8">
      <div class="rounded-lg border border-stone-200 bg-white p-4">
        <h2 class="text-sm font-semibold uppercase tracking-wide text-stone-500">Identity</h2>
        <dl class="mt-2 grid grid-cols-3 gap-2 text-sm">
          <dt class="text-stone-500">ID</dt>
          <dd class="col-span-2 font-mono text-xs">{summary.id}</dd>
          <dt class="text-stone-500">Status</dt>
          <dd class="col-span-2">{summary.status}</dd>
          {summary.mergedIntoId ? (
            <>
              <dt class="text-stone-500">Merged into</dt>
              <dd class="col-span-2 font-mono text-xs">{summary.mergedIntoId}</dd>
            </>
          ) : null}
          <dt class="text-stone-500">Emails</dt>
          <dd class="col-span-2">
            {summary.emails.length === 0 ? '—' : summary.emails.join(', ')}
          </dd>
          <dt class="text-stone-500">Phones</dt>
          <dd class="col-span-2">
            {summary.phones.length === 0 ? '—' : summary.phones.join(', ')}
          </dd>
          <dt class="text-stone-500">Messages</dt>
          <dd class="col-span-2">{summary.messageCount}</dd>
          <dt class="text-stone-500">Voicemails</dt>
          <dd class="col-span-2">{summary.voiceCallCount}</dd>
        </dl>
      </div>
      {complianceEnabled ? (
        <section class="mt-6 rounded-lg border border-stone-200 bg-white p-4">
          <h2 class="text-sm font-semibold uppercase tracking-wide text-stone-500">
            Compliance gateway
          </h2>
          <p class="mt-1 text-sm text-stone-600">
            Use these when a customer requests their data or asks to be deleted. Both follow the
            customer's merged-into chain so aliases are handled in one click.
          </p>
          <div class="mt-3 flex gap-3">
            <a
              href={`/operator/customers/${summary.id}/export`}
              class="rounded-md bg-stone-800 px-3 py-1.5 text-sm font-medium text-white hover:bg-stone-700"
            >
              Export data (JSON)
            </a>
            <button
              type="button"
              hx-post={`/operator/customers/${summary.id}/delete`}
              hx-confirm="This permanently deletes everything reeve has on this customer (and any merged aliases). Continue?"
              hx-target="#delete-result"
              hx-swap="innerHTML"
              class="rounded-md bg-red-700 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-600"
            >
              Delete customer data
            </button>
          </div>
          <div id="delete-result" class="mt-3" />
        </section>
      ) : (
        <section class="mt-6 rounded-lg border border-stone-200 bg-white p-4">
          <h2 class="text-sm font-semibold uppercase tracking-wide text-stone-500">
            Compliance gateway
          </h2>
          <p class="mt-1 text-sm text-stone-600">
            Data export and delete are not configured for this deployment (object storage is
            unavailable). Ask an administrator to configure R2 to enable them.
          </p>
        </section>
      )}
    </main>
  </Shell>
);

// The customers roster: a scannable table (name → profile, primary contact,
// last activity, status). Composed from the Dispatch primitives — utility-free.
export const CustomersListPage: FC<{
  customers: readonly CustomerListItem[];
  operatorName: string;
  operatorRole: OperatorRole;
}> = ({ customers, operatorName, operatorRole }) => (
  <Shell title="Customers · Reeve" htmx={false}>
    <OperatorHeader title="Customers" operatorName={operatorName} role={operatorRole} />
    <Page>
      {customers.length === 0 ? (
        <EmptyState
          title="No customers yet."
          description="Customers appear here as they reach out — by email, text, or a booking. Open one to see their history or handle a data request."
        />
      ) : (
        <Table
          caption={`${customers.length} customer${customers.length === 1 ? '' : 's'}.`}
          columns={[
            { key: 'name', label: 'Name' },
            { key: 'contact', label: 'Contact' },
            { key: 'activity', label: 'Last activity' },
            { key: 'status', label: 'Status' },
          ]}
          rows={customers.map((cust) => ({
            key: cust.id,
            cells: {
              name: (
                <a href={`/operator/customers/${cust.id}`}>
                  {cust.displayName ?? 'Unnamed customer'}
                </a>
              ),
              contact: cust.primaryContact ?? '—',
              activity: formatListDate(cust.lastActivityAt ?? cust.createdAt),
              status: cust.status,
            },
          }))}
        />
      )}
    </Page>
  </Shell>
);

/** `2026-06-30` — a plain date for the roster's last-activity column. */
function formatListDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

const DeletedConfirmationCard: FC<{
  result: {
    customerIdsDeleted: readonly CustomerId[];
    recordingsDeleted: readonly string[];
    recordingDeleteErrors: readonly { key: string; error: string }[];
  };
}> = ({ result }) => {
  const failed = result.recordingDeleteErrors.length;
  return (
    <div
      class={`rounded-md border p-3 text-sm ${
        failed === 0
          ? 'border-emerald-300 bg-emerald-50 text-emerald-900'
          : 'border-amber-300 bg-amber-50 text-amber-900'
      }`}
    >
      Deleted {result.customerIdsDeleted.length} customer record
      {result.customerIdsDeleted.length === 1 ? '' : 's'} (canonical + aliases) and{' '}
      {result.recordingsDeleted.length} recording
      {result.recordingsDeleted.length === 1 ? '' : 's'}.
      {failed > 0 ? (
        <div class="mt-1">
          {failed} recording{failed === 1 ? '' : 's'} could not be removed from storage; the keys
          are preserved on the audit event for re-sweep.
        </div>
      ) : null}
    </div>
  );
};

const NotFoundPage: FC = () => (
  <html lang="en">
    <body>
      <p>Customer not found.</p>
    </body>
  </html>
);

const ErrorFragment: FC<{ message: string }> = ({ message }) => (
  <div class="rounded-md border border-red-300 bg-red-50 p-3 text-sm text-red-900">
    Error: {message}
  </div>
);
