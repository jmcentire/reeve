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
import { AGENT_HATS, type AgentHat, canOperatorUseHat } from '../../domain/privilege-context.js';
import type { OperatorRole } from '../../domain/types.js';
import type { PricingBootstrapEnqueue } from '../../jobs/pricing-bootstrap-from-onboarding.js';
import { logger } from '../../observability/logger.js';
import { type ChatTurn, appendChatTurn, listChatTurns } from '../../persistence/operator-chat.js';
import { listActiveOperatorContextCapsules } from '../../persistence/operator-context-capsules.js';
import { getTenantById } from '../../persistence/tenants.js';
import { normalizeForLlm } from '../../transmogrifier/normalize.js';
import { requireAuth } from '../auth/middleware.js';
import { Shell } from '../design/shell.js';
import { OperatorHeader } from './page-chrome.js';
import { ViewRenderer } from './views.js';

export interface OperatorChatRoutesConfig {
  readonly transport: AgentTransport;
  readonly pricingBootstrapEnqueue?: PricingBootstrapEnqueue;
}

// Progressive enhancement (JS convenience, never required — the Send button still
// works without it): Enter submits the composer, Shift+Enter inserts a newline.
// The operator can toggle it off via the checkbox; the preference persists in
// localStorage, default on. Static string, no interpolation.
const ENTER_TO_SEND_JS =
  "(function(){var f=document.getElementById('chat-composer');if(!f)return;" +
  "var t=f.querySelector('textarea'),c=document.getElementById('chat-enter-to-send');" +
  "if(!t||!c)return;var K='reeve.chat.enterToSend',s=localStorage.getItem(K);" +
  "c.checked=s===null?true:s==='1';" +
  "c.addEventListener('change',function(){localStorage.setItem(K,c.checked?'1':'0');});" +
  "t.addEventListener('keydown',function(e){" +
  "if(e.key==='Enter'&&!e.shiftKey&&c.checked){e.preventDefault();" +
  "if(typeof f.requestSubmit==='function'){f.requestSubmit();}" +
  "else{f.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));}}});})();";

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
      // No-JS native submit gets a Post/Redirect/Get back to the full page;
      // htmx gets just the thread fragment to swap in place.
      if (!isHtmx(c)) return c.redirect('/operator/chat', 303);
      const turns = await listChatTurns(auth.tenantId, auth.operator.id, {
        direction: 'asc',
        limit: 50,
      });
      return c.html(<ChatThread turns={turns} />);
    }

    const tenant = await getTenantById(auth.tenantId);
    const tenantName = tenant?.name ?? 'your business';
    const existingTurns = await listChatTurns(auth.tenantId, auth.operator.id, {
      direction: 'asc',
      limit: 50,
    });
    const currentHat = activeHatFromTurns(existingTurns);
    const requestedHat = inferRequestedHat(message);
    const activeHat = requestedHat ?? currentHat;
    const hatSwitchNotice =
      requestedHat && requestedHat !== currentHat
        ? renderHatSwitchNotice(currentHat, requestedHat, auth.operator.role)
        : undefined;
    const contextCapsules = await listActiveOperatorContextCapsules(
      auth.tenantId,
      auth.operator.id,
      {
        recipientHat: activeHat,
      },
    );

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
        activeHat,
        ...(hatSwitchNotice ? { hatSwitchNotice } : {}),
        contextCapsules,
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

    // No-JS native submit → Post/Redirect/Get to the full page (the turns are
    // already persisted); htmx → the thread fragment for an in-place swap.
    if (!isHtmx(c)) return c.redirect('/operator/chat', 303);
    const turns = await listChatTurns(auth.tenantId, auth.operator.id, {
      direction: 'asc',
      limit: 50,
    });
    return c.html(<ChatThread turns={turns} />);
  });

  return app;
}

