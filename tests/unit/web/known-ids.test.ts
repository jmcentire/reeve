// Hard zero-pixel guard for the design-system shell refactor (plan 05).
//
// htmx swap behavior depends on stable element ids (hx-target values +
// form-field ids). The Phase-1 refactor moves every page's body content
// VERBATIM into the shared <Shell>, so every id frozen in known-ids.json
// MUST still appear in src/web source afterwards. This test scans the source
// (no rendering — robust to how components are composed) and fails loudly if
// any id disappears.

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

interface KnownIds {
  readonly hxTargets: readonly string[];
  readonly elementIds: readonly string[];
  readonly formFieldIds: readonly string[];
  readonly dynamicIdHelpers: readonly string[];
}

const knownIds = JSON.parse(
  readFileSync(new URL('./known-ids.json', import.meta.url), 'utf8'),
) as KnownIds;

function collectTsx(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTsx(p));
    else if (entry.name.endsWith('.tsx')) out.push(p);
  }
  return out;
}

const WEB_ROOT = join(process.cwd(), 'src', 'web');
const allSource = collectTsx(WEB_ROOT)
  .map((f) => readFileSync(f, 'utf8'))
  .join('\n');

describe('known ids preserved (hard zero-pixel guard)', () => {
  it('every htmx swap-target id is present verbatim in src/web', () => {
    for (const target of knownIds.hxTargets) {
      expect(allSource, `hx-target="${target}" must survive the refactor`).toContain(
        `hx-target="${target}"`,
      );
    }
  });

  it('every anchored element id is present as id="..."', () => {
    for (const id of knownIds.elementIds) {
      expect(allSource, `id="${id}" must survive the refactor`).toContain(`id="${id}"`);
    }
  });

  it('every form-field id is present as id="..."', () => {
    for (const id of knownIds.formFieldIds) {
      expect(allSource, `form field id="${id}" must survive the refactor`).toContain(`id="${id}"`);
    }
  });

  it('every dynamic id helper is still referenced', () => {
    for (const helper of knownIds.dynamicIdHelpers) {
      expect(allSource, `dynamic id helper ${helper} must survive the refactor`).toContain(helper);
    }
  });
});
