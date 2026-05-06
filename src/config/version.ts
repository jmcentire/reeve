import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

let cachedVersion: string | null = null;

export function getReeveVersion(): string {
  if (cachedVersion !== null) return cachedVersion;

  cachedVersion =
    process.env.REEVE_VERSION ?? process.env.npm_package_version ?? readPackageVersion() ?? '0.0.0';
  return cachedVersion;
}

function readPackageVersion(): string | null {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i += 1) {
    const candidate = join(dir, 'package.json');
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as {
        readonly name?: unknown;
        readonly version?: unknown;
      };
      if (parsed.name === 'reeve' && typeof parsed.version === 'string') {
        return parsed.version;
      }
    } catch {
      // Keep walking; dev loads from src/config, prod from dist/config.
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}
