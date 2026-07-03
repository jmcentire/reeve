// Golden snapshots for the highest-traffic server-rendered pages, after the
// design-system Shell migration (plan 05, Phase 1).
//
// These page components are pure given props, so we render them directly
// (no DB, no Hono app) by invoking the FC and stringifying the result. Each
// snapshot is written to ./snapshots/<page>.html via toMatchFileSnapshot.
//
// SCOPE NOTE: Phase 0 and Phase 1 shipped together, so these goldens capture
// the POST-migration output. The zero-pixel guarantee for the BODY rests on
// (a) verbatim body moves (the wrapper-only edits never touched body content
// or ids) and (b) known-ids.test.ts (the hard id guard). These goldens pin the
// canonical <Shell> head + each page's body chrome (including its anchor ids)
// going forward. Fixtures use empty collections so the STATIC chrome — where
// every htmx anchor id lives — renders deterministically.
//
// Pages covered by FULL golden snapshot: dashboard, chat, review-queue,
// witness-inbox, tickets, booking, profile, team, customers.
// Every other page's ids are guarded by known-ids.test.ts (source scan).

import { describe, expect, it } from 'vitest';
import { customerId, operatorId, tenantId } from '../../../src/domain/types.js';
import { ChatPage } from '../../../src/web/operator/chat.js';
import { CustomerProfilePage, CustomersListPage } from '../../../src/web/operator/customers.js';
import { DashboardPage } from '../../../src/web/operator/dashboard.js';
import { ReviewQueuePage } from '../../../src/web/operator/review-queue.js';
import { TeamPage } from '../../../src/web/operator/team.js';
import { TicketsPage } from '../../../src/web/operator/tickets.js';
import { WitnessInboxPage } from '../../../src/web/operator/witness-inbox.js';
import { BookingPage } from '../../../src/web/public/booking.js';
import { ProfilePage } from '../../../src/web/public/profile.js';

async function renderToHtml(node: unknown): Promise<string> {
  const value = (node as { toString(): string | Promise<string> }).toString();
  return typeof value === 'string' ? value : await value;
}

const profileFixture = {
  id: 'profile-1',
  tenantId: tenantId('tenant-1'),
  slug: 'acme-plumbing',
  tagline: 'We fix pipes fast',
  description: 'Acme Plumbing serves the greater metro area.',
  services: [{ name: 'Drain cleaning', description: 'Fast, guaranteed.' }],
  faqs: [],
  isPublished: true,
  onboardingBannerDismissed: true,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
};

const customerFixture = {
  id: customerId('customer-1'),
  displayName: 'Bob Vance',
  status: 'active',
  mergedIntoId: null,
  emails: ['bob@example.com'],
  phones: ['+15551234567'],
  messageCount: 3,
  voiceCallCount: 1,
};

const customerListFixture = {
  id: customerId('customer-1'),
  displayName: 'Bob Vance',
  status: 'active' as const,
  primaryContact: 'bob@example.com',
  lastActivityAt: new Date('2026-01-02T00:00:00.000Z'),
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
};

