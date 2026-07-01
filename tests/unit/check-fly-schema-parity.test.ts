import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  buildRemoteSchemaCheckCommand,
  decideSchemaParityGate,
  parseRemoteParityResult,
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

describe('schema-parity gate decision', () => {
  it('fails closed when the remote reports ok:false even though flyctl exits 0', () => {
    const output = `${JSON.stringify({
      ok: false,
      expected: { count: 72, latest: '20260616231000', hash: 'aaa' },
      actual: { count: 63, latest: '20260601000000', hash: 'bbb' },
    })}\n`;

    const outcome = decideSchemaParityGate(output, 0);

    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toContain('ok:false');
  });

  it('surfaces the remote error message when the exception path reports ok:false', () => {
    const output = `${JSON.stringify({ ok: false, error: 'connection refused' })}\n`;

    const outcome = decideSchemaParityGate(output, 0);

    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toContain('connection refused');
  });

  it('fails closed on malformed JSON output with a zero exit code', () => {
    const outcome = decideSchemaParityGate('{"ok": tru', 0);

    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toContain('failing closed');
  });

  it('fails closed when no {ok:...} JSON is present at all', () => {
    const outcome = decideSchemaParityGate('Connecting to fdaa:...\nssh session opened\n', 0);

    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toContain('no parseable remote');
  });

  it('fails closed on empty output regardless of a zero exit code', () => {
    expect(decideSchemaParityGate('', 0).ok).toBe(false);
  });

  it('still fails on a genuine transport error (no JSON, non-zero exit)', () => {
    const outcome = decideSchemaParityGate('Error: ssh: handshake failed\n', 1);

    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toContain('exit code 1');
  });

  it('passes only when the remote explicitly reports ok:true', () => {
    const output = `noise line\n${JSON.stringify({
      ok: true,
      expected: { count: 72, latest: '20260616231000', hash: 'aaa' },
      actual: { count: 72, latest: '20260616231000', hash: 'aaa' },
    })}\n`;

    const outcome = decideSchemaParityGate(output, 0);

    expect(outcome.ok).toBe(true);
    expect(outcome.reason).toContain('ok:true');
  });

  it('takes the last decisive {ok:...} line and ignores surrounding noise', () => {
    const output = [
      'Connecting...',
      JSON.stringify({ ok: true }),
      'unrelated { text } that is not json',
      JSON.stringify({ ok: false }),
    ].join('\n');

    expect(parseRemoteParityResult(output)?.ok).toBe(false);
    expect(decideSchemaParityGate(output, 0).ok).toBe(false);
  });
});
