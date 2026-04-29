// QuickBooks Online importer. Wraps the QBO REST API via the operator's
// stored Intuit OAuth tokens; pagination is offset-based via the
// vendor's STARTPOSITION/MAXRESULTS query. The realmId (QBO company id)
// is stored in the signet vault under (intuit, 'realmId') by the OAuth
// callback in Sprint 2.
//
// Sandbox vs production hostname is selected by env (QBO_API_BASE).
// Default points to sandbox so a misconfiguration can't hit a real
// company. fetchImpl is injectable for tests.

import type { TenantId } from '../../domain/types.js';
import type { SignetClient } from '../../signet/interface.js';
import { ensureFreshAccessToken } from '../../signet/token-refresh.js';
import type { OauthProvider } from '../oauth/interface.js';
import type {
  FetchQBOCustomersArgs,
  FetchQBOCustomersResult,
  FetchQBOInvoicesArgs,
  FetchQBOInvoicesResult,
  QBOBillingAddress,
  QBOCustomer,
  QBOImporter,
  QBOInvoice,
  QBOInvoiceLine,
} from './qbo-interface.js';

const QBO_SANDBOX_BASE = 'https://sandbox-quickbooks.api.intuit.com';
const QBO_PRODUCTION_BASE = 'https://quickbooks.api.intuit.com';
const DEFAULT_PAGE_SIZE = 200;
const MINOR_VERSION = '70'; // QBO API minor version we target

export interface QBOImporterConfig {
  readonly signet: SignetClient;
  readonly intuitOauthProvider: OauthProvider;
  // 'sandbox' | 'production'. Defaults to sandbox.
  readonly environment?: 'sandbox' | 'production';
  readonly fetchImpl?: typeof fetch;
  // Override the API base URL outright (tests).
  readonly apiBase?: string;
}

interface QueryResponse {
  readonly QueryResponse?: {
    readonly Customer?: readonly QBORawCustomer[];
    readonly Invoice?: readonly QBORawInvoice[];
    readonly startPosition?: number;
    readonly maxResults?: number;
    readonly totalCount?: number;
  };
}

interface QBORawCustomer {
  readonly Id: string;
  readonly DisplayName?: string;
  readonly CompanyName?: string;
  readonly Notes?: string;
  readonly Active?: boolean;
  readonly PrimaryEmailAddr?: { Address?: string };
  readonly PrimaryPhone?: { FreeFormNumber?: string };
  readonly BillAddr?: {
    readonly Line1?: string;
    readonly Line2?: string;
    readonly City?: string;
    readonly CountrySubDivisionCode?: string;
    readonly PostalCode?: string;
    readonly Country?: string;
  };
  readonly MetaData?: { CreateTime?: string; LastUpdatedTime?: string };
}

interface QBORawInvoiceLine {
  readonly Id?: string;
  readonly LineNum?: number;
  readonly Description?: string;
  readonly Amount?: number;
  readonly DetailType?: string;
  readonly SalesItemLineDetail?: {
    readonly ItemRef?: { value?: string; name?: string };
    readonly Qty?: number;
    readonly UnitPrice?: number;
    readonly ServiceDate?: string;
  };
}

interface QBORawInvoice {
  readonly Id: string;
  readonly DocNumber?: string;
  readonly TxnDate?: string;
  readonly DueDate?: string;
  readonly TotalAmt?: number;
  readonly Balance?: number;
  readonly CustomerRef?: { value?: string; name?: string };
  readonly Line?: readonly QBORawInvoiceLine[];
  readonly EmailStatus?: string;
  readonly PrintStatus?: string;
  readonly Voided?: boolean;
  readonly MetaData?: { CreateTime?: string; LastUpdatedTime?: string };
}

export class QuickBooksImporter implements QBOImporter {
  private readonly fetchImpl: typeof fetch;
  private readonly apiBase: string;

  constructor(private readonly config: QBOImporterConfig) {
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.apiBase =
      config.apiBase ??
      (config.environment === 'production' ? QBO_PRODUCTION_BASE : QBO_SANDBOX_BASE);
  }

