// Operator chat UI. Server-rendered Hono JSX with Tailwind CDN + HTMX.
// The page renders the full transcript on every full GET; the message
// form posts to /operator/chat/turn which appends both the operator
// turn and the agent's response, then returns the full updated thread
// for HTMX to swap in.
//
// The agent transport is injected via buildOperatorChatRoutes so tests
// (and future per-tenant model selection) don't have to monkey-patch.

import { Hono } from 'hono';
import type { FC } from 'hono/jsx';
import { runOperatorTurn } from '../../agents/operator.js';
import type { AgentTransport } from '../../agents/runtime.js';
import type { PricingBootstrapEnqueue } from '../../jobs/pricing-bootstrap-from-onboarding.js';
import { logger } from '../../observability/logger.js';
import { type ChatTurn, appendChatTurn, listChatTurns } from '../../persistence/operator-chat.js';
import { getTenantById } from '../../persistence/tenants.js';
import { normalizeForLlm } from '../../transmogrifier/normalize.js';
import { requireAuth } from '../auth/middleware.js';
import { ViewRenderer } from './views.js';

export interface OperatorChatRoutesConfig {
  readonly transport: AgentTransport;
  readonly pricingBootstrapEnqueue?: PricingBootstrapEnqueue;
}

export function operatorChatRoutes(config: OperatorChatRoutesConfig): Hono {
  const app = new Hono();

  app.get('/operator/chat', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    const turns = await listChatTurns(auth.tenantId, auth.operator.id, {
      direction: 'asc',
      limit: 50,
    });
    return c.html(
      <ChatPage
        operatorName={auth.operator.displayName}
        operatorRole={auth.operator.role}
        turns={turns}
      />,
    );
  });

  // HTMX endpoint: append operator turn → run agent → append agent turn,
  // return the thread region for swap-in.
  app.post('/operator/chat/turn', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    const form = await c.req.formData();
    const message = (form.get('message') ?? '').toString().trim();
    if (!message) {
      const turns = await listChatTurns(auth.tenantId, auth.operator.id, {
        direction: 'asc',
        limit: 50,
      });
      return c.html(<ChatThread turns={turns} />);
    }

    const tenant = await getTenantById(auth.tenantId);
    const tenantName = tenant?.name ?? 'your business';

    // Register normalization (#91): when the operator types in casual
    // register ("yo can u check on bob?"), Claude Opus is empirically
    // ~19% less accurate than on the same intent in direct register.
    // Rewrite the message before sending it to the agent. The
    // operator's original phrasing is still recorded in the chat
    // transcript via runOperatorTurn → appendChatTurn so the audit
    // log preserves the wording the operator actually used.
    const normalized = normalizeForLlm(message);
    if (normalized.detected !== 'direct' && normalized.rewrites > 0) {
      logger.debug(
        {
          tenantId: auth.tenantId,
          operatorId: auth.operator.id,
          detected: normalized.detected,
          rewrites: normalized.rewrites,
        },
        'operator chat: register-normalized input before agent run',
      );
    }

    try {
      await runOperatorTurn({
        transport: config.transport,
        tenantId: auth.tenantId,
        tenantName,
        operatorId: auth.operator.id,
        operatorRole: auth.operator.role,
        operatorMessage: message,
        operatorMessageNormalized: normalized.output,
        registerSystemAddendum: normalized.systemPromptAddendum,
        ...(config.pricingBootstrapEnqueue
          ? { pricingBootstrapEnqueue: config.pricingBootstrapEnqueue }
          : {}),
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      logger.error({ err: reason, tenantId: auth.tenantId }, 'operator chat turn failed');
      // Surface the failure as a system turn so the operator sees what
      // happened rather than getting silent darkness.
      await appendChatTurn(auth.tenantId, {
        operatorId: auth.operator.id,
        role: 'system',
        content: `Something went wrong handling that turn: ${reason}`,
      });
    }

    const turns = await listChatTurns(auth.tenantId, auth.operator.id, {
      direction: 'asc',
      limit: 50,
    });
    return c.html(<ChatThread turns={turns} />);
  });

  return app;
}

