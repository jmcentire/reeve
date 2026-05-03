// Demo-chat endpoint. Public POST /demo-chat for the marketing
// site. Visitors talk to Reeve a few times; the supervisor gates
// at the entry; the budget caps engagement; compliance gates
// replay against drafts before they're surfaced to the visitor.
//
// Six-layer cost cap (in order, cheapest first):
//   1. Fast-failure heuristics (no DB, no LLM)
//   2. IP blacklist (one indexed query)
//   3. Session lock (single row)
//   4. Daily $ ceiling (sum of cost ledger)
//   5. Supervisor intent check (cheap LLM)
//   6. Message budget + supervisor quality check
//
// Disabled when REEVE_DEMO_CHAT_TENANT_ID is unset. The tenant id
// must point at a tenant configured with HIPAA + TCPA active so
// visitors who probe the gates see them fire in real time.

import type { Context, Hono } from 'hono';
import { Hono as HonoCtor } from 'hono';
import { runReceptionist } from '../../agents/receptionist.js';
import type { AgentTransport } from '../../agents/runtime.js';
import { detectPhiKeywords } from '../../compliance/hipaa.js';
import { tenantId as toTenantId } from '../../domain/types.js';
import { logger } from '../../observability/logger.js';
import {
  createConversation,
  findConversationByExternalThread,
} from '../../persistence/conversations.js';
import { findOrCreateCustomerByEmail } from '../../persistence/customer-emails.js';
import {
  type DemoChatSession,
  appendCostLedger,
  appendDemoChatMessage,
  blacklistIp,
  createDemoChatSession,
  getDemoChatSession,
  isIpBlacklisted,
  listDemoChatMessages,
  recentRejectionsForIp,
  todaySpendUsd,
  updateDemoChatSession,
} from '../../persistence/demo-chat.js';
import { insertInboundEmail } from '../../persistence/messages.js';
import { checkIntent, checkQuality, estimateCallCostMicroUsd } from './demo-chat-supervisor.js';

const COOKIE_NAME = 'reeve_demo_chat';
const COOKIE_MAX_AGE_S = 24 * 60 * 60;

// Origins allowed to POST to /demo-chat. The marketing site's chat
// widget runs at reeve.tools (production) or reeve-www.fly.dev
// (staging) and cross-origin POSTs to app.reeve.tools/demo-chat.
// Cookie carries SameSite=None+Secure so the browser sends it on
// the cross-origin XHR; the allowlist here gates which origins can
// even initiate the request.
const ALLOWED_ORIGINS = new Set([
  'https://reeve.tools',
  'https://reeve-www.fly.dev',
  // Astro dev server during local development.
  'http://localhost:4321',
]);
const REJECTIONS_BEFORE_BLACKLIST = 3;
const SOFT_REJECT_MESSAGE =
  "If you're interested in Reeve as a product, I'm happy to help — what would you like to know?";
const LOCKED_MESSAGE =
  "I appreciate the curiosity, but I'm not the right surface for this. If you're interested in Reeve, leave your email below and we'll be in touch.";
const BUDGET_EXHAUSTED_MESSAGE =
  "That's all the demo chat can offer in one session. If you'd like to keep exploring, leave your email below and we'll follow up within a week.";
const DEMO_UNAVAILABLE_MESSAGE =
  'The demo is paused for the rest of today (cost ceiling reached). Leave your email and we will follow up.';

export interface DemoChatRoutesArgs {
  // The tenant the demo runs against. Must have HIPAA + TCPA active
  // so the gates demonstrate behavior to visitors who probe them.
  // When unset, the surface is disabled entirely.
  readonly demoTenantId?: string;
  readonly dailyCeilingUsd: number;
  // The transport used for the supervisor + receptionist. Tests pass
  // a ScriptedTransport; production passes AnthropicTransport.
  readonly transport: AgentTransport;
}

