// End-to-end test of the operator notification surface (slice #3).
// Drives the real Hono app + real Postgres + a MemoryEmailSender.
// Verifies: insert → bell + inbox page; mark-read fragment; mark-all
// fragment; preferences toggle saves and persists across reloads.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MemoryEmailSender } from '../../src/adapters/email/memory.js';
import type { AgentTransport, AgentTurnArgs, AgentTurnResult } from '../../src/agents/runtime.js';
import { closeAuthPool } from '../../src/persistence/auth-pool.js';
import { insertOperatorNotification } from '../../src/persistence/operator-notifications.js';
import { lookupOperatorByEmail } from '../../src/persistence/operators.js';
import { createAuthFlows } from '../../src/web/auth/flows.js';
import { buildApp } from '../../src/web/server.js';
import { closeAllPools } from '../integration/_helpers/db-test-fixtures.js';

const BASE = 'http://localhost:8082';

class StubTransport implements AgentTransport {
  async run(_args: AgentTurnArgs): Promise<AgentTurnResult> {
    void _args;
    return {
      toolUses: [],
      text: 'ok',
      stopReason: 'end_turn',
      usage: { inputTokens: 1, outputTokens: 1 },
    };
  }
}

function mustBeDefined<T>(value: T | undefined | null, label = 'value'): T {
  if (value === undefined || value === null) throw new Error(`${label} was undefined/null`);
  return value;
}

let emailSender: MemoryEmailSender;
let app: ReturnType<typeof buildApp>;

beforeAll(() => {
  emailSender = new MemoryEmailSender();
  const flows = createAuthFlows({ emailSender, baseUrl: BASE });
  app = buildApp({
    emailSender,
    authFlows: flows,
    baseUrl: BASE,
    secureCookies: false,
    agentTransport: new StubTransport(),
  });
});

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

beforeEach(() => {
  emailSender.reset();
});

const uniq = (label: string) =>
  `${label}-${Math.random().toString(36).slice(2, 10)}@example.invalid`;

interface AuthResult {
  readonly cookie: string;
  readonly tenantId: string;
  readonly operatorId: string;
}

async function signUpAndAuthenticate(label: string): Promise<AuthResult> {
  const email = uniq(label);
  await app.request('/signup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      email,
      business_name: `${label} Plumbing`,
      display_name: `${label} Owner`,
    }),
  });
  const sent = mustBeDefined(emailSender.findLastTo(email));
  const tokenMatch = sent.text.match(/token=([A-Za-z0-9_-]+)/);
  const token = mustBeDefined(tokenMatch?.[1]);
  const verifyRes = await app.request(`/auth/verify?token=${encodeURIComponent(token)}`);
  const setCookie = mustBeDefined(verifyRes.headers.get('Set-Cookie'));
  const m = setCookie.match(/^([^=]+)=([^;]+)/);
  const cookieName = mustBeDefined(m?.[1]);
  const cookieValue = mustBeDefined(m?.[2]);
  const op = mustBeDefined(await lookupOperatorByEmail(email));
  return {
    cookie: `${cookieName}=${cookieValue}`,
    tenantId: op.tenantId,
    operatorId: op.id,
  };
}

describe('GET /operator/notifications/bell', () => {
  it('shows zero unread initially', async () => {
    const owner = await signUpAndAuthenticate('bell-empty');
    const res = await app.request('/operator/notifications/bell', {
      headers: { Cookie: owner.cookie },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Notifications');
    expect(html).not.toContain('unread');
  });

  it('shows the unread count after a row lands', async () => {
    const owner = await signUpAndAuthenticate('bell-unread');
    await insertOperatorNotification(owner.tenantId as never, {
      operatorId: owner.operatorId as never,
      notificationType: 'action_needs_review',
      title: 'New email reply needs your review',
      body: 'The receptionist drafted a reply.',
    });
    const res = await app.request('/operator/notifications/bell', {
      headers: { Cookie: owner.cookie },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('1 unread');
  });
});

describe('GET /operator/notifications (retired surface → To Do)', () => {
  // The standalone Notifications inbox page folded into the review queue
  // ("To Do"); the full-page GET now redirects there. Persistence + the
  // mark-read fragment endpoints below are untouched.
  it('redirects the full inbox page to the review queue', async () => {
    const owner = await signUpAndAuthenticate('notif-redirect');
    const res = await app.request('/operator/notifications', {
      headers: { Cookie: owner.cookie },
    });
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/operator/review-queue');
  });
});

describe('notification fragments still operate on the store', () => {
  it('mark-read flips a row to read via the fragment endpoint', async () => {
    const owner = await signUpAndAuthenticate('inbox');
    const inserted = await insertOperatorNotification(owner.tenantId as never, {
      operatorId: owner.operatorId as never,
      notificationType: 'action_needs_review',
      title: 'New email reply needs your review',
      body: 'b',
    });
    const post = await app.request(`/operator/notifications/${inserted.id}/read`, {
      method: 'POST',
      headers: { Cookie: owner.cookie },
    });
    expect(post.status).toBe(200);
    const fragment = await post.text();
    // The row fragment after read shows the read marker, no "mark read" button.
    expect(fragment).toContain('read');
    expect(fragment).not.toContain('mark read');
  });

  it('mark-all-read clears every unread row via the fragment endpoint', async () => {
    const owner = await signUpAndAuthenticate('readall');
    for (let i = 0; i < 3; i += 1) {
      await insertOperatorNotification(owner.tenantId as never, {
        operatorId: owner.operatorId as never,
        notificationType: 'action_needs_review',
        title: `t${i}`,
        body: 'b',
      });
    }
    const post = await app.request('/operator/notifications/read-all', {
      method: 'POST',
      headers: { Cookie: owner.cookie },
    });
    expect(post.status).toBe(200);
    const fragment = await post.text();
    // Every row is now read: no per-row "mark read" buttons remain.
    expect(fragment).not.toContain('mark read');
  });
});

describe('POST /operator/settings/notifications', () => {
  it('toggles a preference cell and the new state survives reload', async () => {
    const owner = await signUpAndAuthenticate('prefs');
    // Default for action_needs_review:email is "on". Toggle off.
    const post = await app.request('/operator/settings/notifications', {
      method: 'POST',
      headers: {
        Cookie: owner.cookie,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        notification_type: 'action_needs_review',
        channel: 'email',
        enabled: 'false',
      }),
    });
    expect(post.status).toBe(200);
    const fragment = await post.text();
    // Fragment shows "off" — single cell, no full page.
    expect(fragment).toContain('off');

    // Reload: the cell still says off.
    const get = await app.request('/operator/settings', {
      headers: { Cookie: owner.cookie },
    });
    const html = await get.text();
    // Search the cell with the matching id and look at its label.
    const cellMatch = html.match(/id="pref-action_needs_review-email"[\s\S]*?>(on|off)</);
    expect(cellMatch?.[1]).toBe('off');
  });

  it('rejects an unknown notification_type with 400', async () => {
    const owner = await signUpAndAuthenticate('prefs-junk');
    const res = await app.request('/operator/settings/notifications', {
      method: 'POST',
      headers: {
        Cookie: owner.cookie,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        notification_type: 'totally_made_up',
        channel: 'email',
        enabled: 'false',
      }),
    });
    expect(res.status).toBe(400);
  });
});
