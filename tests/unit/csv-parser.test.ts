// CSV parser + customer-mapping unit tests. Pure logic, no I/O.

import { describe, expect, it } from 'vitest';
import { applyCustomerMapping, parseCsv } from '../../src/adapters/imports/csv.js';

describe('parseCsv', () => {
  it('parses a simple LF-delimited CSV with a header row', () => {
    const result = parseCsv('email,name\nbob@cust.example,Bob\nalice@cust.example,Alice');
    expect(result.headers).toEqual(['email', 'name']);
    expect(result.rows).toHaveLength(2);
    expect(result.rows[0]?.cells).toEqual(['bob@cust.example', 'Bob']);
    expect(result.rows[0]?.fields.get('email')).toBe('bob@cust.example');
    expect(result.rows[0]?.lineNumber).toBe(2);
    expect(result.rows[1]?.lineNumber).toBe(3);
  });

  it('handles CRLF line endings', () => {
    const result = parseCsv('email,name\r\nbob@cust.example,Bob\r\nalice@cust.example,Alice\r\n');
    expect(result.rows).toHaveLength(2);
    expect(result.rows[1]?.fields.get('name')).toBe('Alice');
  });

  it('handles quoted fields containing commas', () => {
    const result = parseCsv('email,address\nbob@cust.example,"123 Main St, Apt 4"');
    expect(result.rows[0]?.fields.get('address')).toBe('123 Main St, Apt 4');
  });

  it('handles doubled-quote escapes inside quoted fields', () => {
    const result = parseCsv('email,note\nbob@cust.example,"He said ""hi"""');
    expect(result.rows[0]?.fields.get('note')).toBe('He said "hi"');
  });

  it('handles quoted fields containing line breaks', () => {
    const csv = 'email,note\nbob@cust.example,"line1\nline2"';
    const result = parseCsv(csv);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]?.fields.get('note')).toBe('line1\nline2');
  });

  it('skips entirely-blank trailing rows', () => {
    const result = parseCsv('email,name\nbob@cust.example,Bob\n,\n\n');
    expect(result.rows).toHaveLength(1);
  });

  it('preserves empty cells', () => {
    const result = parseCsv('email,name,phone\nbob@cust.example,,+15550000');
    expect(result.rows[0]?.fields.get('name')).toBe('');
    expect(result.rows[0]?.fields.get('phone')).toBe('+15550000');
  });

  it('handles a row missing trailing columns gracefully', () => {
    const result = parseCsv('email,name,phone\nbob@cust.example,Bob');
    expect(result.rows[0]?.fields.get('name')).toBe('Bob');
    expect(result.rows[0]?.fields.get('phone')).toBe('');
  });

  it('returns empty result on empty input', () => {
    expect(parseCsv('')).toEqual({ headers: [], rows: [] });
  });

  it('respects hasHeader=false', () => {
    const result = parseCsv('a,b\nc,d', { hasHeader: false });
    expect(result.headers).toEqual([]);
    expect(result.rows).toHaveLength(2);
    expect(result.rows[0]?.cells).toEqual(['a', 'b']);
    expect(result.rows[0]?.fields.size).toBe(0);
  });

  it('strips a leading UTF-8 BOM (Excel-saved CSVs)', () => {
    const result = parseCsv('\ufeffEmail,Name\nbob@cust.example,Bob');
    expect(result.headers).toEqual(['Email', 'Name']);
    expect(result.rows[0]?.fields.get('Email')).toBe('bob@cust.example');
  });

  it('handles CR-only (legacy Mac) line endings', () => {
    const result = parseCsv('email,name\rbob@cust.example,Bob\ralice@cust.example,Alice\r');
    expect(result.rows).toHaveLength(2);
    expect(result.rows[1]?.fields.get('email')).toBe('alice@cust.example');
  });
});

