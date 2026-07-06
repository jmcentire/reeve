// /operator/notifications — full inbox page + the small HTMX
// fragments the dashboard bell and individual rows use.
//
// Routes:
//   GET  /operator/notifications              full inbox page
//   GET  /operator/notifications/bell         bell-icon fragment for the dashboard
//   POST /operator/notifications/:id/read     mark one read; returns the row fragment
//   POST /operator/notifications/read-all     mark every unread read; returns inbox section

import { Hono } from 'hono';
import type { FC } from 'hono/jsx';
import type { OperatorRole } from '../../domain/types.js';
import {
  type OperatorNotification,
  countUnreadFor,
  listInboxFor,
  markAllNotificationsRead,
  markNotificationRead,
} from '../../persistence/operator-notifications.js';
import { requireAuth } from '../auth/middleware.js';
import { Shell } from '../design/shell.js';
import { OperatorHeader } from './page-chrome.js';

export function notificationsRoutes(): Hono {
  const app = new Hono();

  // The standalone Notifications inbox is retired: it replicated the review
  // queue's data in a second place. The full-page surface now folds into "To Do"
  // (/operator/review-queue). Notification PERSISTENCE is untouched — jobs and
  // the publisher still write rows, and the dashboard bell + mark-read fragments
  // below still operate on the store. The InboxPage component is kept (the
  // design-system inbox-section contract pins its #inbox-section anchor); this
  // route just stops navigating to it as its own surface.
  app.get('/operator/notifications', (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    return c.redirect('/operator/review-queue', 302);
  });

  app.get('/operator/notifications/bell', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    const [unreadCount, recent] = await Promise.all([
      countUnreadFor(auth.tenantId, auth.operator.id),
      listInboxFor(auth.tenantId, {
        operatorId: auth.operator.id,
        limit: 5,
        unreadOnly: true,
      }),
    ]);
    return c.html(<Bell unreadCount={unreadCount} recent={recent} />);
  });

  app.post('/operator/notifications/:id/read', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    const id = c.req.param('id');
    const updated = await markNotificationRead(auth.tenantId, auth.operator.id, id);
    if (!updated) return c.html('', 404);
    return c.html(<InboxRow item={updated} />);
  });

  app.post('/operator/notifications/read-all', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    await markAllNotificationsRead(auth.tenantId, auth.operator.id);
    const items = await listInboxFor(auth.tenantId, {
      operatorId: auth.operator.id,
      limit: 50,
    });
    return c.html(<InboxSection items={items} />);
  });

  return app;
}

// ---- Rendering ----

export const InboxPage: FC<{
  readonly items: readonly OperatorNotification[];
  readonly operatorName: string;
  readonly operatorRole: OperatorRole;
}> = ({ items, operatorName, operatorRole }) => (
  <Shell title="Notifications · Reeve" htmx="1.9.10">
    <OperatorHeader title="Notifications" operatorName={operatorName} role={operatorRole} />
    <main class="mx-auto max-w-2xl p-8">
      <section id="inbox-section">
        <InboxSection items={items} />
      </section>
    </main>
  </Shell>
);

export const InboxSection: FC<{ readonly items: readonly OperatorNotification[] }> = ({
  items,
}) => {
  if (items.length === 0) {
    return (
      <p class="rounded border border-stone-200 bg-white p-6 text-sm text-stone-600">
        No notifications yet. They'll show up here when an action lands in your review queue or when
        a teammate joins.
      </p>
    );
  }
  return (
    <div>
      <div class="mb-3 flex justify-end">
        <button
          type="button"
          class="text-xs text-stone-500 hover:underline"
          hx-post="/operator/notifications/read-all"
          hx-target="#inbox-section"
          hx-swap="innerHTML"
        >
          Mark all read
        </button>
      </div>
      <ul class="space-y-2">
        {items.map((item) => (
          <li id={`notif-${item.id}`} key={item.id}>
            <InboxRow item={item} />
          </li>
        ))}
      </ul>
    </div>
  );
};

const InboxRow: FC<{ readonly item: OperatorNotification }> = ({ item }) => {
  const isRead = item.readAt !== null;
  const cls = isRead
    ? 'rounded border border-stone-200 bg-white p-4 text-sm'
    : 'rounded border border-stone-300 bg-stone-100 p-4 text-sm';
  return (
    <div class={cls}>
      <div class="flex items-start justify-between gap-3">
        <div class="min-w-0">
          <p class="font-medium">{item.title}</p>
          <p class="mt-1 text-stone-700">{item.body}</p>
          {item.linkUrl ? (
            <p class="mt-2">
              <a class="text-stone-700 underline" href={item.linkUrl}>
                Open
              </a>
            </p>
          ) : null}
        </div>
        <div class="flex flex-col items-end gap-1">
          <time class="text-xs text-stone-500" datetime={item.createdAt.toISOString()}>
            {formatRelative(item.createdAt)}
          </time>
          {isRead ? (
            <span class="text-xs text-stone-400">read</span>
          ) : (
            <button
              type="button"
              class="text-xs text-stone-500 hover:underline"
              hx-post={`/operator/notifications/${item.id}/read`}
              hx-target={`#notif-${item.id}`}
              hx-swap="innerHTML"
            >
              mark read
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

interface BellProps {
  readonly unreadCount: number;
  readonly recent: readonly OperatorNotification[];
}

// The dashboard polls this every 30s. Renders the unread badge +
// the most recent unread headlines so the operator gets a glance
// without leaving the page.
const Bell: FC<BellProps> = ({ unreadCount, recent }) => (
  <div class="flex items-center gap-3">
    {unreadCount > 0 ? (
      <span class="inline-flex items-center gap-1 rounded-full bg-stone-900 px-2 py-0.5 text-xs font-medium text-white">
        {unreadCount} unread
      </span>
    ) : null}
    <a class="text-sm text-stone-700 hover:underline" href="/operator/notifications">
      Notifications
    </a>
    {recent.length > 0 ? (
      <details class="relative">
        <summary class="cursor-pointer text-xs text-stone-500 hover:underline list-none">
          peek
        </summary>
        <div class="absolute right-0 top-6 z-10 w-80 rounded border border-stone-200 bg-white p-3 text-sm shadow">
          <ul class="space-y-2">
            {recent.map((r) => (
              <li key={r.id} class="border-b border-stone-100 pb-2 last:border-0 last:pb-0">
                <p class="font-medium">{r.title}</p>
                <p class="text-stone-600">{r.body}</p>
              </li>
            ))}
          </ul>
        </div>
      </details>
    ) : null}
  </div>
);

function formatRelative(date: Date): string {
  const ms = Date.now() - date.getTime();
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return `${days}d ago`;
}
