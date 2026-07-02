// ops/scripts/build-design-css.ts — the thin file-writer for the Zen-Garden
// stylesheet (plan 05, Phase 0). The PURE emitter lives in
// src/web/design/emit-css.ts (design/ stays side-effect-free); this ops script
// is the only place the built string touches the filesystem. `make design-css`
// runs it, and the produced `src/web/public/assets/design.css` is committed as
// a generated artifact (served same-origin from src/web/server.ts).
//
// Idempotent: re-running with unchanged tokens/components yields byte-identical
// output. A CI/pre-commit check can run this and diff to catch a stale artifact.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { emitDesignCss } from '../../src/web/design/emit-css.js';

/** Repo-root-relative path of the built stylesheet. */
export const DESIGN_CSS_PATH = 'src/web/public/assets/design.css';

function outPath(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '../../', DESIGN_CSS_PATH);
}

function write(): void {
  const path = outPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, emitDesignCss(), 'utf8');
  process.stdout.write(`design-css: wrote ${DESIGN_CSS_PATH}\n`);
}

/**
 * `--check`: regenerate and diff against the committed artifact. Exit 1 if the
 * committed design.css is stale (tokens/components changed without re-running
 * `make design-css`) — a fail-closed guard against silent drift, wired into
 * `make verify`.
 */
function check(): void {
  const expected = emitDesignCss();
  let actual: string;
  try {
    actual = readFileSync(outPath(), 'utf8');
  } catch {
    process.stderr.write(`design-css: ${DESIGN_CSS_PATH} is missing — run \`make design-css\`\n`);
    process.exit(1);
  }
  if (actual !== expected) {
    process.stderr.write(
      `design-css: ${DESIGN_CSS_PATH} is STALE — run \`make design-css\` and commit the result\n`,
    );
    process.exit(1);
  }
  process.stdout.write(`design-css: ${DESIGN_CSS_PATH} is up to date\n`);
}

function main(): void {
  if (process.argv.includes('--check')) check();
  else write();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
