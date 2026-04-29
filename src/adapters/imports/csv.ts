// Manual CSV import adapter. Operators arrive at reeve with their
// customer list in many shapes — Excel exports, Squarespace contact
// dumps, "I emailed it to myself once a month" Google Sheets. v0
// supports the common case: a CSV with a header row, one row per
// customer, an email column to dedup against, and optional name /
// phone columns the operator points at via a column mapping.
//
// The parser is hand-rolled and dependency-free. It is *not* a fully
// RFC-4180-compliant CSV implementation — there is no library code path
// here for embedded form feeds, Excel-style dialects, or BOMs that
// double as field separators. It does handle: CRLF, LF, quoted fields,
// embedded commas inside quotes, doubled-quote escapes (""), trailing
// newlines, and empty fields. That covers the small-business reality.

export interface CsvRow {
  // Cells in column order, with surrounding whitespace preserved as-is
  // (operators sometimes have leading-space addresses).
  readonly cells: readonly string[];
  // Header → cell. Empty when the parse was given hasHeader=false.
  readonly fields: ReadonlyMap<string, string>;
  // 1-indexed source line number; useful for "row 47 had no email"
  // error messages.
  readonly lineNumber: number;
}

export interface CsvParseResult {
  // Empty array when hasHeader=false.
  readonly headers: readonly string[];
  readonly rows: readonly CsvRow[];
}

export interface CsvParseOptions {
  readonly hasHeader?: boolean; // default true
}

export function parseCsv(content: string, options: CsvParseOptions = {}): CsvParseResult {
  const hasHeader = options.hasHeader ?? true;
  // Strip a leading UTF-8 BOM. Excel saves CSVs with BOM by default and
  // operators have no idea it's there; without this, the first header
  // silently becomes "\ufeffEmail" instead of "Email" and column
  // mapping fails with a confusing "column not present" error.
  const cleaned = content.startsWith('\ufeff') ? content.slice(1) : content;
  const records = splitIntoRecords(cleaned);
  if (records.length === 0) return { headers: [], rows: [] };

  let headers: readonly string[] = [];
  let dataRecords: readonly { cells: string[]; lineNumber: number }[] = records;
  if (hasHeader) {
    const headerRecord = records[0];
    if (!headerRecord) return { headers: [], rows: [] };
    headers = headerRecord.cells.map((s) => s.trim());
    dataRecords = records.slice(1);
  }

  const rows: CsvRow[] = [];
  for (const record of dataRecords) {
    // Skip records that are entirely empty (a stray blank line); the
    // operator's spreadsheet often has them at the bottom.
    if (record.cells.every((c) => c === '')) continue;
    const fields = new Map<string, string>();
    if (hasHeader) {
      for (let i = 0; i < headers.length; i += 1) {
        const key = headers[i] ?? `col_${i}`;
        fields.set(key, record.cells[i] ?? '');
      }
    }
    rows.push({ cells: record.cells, fields, lineNumber: record.lineNumber });
  }
  return { headers, rows };
}

interface InternalRecord {
  readonly cells: string[];
  readonly lineNumber: number;
}

// Splits a CSV string into records, honoring quoted fields that contain
// newlines. State machine: inField | inQuoted. Doubled "" inside a
// quoted field is an escaped quote; a single " ends the quoted region.
function splitIntoRecords(content: string): InternalRecord[] {
  const records: InternalRecord[] = [];
  let cells: string[] = [];
  let cell = '';
  let inQuoted = false;
  let lineNumber = 1;
  let recordStartLine = 1;

  const flushCell = () => {
    cells.push(cell);
    cell = '';
  };
  const flushRecord = () => {
    records.push({ cells, lineNumber: recordStartLine });
    cells = [];
  };

  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i];
    if (inQuoted) {
      if (ch === '"') {
        if (content[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuoted = false;
        }
      } else {
        if (ch === '\n') lineNumber += 1;
        cell += ch ?? '';
      }
      continue;
    }
    if (ch === '"' && cell === '') {
      inQuoted = true;
    } else if (ch === ',') {
      flushCell();
    } else if (ch === '\r') {
      // Look ahead: \r\n is one line ending.
      flushCell();
      flushRecord();
      if (content[i + 1] === '\n') i += 1;
      lineNumber += 1;
      recordStartLine = lineNumber;
    } else if (ch === '\n') {
      flushCell();
      flushRecord();
      lineNumber += 1;
      recordStartLine = lineNumber;
    } else {
      cell += ch ?? '';
    }
  }
  // Trailing record without a newline.
  if (cell !== '' || cells.length > 0) {
    flushCell();
    flushRecord();
  }
  return records;
}

