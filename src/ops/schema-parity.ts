import { createHash } from 'node:crypto';
import { basename } from 'node:path';

export interface SchemaManifest {
  readonly versions: readonly string[];
  readonly count: number;
  readonly latest: string | null;
  readonly hash: string;
}

export interface SchemaParityResult {
  readonly ok: boolean;
  readonly reason?: string;
}

export function migrationVersionFromFilename(filename: string): string {
  const name = basename(filename);
  const match = /^(\d{14})_.+\.sql$/.exec(name);
  const version = match?.[1];
  if (!version) {
    throw new Error(`invalid migration filename: ${name}`);
  }
  return version;
}

export function schemaManifestHash(versions: readonly string[]): string {
  return createHash('sha256').update(versions.join('\n')).digest('hex');
}

export function schemaManifestFromMigrationFilenames(filenames: readonly string[]): SchemaManifest {
  const versions = filenames.map(migrationVersionFromFilename).sort();
  const uniqueVersions = new Set(versions);
  if (uniqueVersions.size !== versions.length) {
    throw new Error(`duplicate migration version in manifest: ${versions.join(', ')}`);
  }

  return {
    versions,
    count: versions.length,
    latest: versions.at(-1) ?? null,
    hash: schemaManifestHash(versions),
  };
}

export function compareSchemaManifests(
  expected: SchemaManifest,
  actual: SchemaManifest,
): SchemaParityResult {
  if (expected.count !== actual.count) {
    return {
      ok: false,
      reason: `count mismatch expected=${expected.count} actual=${actual.count}`,
    };
  }

  if (expected.latest !== actual.latest) {
    return {
      ok: false,
      reason: `latest mismatch expected=${expected.latest ?? 'none'} actual=${actual.latest ?? 'none'}`,
    };
  }

  if (expected.hash !== actual.hash) {
    return {
      ok: false,
      reason: `hash mismatch expected=${expected.hash} actual=${actual.hash}`,
    };
  }

  return { ok: true };
}