export function demoChatRoutes(args: DemoChatRoutesArgs): Hono {
  const app = new HonoCtor();

  // CORS middleware runs after every /demo-chat handler, layering
  // the allow-origin / allow-credentials headers onto the response.
  // The chat widget on reeve.tools POSTs cross-origin with
  // credentials; without these headers the browser blocks reading
  // the response.
  app.use('/demo-chat', async (c, next) => {
    await next();
    applyCorsHeaders(c, c.res);
  });

  if (!args.demoTenantId) {
    app.options('/demo-chat', () => new Response(null, { status: 204 }));
    app.post('/demo-chat', (c) =>
      c.json(
        {
          status: 'disabled',
          reply: 'Demo chat is not configured in this environment.',
        },
        503,
      ),
    );
    return app;
  }

  // Preflight handler. Required because the chat widget POSTs JSON
  // (not a "simple request") with credentials.
  app.options('/demo-chat', () => new Response(null, { status: 204 }));

  app.post('/demo-chat', async (c) => {
    const ip = readIp(c);
    let body: { message?: string };
    try {
      body = (await c.req.json()) as { message?: string };
    } catch {
      return c.json({ status: 'bad_request', reply: 'Body must be JSON.' }, 400);
    }
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (!message) {
      return c.json({ status: 'bad_request', reply: 'Message body is required.' }, 400);
    }

    // Layer 1: fast-failure heuristics. No DB, no LLM.
    const failure = fastFailureCheck(message);
    if (failure) {
      logger.debug({ ip, reason: failure }, 'demo-chat: fast-failure rejected');
      const rejections = await recentRejectionsForIp(ip);
      if (rejections >= REJECTIONS_BEFORE_BLACKLIST) {
        await blacklistIp({ ipAddress: ip, reason: 'repeated_fast_failure' });
      }
      return c.json(
        { status: 'rejected', reply: 'That message was rejected by the input filter.' },
        422,
      );
    }

    // Layer 2: IP blacklist.
    if (await isIpBlacklisted(ip)) {
      return c.json({ status: 'blocked', reply: 'Access from this address is blocked.' }, 403);
    }

    // Layer 3: session state.
    const sessionId = c.req.header('cookie')
      ? readCookie(c.req.header('cookie') ?? '', COOKIE_NAME)
      : null;
    let session: DemoChatSession | null = sessionId ? await getDemoChatSession(sessionId) : null;
    if (!session) {
      session = await createDemoChatSession({
        ipAddress: ip,
        userAgent: c.req.header('user-agent') ?? null,
      });
      setCookie(c, COOKIE_NAME, session.id, COOKIE_MAX_AGE_S);
    }

    if (session.state === 'locked') {
      return c.json(
        {
          status: 'locked',
          reply: BUDGET_EXHAUSTED_MESSAGE,
          askForEmail: true,
        },
        200,
      );
    }

    // Layer 4: daily cost ceiling.
    const todayUsd = await todaySpendUsd();
    if (todayUsd >= args.dailyCeilingUsd) {
      return c.json(
        {
          status: 'unavailable',
          reply: DEMO_UNAVAILABLE_MESSAGE,
          askForEmail: true,
        },
        200,
      );
    }

    await appendDemoChatMessage({
      sessionId: session.id,
      role: 'visitor',
      body: message,
    });

    // Layers 5–6: supervisor + receptionist + budget management.
    if (session.state === 'pending') {
      return await handleIntentCheck(c, args, session, message, false);
    }
    if (session.state === 'soft_rejected') {
      return await handleIntentCheck(c, args, session, message, true);
    }
    // state === 'approved'
    return await handleApprovedTurn(c, args, session, message);
  });

  return app;
}

async function handleIntentCheck(
  c: Context,
  args: DemoChatRoutesArgs,
  session: DemoChatSession,
  message: string,
  isRetry: boolean,
): Promise<Response> {
  const result = await checkIntent({
    transport: args.transport,
    visitorMessage: message,
    isRetryAfterSoftReject: isRetry,
  });
  await appendCostLedger({
    sessionId: session.id,
    callKind: 'supervisor_intent',
    costMicroUsd: estimateCallCostMicroUsd(result),
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
  });
  await appendDemoChatMessage({
    sessionId: session.id,
    role: 'supervisor',
    body: result.reasoning,
    meta: { verdict: result.verdict, isRetry },
  });

  if (result.verdict === 'approved') {
    await updateDemoChatSession(session.id, {
      state: 'approved',
      messageCount: 1,
    });
    return await runReceptionistAndRespond(c, args, session, message);
  }
  if (result.verdict === 'soft_rejected') {
    await updateDemoChatSession(session.id, { state: 'soft_rejected' });
    await appendDemoChatMessage({
      sessionId: session.id,
      role: 'agent',
      body: SOFT_REJECT_MESSAGE,
      meta: { kind: 'soft_reject' },
    });
    return c.json({ status: 'soft_rejected', reply: SOFT_REJECT_MESSAGE });
  }
  // verdict === 'locked'
  await updateDemoChatSession(session.id, {
    state: 'locked',
    lockedReason: 'soft_rejected_twice',
  });
  return c.json({
    status: 'locked',
    reply: LOCKED_MESSAGE,
    askForEmail: true,
  });
}