// Customer import shape. Email is the primary dedup key; everything else
// is best-effort. The operator points each field at a column name via
// the mapping; if a column is absent or its cell is empty, the field
// becomes null (or in the case of email, the row errors out).
export interface CsvCustomerMapping {
  readonly emailColumn: string;
  // If present and the cell is non-empty, that becomes the external_id
  // recorded in imported_external_records. If absent or empty, the row
  // gets a synthetic id of `<importLabel>:line<lineNumber>` so
  // re-importing the same labeled CSV is a no-op while a different
  // label triggers fresh ingestion.
  readonly externalIdColumn?: string;
  readonly displayNameColumn?: string;
  readonly notesColumn?: string;
}

export interface CsvParsedCustomer {
  readonly externalId: string;
  readonly email: string; // already lowercased
  readonly displayName: string | null;
  readonly notes: string | null;
  readonly lineNumber: number;
  readonly raw: Readonly<Record<string, string>>;
}

export interface CsvCustomerMappingError {
  readonly lineNumber: number;
  readonly reason: string;
}

export interface ApplyCustomerMappingResult {
  readonly customers: readonly CsvParsedCustomer[];
  readonly errors: readonly CsvCustomerMappingError[];
}

// Pure mapping. No I/O. The job module wraps this with persistence,
// records the result counts, and bubbles errors back to the caller.
export function applyCustomerMapping(
  parsed: CsvParseResult,
  mapping: CsvCustomerMapping,
  importLabel: string,
): ApplyCustomerMappingResult {
  // Validate the mapping references columns that actually exist; a
  // typo on the operator's part should fail loudly, not silently
  // produce empty emails.
  if (parsed.headers.length === 0) {
    return {
      customers: [],
      errors: [{ lineNumber: 0, reason: 'CSV has no header row' }],
    };
  }
  const headerSet = new Set(parsed.headers);
  if (!headerSet.has(mapping.emailColumn)) {
    return {
      customers: [],
      errors: [
        {
          lineNumber: 0,
          reason: `email column "${mapping.emailColumn}" not present in CSV headers`,
        },
      ],
    };
  }

  const customers: CsvParsedCustomer[] = [];
  const errors: CsvCustomerMappingError[] = [];

  for (const row of parsed.rows) {
    const rawEmail = row.fields.get(mapping.emailColumn) ?? '';
    const email = normalizeEmail(rawEmail);
    if (!email) {
      errors.push({ lineNumber: row.lineNumber, reason: 'no email in row' });
      continue;
    }
    const externalId = readExternalId(row, mapping, importLabel);
    const displayName = readNullable(row, mapping.displayNameColumn);
    const notes = readNullable(row, mapping.notesColumn);
    const raw = Object.fromEntries(row.fields.entries());
    customers.push({
      externalId,
      email,
      displayName,
      notes,
      lineNumber: row.lineNumber,
      raw,
    });
  }

  return { customers, errors };
}

function readExternalId(row: CsvRow, mapping: CsvCustomerMapping, importLabel: string): string {
  if (mapping.externalIdColumn) {
    const cell = (row.fields.get(mapping.externalIdColumn) ?? '').trim();
    if (cell.length > 0) return cell;
  }
  return `${importLabel}:line${row.lineNumber}`;
}

function readNullable(row: CsvRow, column: string | undefined): string | null {
  if (!column) return null;
  const cell = (row.fields.get(column) ?? '').trim();
  return cell.length > 0 ? cell : null;
}

// Conservative shape check — anything looking like `local@domain.tld`
// (no whitespace, exactly one @, at least one dot in the domain part)
// passes; obvious garbage like `@`, `a@`, `@b`, `@@@`, `a@b` are
// rejected. We are not the source of truth on email validity — the
// operator can chat-correct typos later — but accepting `@@@` lands
// trash in `customer_emails` (citext, no CHECK), which is downstream
// noise we'd rather avoid.
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeEmail(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0) return null;
  if (!EMAIL_SHAPE.test(trimmed)) return null;
  return trimmed;
}
