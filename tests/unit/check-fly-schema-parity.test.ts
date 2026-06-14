import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  buildRemoteSchemaCheckCommand,
  readLocalMigrationManifest,
} from '../../ops/scripts/check-fly-schema-parity.js';

describe('check-fly-schema-parity', () => {
  it('reads the local dbmate migration manifest', async () => {
    const root = await mkdtemp(join(tmpdir(), 'reeve-schema-parity-'));
    const migrations = join(root, 'db/migrations');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(migrations, { recursive: true }));
    await writeFile(join(migrations, '20260427210000_extensions.sql'), '-- migrate:up\n');
    await writeFile(
      join(migrations, '20260613150000_outbound_unknown_outcome.sql'),
      '-- migrate:up\n',
    );

    const manifest = await readLocalMigrationManifest(root);

    expect(manifest.count).toBe(2);
    expect(manifest.latest).toBe('20260613150000');
    expect(manifest.versions).toEqual(['20260427210000', '20260613150000']);
  });

  it('builds a remote command with only manifest facts', () => {
    const command = buildRemoteSchemaCheckCommand({
      versions: ['20260427210000', '20260613150000'],
      count: 2,
      latest: '20260613150000',
      hash: 'abc123',
    });

    expect(command).toContain("EXPECTED_COUNT='2'");
    expect(command).toContain("EXPECTED_LATEST='20260613150000'");
    expect(command).toContain("EXPECTED_HASH='abc123'");
    expect(command).toContain('base64 -d | node --input-type=module');
    expect(command).not.toContain('DATABASE_URL=');
  });
});
