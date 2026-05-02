// Role catalog introspection page. Renders the metadata declared by
// each registered role: tools (read-side), actions (write-side
// proposals gated by the hypervisor), and constraints (categorical
// operator policy).
//
// Owner-only. The catalog is a privileged view of how reeve is wired:
// useful for explaining "what does this thing actually do?" to a
// design partner, and for sanity-checking that a new role landed with
// its full declaration.
//
// Importing this module's roles bootstrap pulls every role file in
// once so registerRole runs at module load. The web/server.ts that
// composes routes also imports the agent modules (transitively); the
// explicit imports here are belt-and-suspenders so the catalog
// page renders even if route-loading order changes.

import { Hono } from 'hono';
import type { FC } from 'hono/jsx';
import '../../agents/logistics.js';
import '../../agents/onboarder.js';
import '../../agents/operator.js';
import '../../agents/pricing-bootstrap.js';
import '../../agents/receptionist.js';
import '../../agents/scheduler.js';
import '../../agents/summarizer.js';

import {
  type CatalogActionSpec,
  type CatalogConstraintSpec,
  type CatalogToolSpec,
  type RoleDefinition,
  listRoles,
} from '../../domain/role-catalog.js';
import { requireRole } from '../auth/middleware.js';

export function rolesRoutes(): Hono {
  const app = new Hono();

  app.get('/operator/roles', (c) => {
    const auth = requireRole(c, ['owner']);
    if (auth instanceof Response) return auth;
    const roles = listRoles();
    return c.html(<RolesPage roles={roles} operatorName={auth.operator.displayName} />);
  });

  return app;
}

const RolesPage: FC<{
  roles: readonly RoleDefinition[];
  operatorName: string;
}> = ({ roles, operatorName }) => (
  <html lang="en">
    <head>
      <meta charSet="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>Roles · Reeve</title>
      <script src="https://cdn.tailwindcss.com" />
    </head>
    <body class="bg-stone-50 text-stone-900 antialiased">
      <main class="mx-auto max-w-4xl px-4 py-8">
        <header class="flex items-baseline justify-between">
          <h1 class="text-2xl font-semibold">Agent roles</h1>
          <span class="text-sm text-stone-500">Signed in as {operatorName}</span>
        </header>
        <p class="mt-2 text-sm text-stone-600">
          Each role declares three things: <span class="font-medium">tools</span> it can call to
          read state, <span class="font-medium">actions</span> it can propose for your review, and{' '}
          <span class="font-medium">constraints</span> that categorically limit it. Read actions
          never change anything; write actions are gated by the hypervisor and queue for your
          approval.
        </p>
        <div class="mt-6 space-y-6">
          {roles.map((role) => (
            <RoleCard key={role.id} role={role} />
          ))}
        </div>
      </main>
    </body>
  </html>
);

const RoleCard: FC<{ role: RoleDefinition }> = ({ role }) => (
  <section class="rounded-lg border border-stone-200 bg-white p-5 shadow-sm">
    <div class="flex items-baseline justify-between">
      <h2 class="text-lg font-semibold capitalize">{role.id.replace(/-/g, ' ')}</h2>
      <span class="text-xs uppercase tracking-wide text-stone-400">{role.id}</span>
    </div>
    <p class="mt-2 text-sm text-stone-600">{role.description}</p>

    {role.tools.length > 0 ? (
      <div class="mt-4">
        <h3 class="text-xs font-semibold uppercase tracking-wide text-stone-500">
          Tools — {role.tools.length} read-side
        </h3>
        <ul class="mt-2 divide-y divide-stone-100 rounded border border-stone-100">
          {role.tools.map((tool) => (
            <ToolRow key={tool.name} tool={tool} />
          ))}
        </ul>
      </div>
    ) : null}

    {role.actions.length > 0 ? (
      <div class="mt-4">
        <h3 class="text-xs font-semibold uppercase tracking-wide text-stone-500">
          Actions — {role.actions.length} hypervisor-gated
        </h3>
        <ul class="mt-2 divide-y divide-stone-100 rounded border border-stone-100">
          {role.actions.map((action) => (
            <ActionRow key={action.type} action={action} />
          ))}
        </ul>
      </div>
    ) : null}

    {role.constraints.length > 0 ? (
      <div class="mt-4">
        <h3 class="text-xs font-semibold uppercase tracking-wide text-stone-500">
          Constraints — {role.constraints.length}
        </h3>
        <ul class="mt-2 divide-y divide-stone-100 rounded border border-stone-100">
          {role.constraints.map((c, idx) => (
            // Constraints have no stable id; index is fine here, the
            // list is read-only and never reordered at runtime.
            <ConstraintRow key={String(idx)} constraint={c} />
          ))}
        </ul>
      </div>
    ) : null}
  </section>
);

const ToolRow: FC<{ tool: CatalogToolSpec }> = ({ tool }) => (
  <li class="px-3 py-2">
    <div class="flex items-baseline gap-2">
      <span class="font-mono text-sm">{tool.name}</span>
      <span class="rounded bg-emerald-50 px-1.5 py-0.5 text-xs font-medium text-emerald-700">
        read
      </span>
    </div>
    <p class="mt-1 text-sm text-stone-600">{tool.description}</p>
  </li>
);

const ActionRow: FC<{ action: CatalogActionSpec }> = ({ action }) => (
  <li class="px-3 py-2">
    <div class="flex flex-wrap items-baseline gap-2">
      <span class="font-mono text-sm">{action.type}</span>
      <ReviewClassPill cls={action.reviewClass} />
      <CategoryPill category={action.category} />
      <DispatchPill dispatch={action.dispatch} />
    </div>
    <p class="mt-1 text-sm text-stone-600">{action.description}</p>
  </li>
);

const ConstraintRow: FC<{ constraint: CatalogConstraintSpec }> = ({ constraint }) => (
  <li class="px-3 py-2">
    <div class="flex flex-wrap items-baseline gap-2">
      <span class="rounded bg-stone-100 px-1.5 py-0.5 text-xs font-medium text-stone-700">
        {constraint.enforcement}
      </span>
      {constraint.key ? (
        <span class="font-mono text-xs text-stone-500">{constraint.key}</span>
      ) : null}
    </div>
    <p class="mt-1 text-sm text-stone-700">{constraint.description}</p>
  </li>
);

const ReviewClassPill: FC<{ cls: CatalogActionSpec['reviewClass'] }> = ({ cls }) => {
  // Strictness ladder: routine (relaxed) → restricted (never auto-ships).
  // Color accordingly so the operator can scan severity at a glance.
  const palette: Record<CatalogActionSpec['reviewClass'], string> = {
    routine: 'bg-sky-50 text-sky-700',
    standard: 'bg-stone-100 text-stone-700',
    sensitive: 'bg-amber-50 text-amber-700',
    restricted: 'bg-rose-50 text-rose-700',
  };
  return <span class={`rounded px-1.5 py-0.5 text-xs font-medium ${palette[cls]}`}>{cls}</span>;
};

const CategoryPill: FC<{ category: CatalogActionSpec['category'] }> = ({ category }) => (
  <span class="rounded bg-stone-50 px-1.5 py-0.5 text-xs text-stone-500">{category}</span>
);

const DispatchPill: FC<{ dispatch: CatalogActionSpec['dispatch'] }> = ({ dispatch }) => (
  <span class="rounded border border-stone-200 px-1.5 py-0.5 text-xs text-stone-500">
    {dispatch === 'shipper' ? 'ship via outbound' : 'apply on decide'}
  </span>
);