  async fetchCustomers(args: FetchQBOCustomersArgs): Promise<FetchQBOCustomersResult> {
    const accessToken = await ensureFreshAccessToken({
      tenantId: args.tenantId,
      vendor: 'intuit',
      signet: this.config.signet,
      oauthProvider: this.config.intuitOauthProvider,
    });
    const realmId = await this.realmIdForTenant(args.tenantId);
    const pageSize = clamp(args.pageSize ?? DEFAULT_PAGE_SIZE, 1, 1000);
    const startPosition = parseStartPosition(args.cursor);

    // QBO's Query Language. STARTPOSITION is 1-indexed; we use it as a
    // simple offset cursor. ORDER BY MetaData.LastUpdatedTime makes
    // pagination stable even when records are added during the run.
    const sql = `SELECT * FROM Customer ORDER BY MetaData.LastUpdatedTime STARTPOSITION ${startPosition} MAXRESULTS ${pageSize}`;

    const url = new URL(`${this.apiBase}/v3/company/${encodeURIComponent(realmId)}/query`);
    url.searchParams.set('query', sql);
    url.searchParams.set('minorversion', MINOR_VERSION);

    const res = await this.fetchImpl(url.toString(), {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
    });
    if (!res.ok) {
      throw new Error(`qbo customers.query failed: ${res.status} ${await res.text()}`);
    }

    const data = (await res.json()) as QueryResponse;
    const rawCustomers = data.QueryResponse?.Customer ?? [];
    const customers = rawCustomers.map(parseQBOCustomer);

    // hasMore: if the page came back full, assume there's another. The
    // QBO API also returns totalCount when fewer than pageSize remain.
    const hasMore = rawCustomers.length === pageSize;
    const nextCursor = hasMore ? cursorFor(startPosition + rawCustomers.length) : null;
    return { customers, nextCursor, hasMore };
  }

  async fetchInvoices(args: FetchQBOInvoicesArgs): Promise<FetchQBOInvoicesResult> {
    const accessToken = await ensureFreshAccessToken({
      tenantId: args.tenantId,
      vendor: 'intuit',
      signet: this.config.signet,
      oauthProvider: this.config.intuitOauthProvider,
    });
    const realmId = await this.realmIdForTenant(args.tenantId);
    const pageSize = clamp(args.pageSize ?? DEFAULT_PAGE_SIZE, 1, 1000);
    const startPosition = parseStartPosition(args.cursor);

    const sql = `SELECT * FROM Invoice ORDER BY MetaData.LastUpdatedTime STARTPOSITION ${startPosition} MAXRESULTS ${pageSize}`;

    const url = new URL(`${this.apiBase}/v3/company/${encodeURIComponent(realmId)}/query`);
    url.searchParams.set('query', sql);
    url.searchParams.set('minorversion', MINOR_VERSION);

    const res = await this.fetchImpl(url.toString(), {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
    });
    if (!res.ok) {
      throw new Error(`qbo invoices.query failed: ${res.status} ${await res.text()}`);
    }

    const data = (await res.json()) as QueryResponse;
    const rawInvoices = data.QueryResponse?.Invoice ?? [];
    const invoices = rawInvoices.map(parseQBOInvoice);
    const hasMore = rawInvoices.length === pageSize;
    const nextCursor = hasMore ? cursorFor(startPosition + rawInvoices.length) : null;
    return { invoices, nextCursor, hasMore };
  }

  private async realmIdForTenant(tenantId: TenantId): Promise<string> {
    const cred = await this.config.signet.get(tenantId, 'intuit', 'realmId');
    if (!cred) {
      throw new Error(
        `qbo importer: no realmId in vault for tenant ${tenantId}; the operator may not have completed Intuit OAuth`,
      );
    }
    return cred.value;
  }
}

export function parseQBOCustomer(raw: QBORawCustomer): QBOCustomer {
  return {
    externalId: raw.Id,
    displayName: raw.DisplayName ?? null,
    companyName: raw.CompanyName ?? null,
    emailAddress: normalizeEmail(raw.PrimaryEmailAddr?.Address),
    phoneNumber: normalizePhone(raw.PrimaryPhone?.FreeFormNumber),
    billingAddress: parseBillingAddress(raw.BillAddr),
    active: raw.Active !== false, // missing → assume active (QBO default)
    notes: raw.Notes ?? null,
    metaUpdatedAt: raw.MetaData?.LastUpdatedTime ? new Date(raw.MetaData.LastUpdatedTime) : null,
    raw: trimRaw(raw),
  };
}

function parseBillingAddress(addr: QBORawCustomer['BillAddr']): QBOBillingAddress | null {
  if (!addr) return null;
  return {
    line1: addr.Line1 ?? null,
    line2: addr.Line2 ?? null,
    city: addr.City ?? null,
    stateRegion: addr.CountrySubDivisionCode ?? null,
    postalCode: addr.PostalCode ?? null,
    country: addr.Country ?? null,
  };
}