/** True when the request is an htmx AJAX request (progressive enhancement). */
function isHtmx(c: { req: { header(name: string): string | undefined } }): boolean {
  return c.req.header('HX-Request') !== undefined;
}

export const ChatPage: FC<{
  operatorName: string;
  operatorRole: OperatorRole;
  turns: readonly ChatTurn[];
}> = ({ operatorName, operatorRole, turns }) => (
  <Shell title="Chat · Reeve" htmx="2.0.3" bodyClass="bg-stone-50 text-stone-900 antialiased">
    <OperatorHeader title="Talk to Reeve" operatorName={operatorName} role={operatorRole} />
    <main class="mx-auto flex min-h-screen max-w-3xl flex-col px-4 py-6">
      <p class="text-sm text-stone-600">
        Ask about a customer, look up recent activity, ask how the business is doing, or just have a
        quick conversation. Reeve figures out what you need — no modes to pick.
      </p>

      <section id="chat-thread" class="mt-6 flex-1">
        <ChatThread turns={turns} />
      </section>

      {/* Real no-JS post (method/action) so the composer works with JS off — the
          route persists the turn and 303-redirects back here (Post/Redirect/Get).
          htmx enhances the same endpoint to swap just the thread region. */}
      <form
        id="chat-composer"
        class="mt-4 flex items-end gap-2"
        method="post"
        action="/operator/chat/turn"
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
      <label class="mt-2 flex w-fit items-center gap-2 text-xs text-stone-500">
        <input
          type="checkbox"
          id="chat-enter-to-send"
          class="h-3.5 w-3.5 rounded border-stone-300"
        />
        Press Enter to send · Shift+Enter for a new line
      </label>
      <script
        // biome-ignore lint/security/noDangerouslySetInnerHtml: static client enhancement, no interpolation
        dangerouslySetInnerHTML={{ __html: ENTER_TO_SEND_JS }}
      />
    </main>
  </Shell>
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

export function activeHatFromTurns(turns: readonly ChatTurn[]): AgentHat {
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const payload = turns[i]?.payload as { kind?: unknown; activeHat?: unknown } | undefined;
    if (payload?.kind !== 'hat_switch') continue;
    if (typeof payload.activeHat !== 'string') continue;
    if ((AGENT_HATS as readonly string[]).includes(payload.activeHat)) {
      return payload.activeHat as AgentHat;
    }
  }
  return 'operations';
}

export function inferRequestedHat(message: string): AgentHat | null {
  const normalized = message.toLowerCase();
  if (
    /\b(admin|controls?|control panel|policy|policies|rule|rules|gate|gates|limit|limits)\b/.test(
      normalized,
    ) ||
    /\b(stop booking|don't book|do not book|refund cap|late fee|late fees)\b/.test(normalized)
  ) {
    return 'admin';
  }
  if (
    /\b(finance|financial|invoice|invoices|balance|balances|past due|payment|payments|pricing|price|revenue|refund)\b/.test(
      normalized,
    )
  ) {
    return 'finance';
  }
  if (/\b(operations|ops|booking|schedule|customer|job|jobs|dispatch)\b/.test(normalized)) {
    return 'operations';
  }
  return null;
}

function renderHatSwitchNotice(fromHat: AgentHat, toHat: AgentHat, role: OperatorRole): string {
  if (!canOperatorUseHat(role, toHat)) {
    return `Requested ${toHat} hat from ${fromHat}, but ${role} is not authorized for that hat.`;
  }
  if (privilegeRank(toHat) < privilegeRank(fromHat)) {
    return `Switched from ${fromHat} to ${toHat}. Higher-privilege hidden context was scrubbed; only approved context capsules remain.`;
  }
  return `Switched from ${fromHat} to ${toHat}. I’ll use only tools and context available to that hat.`;
}

function privilegeRank(hat: AgentHat): number {
  switch (hat) {
    case 'operations':
      return 1;
    case 'finance':
      return 2;
    case 'admin':
      return 3;
  }
}
