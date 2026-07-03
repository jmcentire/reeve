// Copy runtime assets that `tsc` does not emit into dist/, so the built
// image can read them the same way it reads compiled JS. Agents load their
// prompts via `new URL('./prompts/<role>.md', import.meta.url)` which resolves
// to dist/agents/prompts/*.md at runtime; tsc emits only .js, so without this
// the prod image ENOENTs on the first agent turn (found via the prod demo).
//
// Run as the tail of `npm run build` so local, test, and Docker builds agree.
import { copyFile, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';

const root = process.cwd();

// [sourceDir, destDir, filenamePattern]
const copies = [['src/agents/prompts', 'dist/agents/prompts', /\.md$/]];

for (const [srcDir, dstDir, pattern] of copies) {
  await mkdir(join(root, dstDir), { recursive: true });
  const entries = await readdir(join(root, srcDir));
  let copied = 0;
  for (const name of entries) {
    if (!pattern.test(name)) continue;
    await copyFile(join(root, srcDir, name), join(root, dstDir, name));
    copied += 1;
  }
  if (copied === 0) throw new Error(`copy-build-assets: no files matched in ${srcDir}`);
  console.log(`copy-build-assets: ${copied} file(s) ${srcDir} -> ${dstDir}`);
}