describe('rendered page goldens (post-Shell-migration)', () => {
  it('dashboard', async () => {
    const html = await renderToHtml(
      DashboardPage({
        operatorName: 'Ada',
        operatorRole: 'owner',
        skills: [],
        apprenticeReachable: false,
        stories: [],
        vigil: { status: 'unreachable', reason: 'vigil not configured' },
      }),
    );
    expect(html).toContain('<script src="https://cdn.tailwindcss.com">');
    expect(html).toContain('https://unpkg.com/htmx.org@1.9.10');
    expect(html).toContain('id="dashboard-bell"');
    await expect(html).toMatchFileSnapshot('./snapshots/dashboard.html');
  });

  it('chat', async () => {
    const html = await renderToHtml(
      ChatPage({ operatorName: 'Ada', operatorRole: 'owner', activeHat: 'operations', turns: [] }),
    );
    expect(html).toContain('https://unpkg.com/htmx.org@2.0.3');
    expect(html).toContain('id="chat-thread"');
    expect(html).toContain('hx-target="#chat-thread"');
    expect(html).toContain('bg-stone-50 text-stone-900 antialiased');
    await expect(html).toMatchFileSnapshot('./snapshots/chat.html');
  });

  it('review-queue', async () => {
    const html = await renderToHtml(
      ReviewQueuePage({
        actions: [],
        operatorName: 'Ada',
        operatorRole: 'owner',
        viewerOperatorId: operatorId('operator-1'),
        businessName: 'Acme Plumbing',
      }),
    );
    expect(html).toContain('https://unpkg.com/htmx.org@2.0.3');
    expect(html).toContain('id="queue-list"');
    await expect(html).toMatchFileSnapshot('./snapshots/review-queue.html');
  });

  it('witness-inbox', async () => {
    const html = await renderToHtml(
      WitnessInboxPage({ operatorName: 'Ada', operatorRole: 'owner', decisions: [] }),
    );
    expect(html).toContain('<title>Witness Inbox — Reeve</title>');
    // no htmx tag on this page
    expect(html).not.toContain('unpkg.com/htmx');
    await expect(html).toMatchFileSnapshot('./snapshots/witness-inbox.html');
  });

  it('tickets', async () => {
    const html = await renderToHtml(
      TicketsPage({ tickets: [], operatorName: 'Ada', operatorRole: 'owner', currentFilter: null }),
    );
    expect(html).toContain('<title>Tickets · Reeve</title>');
    expect(html).toContain('https://unpkg.com/htmx.org@2.0.3');
    await expect(html).toMatchFileSnapshot('./snapshots/tickets.html');
  });

  it('booking', async () => {
    const html = await renderToHtml(
      BookingPage({
        slug: 'acme-plumbing',
        tenantName: 'Acme Plumbing',
        services: [],
        contactPhone: null,
        contactEmail: null,
        baseUrl: 'https://reeve.test',
      }),
    );
    // head-slot extras preserved
    expect(html).toContain('rel="canonical"');
    expect(html).toContain('name="robots"');
    // form-field ids preserved
    for (const id of ['service', 'preferred_window_text', 'name', 'email', 'phone', 'notes']) {
      expect(html).toContain(`id="${id}"`);
    }
    await expect(html).toMatchFileSnapshot('./snapshots/booking.html');
  });

  it('profile', async () => {
    const html = await renderToHtml(
      ProfilePage({
        profile: profileFixture,
        tenantName: 'Acme Plumbing',
        hoursText: 'Mon–Fri 9–5',
        contactEmail: 'hello@example.com',
        contactPhone: '+15551234567',
        baseUrl: 'https://reeve.test',
        jsonLd: '{"@context":"https://schema.org","@type":"LocalBusiness"}',
      }),
    );
    // head-slot extras (canonical/OG/JSON-LD) preserved
    expect(html).toContain('rel="canonical"');
    expect(html).toContain('property="og:title"');
    expect(html).toContain('application/ld+json');
    expect(html).toContain('"@type":"LocalBusiness"');
    await expect(html).toMatchFileSnapshot('./snapshots/profile.html');
  });

  it('team', async () => {
    const html = await renderToHtml(
      TeamPage({
        operators: [],
        invites: [],
        tenantName: 'Acme',
        currentOperatorId: operatorId('operator-1'),
        operatorName: 'Ada',
        operatorRole: 'owner',
      }),
    );
    expect(html).toContain('id="team-section"');
    expect(html).toContain('hx-target="#team-section"');
    await expect(html).toMatchFileSnapshot('./snapshots/team.html');
  });

  it('customers', async () => {
    const html = await renderToHtml(
      CustomerProfilePage({
        summary: customerFixture,
        operatorName: 'Ada',
        operatorRole: 'owner',
        complianceEnabled: true,
      }),
    );
    expect(html).toContain('id="delete-result"');
    expect(html).toContain('hx-target="#delete-result"');
    await expect(html).toMatchFileSnapshot('./snapshots/customers.html');
  });

  it('customers-list', async () => {
    const html = await renderToHtml(
      CustomersListPage({
        customers: [customerListFixture],
        operatorName: 'Ada',
        operatorRole: 'owner',
      }),
    );
    expect(html).toContain('href="/operator/customers/customer-1"');
    expect(html).toContain('Bob Vance');
    await expect(html).toMatchFileSnapshot('./snapshots/customers-list.html');
  });
});