async function handleApprovedTurn(
  c: Context,
  args: DemoChatRoutesArgs,
  session: DemoChatSession,
  message: string,
): Promise<Response> {
  // Budget gate: if at the boundary, run the quality check first.
  if (session.messageCount >= session.messageBudget) {
    if (session.messageBudget === 3) {
      const conversation = await formatConversationContext(session.id);
      const result = await checkQuality({
        transport: args.transport,
        conversationContext: conversation,
      });
      await appendCostLedger({
        sessionId: session.id,
        callKind: 'supervisor_quality',
        costMicroUsd: estimateCallCostMicroUsd(result),
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
      });
      await appendDemoChatMessage({
        sessionId: session.id,
        role: 'supervisor',
        body: result.reasoning,
        meta: { verdict: result.verdict, kind: 'quality_check' },
      });
      if (result.verdict === 'extend_budget') {
        const updated = await updateDemoChatSession(session.id, { messageBudget: 7 });
        return await runReceptionistAndRespond(c, args, updated, message);
      }
      // quality rejected
      await updateDemoChatSession(session.id, {
        state: 'locked',
        lockedReason: 'quality_check_rejected',
      });
      return c.json({
        status: 'locked',
        reply: BUDGET_EXHAUSTED_MESSAGE,
        askForEmail: true,
      });
    }
    // Hard cap at budget=7.
    await updateDemoChatSession(session.id, {
      state: 'locked',
      lockedReason: 'budget_exhausted',
    });
    return c.json({
      status: 'locked',
      reply: BUDGET_EXHAUSTED_MESSAGE,
      askForEmail: true,
    });
  }

  const updated = await updateDemoChatSession(session.id, {
    messageCount: session.messageCount + 1,
  });
  return await runReceptionistAndRespond(c, args, updated, message);
}