describe('applyCustomerMapping', () => {
  it('maps headered columns to the customer shape and lowercases email', () => {
    const parsed = parseCsv(
      [
        'External ID,Email,Display Name,Notes',
        '123,BOB@CUST.EXAMPLE,Bob Customer,fix sink 2024',
        '124,alice@cust.example,Alice,',
      ].join('\n'),
    );
    const result = applyCustomerMapping(
      parsed,
      {
        emailColumn: 'Email',
        externalIdColumn: 'External ID',
        displayNameColumn: 'Display Name',
        notesColumn: 'Notes',
      },
      'sheet-2024',
    );
    expect(result.errors).toEqual([]);
    expect(result.customers).toHaveLength(2);
    expect(result.customers[0]).toMatchObject({
      externalId: '123',
      email: 'bob@cust.example',
      displayName: 'Bob Customer',
      notes: 'fix sink 2024',
      lineNumber: 2,
    });
    expect(result.customers[1]?.notes).toBeNull();
  });

  it('synthesizes externalId from importLabel + line when no externalIdColumn is set', () => {
    const parsed = parseCsv('email\nbob@cust.example\nalice@cust.example');
    const result = applyCustomerMapping(parsed, { emailColumn: 'email' }, 'my-sheet');
    expect(result.customers.map((c) => c.externalId)).toEqual(['my-sheet:line2', 'my-sheet:line3']);
  });

  it('falls back to synthetic id when externalIdColumn cell is empty for a row', () => {
    const parsed = parseCsv('id,email\n,bob@cust.example\n42,alice@cust.example');
    const result = applyCustomerMapping(
      parsed,
      { emailColumn: 'email', externalIdColumn: 'id' },
      'lbl',
    );
    expect(result.customers[0]?.externalId).toBe('lbl:line2');
    expect(result.customers[1]?.externalId).toBe('42');
  });

  it('errors a row that has no email and continues parsing the rest', () => {
    const parsed = parseCsv('email,name\n,Anonymous\nbob@cust.example,Bob');
    const result = applyCustomerMapping(parsed, { emailColumn: 'email' }, 'lbl');
    expect(result.errors).toEqual([{ lineNumber: 2, reason: 'no email in row' }]);
    expect(result.customers).toHaveLength(1);
    expect(result.customers[0]?.email).toBe('bob@cust.example');
  });

  it('errors a row whose email cell does not contain @', () => {
    const parsed = parseCsv('email\n  not-an-email  \nbob@cust.example');
    const result = applyCustomerMapping(parsed, { emailColumn: 'email' }, 'lbl');
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.reason).toBe('no email in row');
  });

  it('rejects shape-malformed emails (no domain dot, just-@, double-@, etc.)', () => {
    const parsed = parseCsv(
      ['email', '@@@', '@.', 'a@', '@b', 'a@b', 'foo bar@cust.example', 'good@cust.example'].join(
        '\n',
      ),
    );
    const result = applyCustomerMapping(parsed, { emailColumn: 'email' }, 'lbl');
    expect(result.customers.map((c) => c.email)).toEqual(['good@cust.example']);
    expect(result.errors).toHaveLength(6);
  });

  it('accepts plus-addressing and dotted local parts', () => {
    const parsed = parseCsv(
      ['email', 'bob+work@cust.example', 'first.last@cust.example'].join('\n'),
    );
    const result = applyCustomerMapping(parsed, { emailColumn: 'email' }, 'lbl');
    expect(result.customers.map((c) => c.email)).toEqual([
      'bob+work@cust.example',
      'first.last@cust.example',
    ]);
  });

  it('returns a top-level error when the email column is missing from headers', () => {
    const parsed = parseCsv('name,phone\nBob,+15550000');
    const result = applyCustomerMapping(parsed, { emailColumn: 'Email' }, 'lbl');
    expect(result.customers).toHaveLength(0);
    expect(result.errors[0]?.reason).toMatch(/email column "Email" not present/);
  });

  it('returns a top-level error when there is no header row', () => {
    const parsed = parseCsv('', { hasHeader: false });
    const result = applyCustomerMapping(parsed, { emailColumn: 'email' }, 'lbl');
    expect(result.errors[0]?.reason).toMatch(/no header row/);
  });

  it('preserves the full raw row for audit', () => {
    const parsed = parseCsv('email,name,internal_ref\nbob@cust.example,Bob,X-42');
    const result = applyCustomerMapping(parsed, { emailColumn: 'email' }, 'lbl');
    expect(result.customers[0]?.raw).toEqual({
      email: 'bob@cust.example',
      name: 'Bob',
      internal_ref: 'X-42',
    });
  });
});
