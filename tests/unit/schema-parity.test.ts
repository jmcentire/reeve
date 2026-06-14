import { describe, expect, it } from 'vitest';

import {
  compareSchemaManifests,
  migrationVersionFromFilename,
  schemaManifestFromMigrationFilenames,
  schemaManifestHash,
} from '../../src/ops/schema-parity.js';

describe('schema parity manifest', () => {
  it('extracts dbmate versions from migration filenames', () => {
    expect(migrationVersionFromFilename('20260613150000_outbound_unknown_outcome.sql')).toBe(
      '20260613150000',
    );
  });

  it('rejects filenames that cannot be represented in schema_migrations', () => {
    expect(() => migrationVersionFromFilename('outbound_unknown_outcome.sql')).toThrow(
      'invalid migration filename',
    );
  });

  it('sorts versions and produces a stable manifest hash', () => {
    const manifest = schemaManifestFromMigrationFilenames([
      '20260613150000_outbound_unknown_outcome.sql',
      '20260427210000_extensions.sql',
    ]);

    expect(manifest.versions).toEqual(['20260427210000', '20260613150000']);
    expect(manifest.count).toBe(2);
    expect(manifest.latest).toBe('20260613150000');
    expect(manifest.hash).toBe(schemaManifestHash(['20260427210000', '20260613150000']));
  });

  it('rejects duplicate migration versions', () => {
    expect(() =>
      schemaManifestFromMigrationFilenames([
        '20260427210000_extensions.sql',
        '20260427210000_duplicate.sql',
      ]),
    ).toThrow('duplicate migration version');
  });

  it('requires an exact manifest match', () => {
    const expected = schemaManifestFromMigrationFilenames([
      '20260427210000_extensions.sql',
      '20260613150000_outbound_unknown_outcome.sql',
    ]);
    const actual = schemaManifestFromMigrationFilenames([
      '20260427210000_extensions.sql',
      '20260613150000_outbound_unknown_outcome.sql',
    ]);
    const behind = schemaManifestFromMigrationFilenames(['20260427210000_extensions.sql']);
    const divergent = schemaManifestFromMigrationFilenames([
      '20260427210000_extensions.sql',
      '20260613140000_different.sql',
    ]);

    expect(compareSchemaManifests(expected, actual)).toEqual({ ok: true });
    expect(compareSchemaManifests(expected, behind)).toEqual({
      ok: false,
      reason: 'count mismatch expected=2 actual=1',
    });
    expect(compareSchemaManifests(expected, divergent)).toEqual({
      ok: false,
      reason: 'latest mismatch expected=20260613150000 actual=20260613140000',
    });
  });
});