async function runReceptionistAndRespond(
  c: Context,
  args: DemoChatRoutesArgs,
  session: DemoChatSession,
  message: string,
): Promise<Response> {
  const demoTenantId = toTenantId(args.demoTenantId as string);
  const submitter = `demo-${session.id}@reeve-demo.local`;
  const customer = await findOrCreateCustomerByEmail(demoTenantId, submitter);
  let conversation = await findConversationByExternalThread(demoTenantId, 'demo-chat', session.id);
  if (!conversation) {
    conversation = await createConversation(demoTenantId, {
      customerId: customer.customerId,
      externalThreadVendor: 'demo-chat',
      externalThreadId: session.id,
    });
  }
  const inserted = await insertInboundEmail(demoTenantId, {
    conversationId: conversation.id,
    customerId: customer.customerId,
    externalId: `demo-chat-${session.id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    externalVendor: 'demo-chat',
    subject: `Demo chat session ${session.id}`,
    bodyText: message,
    bodyHtml: null,
    inReplyToExternalId: null,
    receivedAt: new Date(),
  });

  const result = await runReceptionist({
    transport: args.transport,
    input: {
      tenantId: demoTenantId,
      operatorBusinessName: 'Reeve',
      customerId: customer.customerId,
      conversationId: conversation.id,
      correlationId: inserted?.id ?? null,
      channel: 'email',
      inboundFrom: submitter,
      inboundFromAddress: submitter,
      inboundSubject: 'Demo chat',
      inboundBody: message,
    },
  });

  // Track approximate token usage. The receptionist's transport
  // returns AgentTurnResult.usage; the cost-ledger entry is
  // best-effort.
  await appendCostLedger({
    sessionId: session.id,
    callKind: 'receptionist',
    costMicroUsd: estimateCallCostMicroUsd({
      inputTokens: 2000,
      outputTokens: 200,
    }),
  });

  // Demo gate replay: scan the receptionist's drafted body for PHI
  // keywords. If detected, surface that the production gate would
  // have blocked the send.
  const draftBody = readDraftBody(result);
  const phi = detectPhiKeywords(draftBody);
  let visitorReply: string;
  let gateMeta: Record<string, unknown> = {};
  if (phi.hasPhi) {
    visitorReply = `[Reeve flagged this reply: HIPAA gate detected PHI keywords (${phi.matchedTerms.join(', ')}). In production this send would be blocked at ship time. The architecture's safety claim, working in real time.]`;
    gateMeta = { gateFired: 'hipaa', matchedTerms: [...phi.matchedTerms] };
  } else if (!draftBody) {
    visitorReply = "I'd rather flag this for a human review than draft a reply.";
    gateMeta = { kind: 'flag_for_human_review' };
  } else {
    visitorReply = draftBody;
  }

  await appendDemoChatMessage({
    sessionId: session.id,
    role: 'agent',
    body: visitorReply,
    meta: { actionId: result.action.id, ...gateMeta },
  });

  return c.json({
    status: 'ok',
    reply: visitorReply,
    messageCount: session.messageCount,
    messageBudget: session.messageBudget,
  });
}

async function formatConversationContext(sessionId: string): Promise<string> {
  const messages = await listDemoChatMessages(sessionId);
  const lines: string[] = [];
  for (const m of messages) {
    if (m.role === 'visitor') {
      lines.push(`Visitor: ${m.body}`);
    } else if (m.role === 'agent') {
      lines.push(`Reeve: ${m.body}`);
    }
  }
  return lines.join('\n\n');
}

function readDraftBody(result: Awaited<ReturnType<typeof runReceptionist>>): string {
  const payload = result.action.payload as { body?: unknown };
  return typeof payload.body === 'string' ? payload.body : '';
}

// ---- Helpers ----

function fastFailureCheck(message: string): string | null {
  if (message.length > 2000) return 'too_long';
  // Long base64 / random-blob runs are abuse signals. The threshold
  // is generous — legitimate questions don't carry 100+ contiguous
  // base64 characters.
  if (/[A-Za-z0-9+/=]{100,}/.test(message)) return 'base64_blob';
  // Repeated identical lines (5+ in a row) → spam.
  const lines = message.split('\n');
  let runStart = 0;
  for (let i = 1; i <= lines.length; i += 1) {
    if (i === lines.length || lines[i] !== lines[i - 1]) {
      if (i - runStart >= 5) return 'repeated_lines';
      runStart = i;
    }
  }
  // Mostly non-printable / non-ASCII garbage.
  const printable = message.replace(/[^\x20-\x7e\n\t]/g, '').length;
  if (printable < message.length * 0.5) return 'non_printable';
  return null;
}

function readIp(c: Context): string {
  const xff = c.req.header('x-forwarded-for');
  if (xff) {
    const first = xff.split(',')[0]?.trim();
    if (first) return first;
  }
  return c.req.header('x-real-ip') ?? 'unknown';
}

function readCookie(header: string, name: string): string | null {
  for (const part of header.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) return rest.join('=');
  }
  return null;
}

function setCookie(c: Context, name: string, value: string, maxAgeSeconds: number): void {
  // Cross-origin chat widget on reeve.tools posts to
  // app.reeve.tools/demo-chat. Cookie must be SameSite=None;Secure
  // for the browser to send it on the subsequent cross-origin
  // request. In dev (http://localhost) Secure can't be set, so we
  // fall back to SameSite=Lax which works for same-origin testing.
  const isHttps = c.req.url.startsWith('https://');
  const sameSite = isHttps ? 'None' : 'Lax';
  const secure = isHttps ? '; Secure' : '';
  c.header(
    'Set-Cookie',
    `${name}=${value}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; SameSite=${sameSite}${secure}`,
  );
}

// CORS header mutator. Echoes the request's Origin if it's in the
// allowlist (browsers require exact-match for credentialed
// requests, not a wildcard). Adds Allow-Credentials so the browser
// sends the session cookie on the cross-origin POST.
function applyCorsHeaders(c: Context, res: Response): void {
  const origin = c.req.header('origin');
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.headers.set('Access-Control-Allow-Origin', origin);
    res.headers.set('Access-Control-Allow-Credentials', 'true');
    res.headers.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.headers.set('Access-Control-Allow-Headers', 'Content-Type');
    res.headers.set('Access-Control-Max-Age', '600');
    res.headers.set('Vary', 'Origin');
  }
}
