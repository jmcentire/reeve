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

// Cached at module load. The package.json values are baked into the
// build; reading once at import keeps the route handler at constant
// time and avoids a fs read per request.
const CACHED_BODY: AboutBody = (() => {
  const fallbackVersion = process.env.npm_package_version ?? '0.0.0';
  // Stack dep versions match the git+https tags in package.json
  // dependencies. When upgrading any of these, bump here too — the
  // version-drift check will surface mismatches if they diverge.
  return {
    component: 'reeve',
    version: process.env.REEVE_VERSION ?? fallbackVersion,
    deps: {
      '@stack/aegis': '0.1.1',
      '@stack/covenant': '0.1.1',
      '@stack/witness': '0.1.1',
    },
    circuit: { name: 'exemplar-stack', version: 1 },
  };
})();

function aboutHandler(c: Context): Response {
  return c.json(CACHED_BODY);
}

export function aboutRoutes(): Hono {
  const app = new Hono();
  app.get('/v1/about', aboutHandler);
  app.get('/about', aboutHandler);
  return app;
}
