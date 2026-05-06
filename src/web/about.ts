// Reeve /v1/about + /about endpoints. Stack-smoke uses these for
// version-drift checks across components: baton's `make stack-versions`
// hits the same shape on every node and surfaces mismatches.
//
// Shape mirrors baton/baton-stack:
//   {
//     component: "reeve",
//     version: "0.5.6",
//     deps: { "@stack/aegis": "0.1.1", ... },
//     circuit: { name: "exemplar-stack", version: 1 }
//   }

import { type Context, Hono } from 'hono';

type AboutBody = {
  readonly component: 'reeve';
  readonly version: string;
  readonly deps: Readonly<Record<string, string>>;
  readonly circuit: { readonly name: string; readonly version: number };
};

// Cached at module load. process.env.npm_package_version is only set
// when launched via `npm start`; production runs `node dist/web/server.js`
// directly, so we read package.json off the filesystem on first call
// to get the real version. Falls back to REEVE_VERSION env var or
// "0.0.0" as a last resort.
function readPackageVersion(): string {
  if (process.env.REEVE_VERSION) return process.env.REEVE_VERSION;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require('node:fs') as typeof import('node:fs');
    const path = require('node:path') as typeof import('node:path');
    const url = require('node:url') as typeof import('node:url');
    // dist/web/about.js (prod) or src/web/about.ts (dev): walk up to the
    // nearest package.json named "reeve".
    const here = path.dirname(url.fileURLToPath(import.meta.url));
    let dir = here;
    for (let i = 0; i < 6; i += 1) {
      const candidate = path.join(dir, 'package.json');
      if (fs.existsSync(candidate)) {
        const pkg = JSON.parse(fs.readFileSync(candidate, 'utf8')) as {
          name?: string;
          version?: string;
        };
        if (pkg.name === 'reeve' && pkg.version) return pkg.version;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // fall through to env / fallback
  }
  return process.env.npm_package_version ?? '0.0.0';
}

const CACHED_BODY: AboutBody = {
  component: 'reeve',
  version: readPackageVersion(),
  deps: {
    '@stack/aegis': '0.1.1',
    '@stack/covenant': '0.1.1',
    '@stack/witness': '0.1.1',
  },
  circuit: { name: 'exemplar-stack', version: 1 },
};

function aboutHandler(c: Context): Response {
  return c.json(CACHED_BODY);
}

export function aboutRoutes(): Hono {
  const app = new Hono();
  app.get('/v1/about', aboutHandler);
  app.get('/about', aboutHandler);
  return app;
}