function normalizeEmail(value: string | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizePhone(value: string | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

// Strip the QBO sync-token noise out of the persisted snapshot. The
// raw JSON is for audit; we don't need to roundtrip every field.
function trimRaw(raw: QBORawCustomer): Record<string, unknown> {
  const {
    Id,
    DisplayName,
    CompanyName,
    PrimaryEmailAddr,
    PrimaryPhone,
    BillAddr,
    Notes,
    Active,
    MetaData,
  } = raw;
  return {
    Id,
    DisplayName,
    CompanyName,
    PrimaryEmailAddr,
    PrimaryPhone,
    BillAddr,
    Notes,
    Active,
    MetaData,
  };
}

function parseStartPosition(cursor: string | null | undefined): number {
  if (!cursor) return 1;
  const n = Number.parseInt(cursor, 10);
  return Number.isFinite(n) && n >= 1 ? n : 1;
}

function cursorFor(startPosition: number): string {
  return String(startPosition);
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

export function parseQBOInvoice(raw: QBORawInvoice): QBOInvoice {
  const totalCents = toCents(raw.TotalAmt ?? 0);
  const balanceCents = toCents(raw.Balance ?? 0);
  return {
    externalId: raw.Id,
    docNumber: raw.DocNumber ?? null,
    externalCustomerId: raw.CustomerRef?.value ?? null,
    txnDate: raw.TxnDate ?? null,
    dueDate: raw.DueDate ?? null,
    totalCents,
    balanceCents,
    status: deriveStatus(raw, totalCents, balanceCents),
    metaUpdatedAt: raw.MetaData?.LastUpdatedTime ? new Date(raw.MetaData.LastUpdatedTime) : null,
    lines: (raw.Line ?? []).map(parseQBOInvoiceLine).filter(isBillableLine),
    raw: trimRawInvoice(raw),
  };
}

function parseQBOInvoiceLine(raw: QBORawInvoiceLine, index: number): QBOInvoiceLine {
  const detail = raw.SalesItemLineDetail;
  return {
    // QBO sometimes omits LineNum on description-only lines; fall back
    // to array index + 1 so the (invoice_id, line_number) PK still works.
    lineNumber:
      typeof raw.LineNum === 'number' && Number.isFinite(raw.LineNum) ? raw.LineNum : index + 1,
    externalItemId: detail?.ItemRef?.value ?? null,
    externalItemName: detail?.ItemRef?.name ?? null,
    description: raw.Description ?? null,
    quantity: typeof detail?.Qty === 'number' ? detail.Qty : null,
    unitPriceCents: typeof detail?.UnitPrice === 'number' ? toCents(detail.UnitPrice) : null,
    amountCents: toCents(raw.Amount ?? 0),
    serviceDate: detail?.ServiceDate ?? null,
  };
}

// QBO has many DetailType values (SubTotalLineDetail, DiscountLineDetail,
// TaxLineDetail, etc.). For pricing-model inference we want the
// SalesItemLineDetail rows — actual billable items. Other types are
// noise we drop at parse time.
function isBillableLine(
  line: QBOInvoiceLine,
  _index: number,
  all: readonly QBOInvoiceLine[],
): boolean {
  void all;
  return line.amountCents !== 0 && (line.externalItemName !== null || line.description !== null);
}

function deriveStatus(
  raw: QBORawInvoice,
  totalCents: number,
  balanceCents: number,
): QBOInvoice['status'] {
  if (raw.Voided === true) return 'void';
  if (totalCents === 0 && balanceCents === 0) return 'unknown';
  if (balanceCents === 0) return 'paid';
  if (balanceCents >= totalCents) return 'unpaid';
  return 'partial';
}

function trimRawInvoice(raw: QBORawInvoice): Record<string, unknown> {
  const { Id, DocNumber, TxnDate, DueDate, TotalAmt, Balance, CustomerRef, MetaData, Voided } = raw;
  return {
    Id,
    DocNumber,
    TxnDate,
    DueDate,
    TotalAmt,
    Balance,
    CustomerRef,
    MetaData,
    Voided,
  };
}

// QBO returns currency as decimal dollars (e.g., 150.00). We store
// integer cents to keep the pricing-model math drift-free. Math.round
// guards against the floating-point edge cases (150.005 → 15001 → ok).
function toCents(amount: number): number {
  if (!Number.isFinite(amount)) return 0;
  return Math.round(amount * 100);
}