const ChatPage: FC<{
  operatorName: string;
  operatorRole: string;
  turns: readonly ChatTurn[];
}> = ({ operatorName, operatorRole, turns }) => (
  <html lang="en">
    <head>
      <meta charSet="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>Chat · Reeve</title>
      <script src="https://cdn.tailwindcss.com" />
      <script src="https://unpkg.com/htmx.org@2.0.3" />
    </head>
    <body class="bg-stone-50 text-stone-900 antialiased">
      <main class="mx-auto flex min-h-screen max-w-3xl flex-col px-4 py-6">
        <header class="flex items-baseline justify-between">
          <h1 class="text-2xl font-semibold">Chat with reeve</h1>
          <nav class="flex items-baseline gap-4">
            <a class="text-sm text-stone-500 hover:underline" href="/operator/review-queue">
              review queue ↗
            </a>
            {operatorRole === 'owner' ? (
              <a class="text-sm text-stone-500 hover:underline" href="/operator/roles">
                roles ↗
              </a>
            ) : null}
          </nav>
        </header>
        <p class="mt-1 text-sm text-stone-600">
          Signed in as {operatorName}. Ask about a customer, look up recent activity, or have a
          quick conversation about how things are going.
        </p>

        <section id="chat-thread" class="mt-6 flex-1">
          <ChatThread turns={turns} />
        </section>

        <form
          class="mt-4 flex items-end gap-2"
          hx-post="/operator/chat/turn"
          hx-target="#chat-thread"
          hx-swap="innerHTML"
          hx-on--after-request="this.querySelector('textarea').value = ''"
        >
          <textarea
            class="min-h-[3rem] flex-1 resize-y rounded-md border border-stone-300 bg-white p-2 text-sm focus:border-stone-500 focus:outline-none"
            name="message"
            placeholder="Ask about a customer, or just say hi…"
            required
          />
          <button
            type="submit"
            class="rounded-md bg-stone-900 px-4 py-2 text-sm font-medium text-white hover:bg-stone-800"
          >
            Send
          </button>
        </form>
      </main>
    </body>
  </html>
);

const ChatThread: FC<{ turns: readonly ChatTurn[] }> = ({ turns }) => (
  <ul class="flex flex-col gap-3">
    {turns.length === 0 ? (
      <li class="rounded-md border border-dashed border-stone-300 bg-white p-4 text-sm text-stone-500">
        No messages yet. Start by asking about a customer — try the email of someone who's been in
        touch, or a name like "Bob".
      </li>
    ) : null}
    {turns.map((t) => (
      <li key={t.id}>
        <ChatBubble turn={t} />
      </li>
    ))}
  </ul>
);

const ChatBubble: FC<{ turn: ChatTurn }> = ({ turn }) => {
  if (turn.role === 'operator') {
    return (
      <div class="flex justify-end">
        <div class="max-w-[75%] rounded-2xl bg-stone-900 px-4 py-2 text-sm text-white">
          <pre class="whitespace-pre-wrap font-sans">{turn.content}</pre>
        </div>
      </div>
    );
  }
  if (turn.role === 'agent') {
    const view = (turn.payload as { view?: unknown }).view;
    return (
      <div class="flex justify-start">
        <div class="max-w-[80%]">
          <div class="rounded-2xl bg-white px-4 py-2 text-sm text-stone-900 shadow-sm">
            <pre class="whitespace-pre-wrap font-sans">{turn.content}</pre>
          </div>
          {view ? <ViewRenderer view={view} /> : null}
        </div>
      </div>
    );
  }
  return (
    <div class="flex justify-center">
      <div class="rounded-md bg-amber-50 px-3 py-1 text-xs text-amber-900">{turn.content}</div>
    </div>
  );
};
