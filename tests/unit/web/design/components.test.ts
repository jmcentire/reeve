// Unit tests for the Zen-Garden component library (plan 05, Phase 0).
//
// For each library component: render it (pure, no DB) and assert (1) the
// expected SEMANTIC structure + stable anchor class/id, (2) accessibility wiring
// where relevant, (3) ZERO Tailwind utility classes (reusing the exact detector
// the style-policy gate uses), and (4) no framework/JS is required to render.
// Finally: every declared component color pair passes the WCAG-AA contrast gate
// (the same rules.ts engine the contract gate uses).

import { describe, expect, it } from 'vitest';
import { findUtilityClasses } from '../../../../ops/scripts/check-style-policy.js';
import { ActionCard } from '../../../../src/web/design/components/action-card.js';
import { BackLink } from '../../../../src/web/design/components/back-link.js';
import { Badge } from '../../../../src/web/design/components/badge.js';
import { Button } from '../../../../src/web/design/components/button.js';
import { Callout } from '../../../../src/web/design/components/callout.js';
import { Card } from '../../../../src/web/design/components/card.js';
import { DataList } from '../../../../src/web/design/components/data-list.js';
import { EmptyState } from '../../../../src/web/design/components/empty-state.js';
import { FilterTabs } from '../../../../src/web/design/components/filter-tabs.js';
import { FormField } from '../../../../src/web/design/components/form-field.js';
import { componentStyles } from '../../../../src/web/design/components/index.js';
import { Nav } from '../../../../src/web/design/components/nav.js';
import { PageHeader } from '../../../../src/web/design/components/page-header.js';
import { Page } from '../../../../src/web/design/components/page.js';
import { ReviewQueueItem } from '../../../../src/web/design/components/review-queue-item.js';
import { Section } from '../../../../src/web/design/components/section.js';
import { Select } from '../../../../src/web/design/components/select.js';
import { Table } from '../../../../src/web/design/components/table.js';
import { Textarea } from '../../../../src/web/design/components/textarea.js';
import { WCAG_AA } from '../../../../src/web/design/rules.js';

async function render(node: unknown): Promise<string> {
  const value = (node as { toString(): string | Promise<string> }).toString();
  return typeof value === 'string' ? value : await value;
}

describe('Button', () => {
  it('renders a real <button> with the anchor class + data-variant + type', async () => {
    const html = await render(Button({ variant: 'primary', type: 'submit', children: 'Approve' }));
    expect(html).toContain('<button');
    expect(html).toContain('class="rv-button"');
    expect(html).toContain('data-variant="primary"');
    expect(html).toContain('type="submit"');
    expect(html).toContain('Approve');
    expect(findUtilityClasses(html)).toEqual([]);
  });
});

describe('Card', () => {
  it('renders a <section> landmark with an <h2> heading + body', async () => {
    const html = await render(Card({ title: 'Summary', children: 'body text' }));
    expect(html).toContain('<section class="rv-card">');
    expect(html).toContain('<h2 class="rv-card__header">Summary</h2>');
    expect(html).toContain('<div class="rv-card__body">');
    expect(findUtilityClasses(html)).toEqual([]);
  });
});

describe('Badge', () => {
  it('renders an inline <span> with the anchor class + data-tone', async () => {
    const html = await render(Badge({ tone: 'info', children: 'standard' }));
    expect(html).toContain('<span class="rv-badge" data-tone="info">');
    expect(html).toContain('standard');
    expect(findUtilityClasses(html)).toEqual([]);
  });
});

describe('FormField', () => {
  it('binds label→input and wires aria for an errored, required field', async () => {
    const html = await render(
      FormField({
        id: 'email',
        name: 'email',
        label: 'Email',
        required: true,
        error: 'Required.',
      }),
    );
    expect(html).toContain('<label class="rv-field__label" for="email">');
    expect(html).toContain('id="email"');
    expect(html).toContain('aria-required="true"');
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('aria-describedby="email-error"');
    expect(html).toContain('<p class="rv-field__error" id="email-error" role="alert">');
    expect(html).toContain('Required.');
    expect(findUtilityClasses(html)).toEqual([]);
  });

  it('omits the aria error wiring when there is no error', async () => {
    const html = await render(FormField({ id: 'name', name: 'name', label: 'Name' }));
    expect(html).toContain('for="name"');
    expect(html).not.toContain('aria-invalid');
    expect(html).not.toContain('role="alert"');
  });
});

describe('ReviewQueueItem (end-to-end reference)', () => {
  it('renders semantic markup composing Badge + Button, no JS required', async () => {
    const html = await render(
      ReviewQueueItem({
        id: 'action-1',
        actionType: 'send_email_reply',
        proposedBy: 'receptionist',
        subject: 'Re: leaky faucet',
        body: 'Draft reply body.',
        reviewClass: 'sensitive',
        approveAction: '/operator/actions/action-1/approve',
        rejectAction: '/operator/actions/action-1/reject',
      }),
    );
    expect(html).toContain(
      '<article id="action-1" class="rv-review-item" data-review-class="sensitive">',
    );
    expect(html).toContain('<h2 class="rv-review-item__subject">Re: leaky faucet</h2>');
    // composed Badge (sensitive → warning tone)
    expect(html).toContain('<span class="rv-badge" data-tone="warning">');
    // no-JS: real form posts, not JS-only handlers
    expect(html).toContain(
      '<form class="rv-review-item__action" method="post" action="/operator/actions/action-1/approve">',
    );
    expect(html).toContain('action="/operator/actions/action-1/reject"');
    // composed Buttons
    expect(html).toContain('class="rv-button"');
    expect(html).toContain('data-variant="primary"');
    expect(html).toContain('data-variant="danger"');
    expect(findUtilityClasses(html)).toEqual([]);
  });

  it('renders a view-only footer when not decidable', async () => {
    const html = await render(
      ReviewQueueItem({
        id: 'action-2',
        actionType: 'refund',
        proposedBy: 'agent',
        subject: 'Refund',
        body: 'x',
        reviewClass: 'restricted',
        approveAction: '/a',
        rejectAction: '/r',
        decidable: false,
      }),
    );
    expect(html).toContain('rv-review-item__note');
    expect(html).not.toContain('<form');
  });
});

describe('DataList', () => {
  it('renders a <dl> with <dt>/<dd> pairs and a mono value flag', async () => {
    const html = await render(
      DataList({
        entries: [
          { term: 'Customer', value: 'Bob Vance' },
          { term: 'Amount', value: '$40.00', mono: true },
        ],
      }),
    );
    expect(html).toContain('<dl class="rv-data-list">');
    expect(html).toContain('<dt class="rv-data-list__term">Customer</dt>');
    expect(html).toContain('data-mono="true"');
    expect(html).toContain('$40.00');
    expect(findUtilityClasses(html)).toEqual([]);
  });
});

describe('ActionCard (the signature)', () => {
  it('renders the status-edge, status badge, mono facts, and real no-JS forms', async () => {
    const html = await render(
      ActionCard({
        id: 'action-9',
        actionType: 'issue_refund',
        proposedBy: 'receptionist',
        subject: 'Refund $40 to Bob Vance',
        status: 'proposed',
        facts: [{ term: 'Amount', value: '$40.00', mono: true }],
        summary: 'Customer reported a double charge.',
        approveAction: '/operator/actions/action-9/approve',
        declineAction: '/operator/actions/action-9/decline',
      }),
    );
    // status-edge is data-driven (data-status), not a design class
    expect(html).toContain('<article id="action-9" class="rv-action-card" data-status="proposed">');
    expect(html).toContain('<h2 class="rv-action-card__title">Refund $40 to Bob Vance</h2>');
    // status shown as text (a Badge), never color alone; proposed -> brand tone
    expect(html).toContain('<span class="rv-badge" data-tone="brand">');
    expect(html).toContain('Proposed');
    // scannable mono facts via the composed DataList
    expect(html).toContain('data-mono="true"');
    // no-JS: real form posts, not JS handlers
    expect(html).toContain('method="post" action="/operator/actions/action-9/approve"');
    expect(html).toContain('action="/operator/actions/action-9/decline"');
    expect(html).toContain('data-variant="primary"');
    expect(html).toContain('data-variant="secondary"');
    expect(findUtilityClasses(html)).toEqual([]);
  });

  it('encodes each review state on data-status for the status-edge', async () => {
    for (const status of ['proposed', 'approved', 'held', 'blocked'] as const) {
      const html = await render(
        ActionCard({
          id: 'x',
          actionType: 't',
          proposedBy: 'p',
          subject: 's',
          status,
          approveAction: '/a',
          declineAction: '/d',
        }),
      );
      expect(html).toContain(`data-status="${status}"`);
    }
  });

  it('adds htmx enhancement to both forms when hxTarget is set (still a real no-JS post)', async () => {
    const html = await render(
      ActionCard({
        id: 'action-7',
        actionType: 'send_email_reply',
        proposedBy: 'receptionist',
        subject: 's',
        status: 'proposed',
        approveAction: '/operator/actions/action-7/approve',
        declineAction: '/operator/actions/action-7/reject',
        declineLabel: 'Reject',
        hxTarget: '#action-7',
        declineConfirm: 'Reject this draft?',
      }),
    );
    // the real no-JS form is preserved…
    expect(html).toContain('method="post" action="/operator/actions/action-7/approve"');
    // …and the same form ALSO carries the htmx enhancement.
    expect(html).toContain('hx-post="/operator/actions/action-7/approve"');
    expect(html).toContain('hx-target="#action-7"');
    expect(html).toContain('hx-swap="outerHTML"');
    expect(html).toContain('hx-post="/operator/actions/action-7/reject"');
    expect(html).toContain('hx-confirm="Reject this draft?"');
    expect(findUtilityClasses(html)).toEqual([]);
  });

  it('omits htmx attributes entirely when hxTarget is not set (pure no-JS)', async () => {
    const html = await render(
      ActionCard({
        id: 'action-8',
        actionType: 't',
        proposedBy: 'p',
        subject: 's',
        status: 'proposed',
        approveAction: '/a',
        declineAction: '/d',
      }),
    );
    expect(html).not.toContain('hx-post');
    expect(html).not.toContain('hx-target');
    expect(html).not.toContain('hx-swap');
  });

  it('renders a real no-JS "Edit draft" link when editAction is set; htmx enhances it', async () => {
    const enhanced = await render(
      ActionCard({
        id: 'action-7',
        actionType: 't',
        proposedBy: 'p',
        subject: 's',
        status: 'proposed',
        approveAction: '/a',
        declineAction: '/d',
        editAction: '/operator/actions/action-7/edit-form',
        hxTarget: '#action-7',
      }),
    );
    // a REAL link (works with JS off) that htmx ALSO enhances via hx-get.
    expect(enhanced).toContain(
      'class="rv-action-card__edit" href="/operator/actions/action-7/edit-form"',
    );
    expect(enhanced).toContain('hx-get="/operator/actions/action-7/edit-form"');
    expect(enhanced).toContain('Edit draft');
    expect(findUtilityClasses(enhanced)).toEqual([]);

    // with no hxTarget the edit link is a pure no-JS <a> — no hx-get.
    const plain = await render(
      ActionCard({
        id: 'x',
        actionType: 't',
        proposedBy: 'p',
        subject: 's',
        status: 'proposed',
        approveAction: '/a',
        declineAction: '/d',
        editAction: '/e',
      }),
    );
    expect(plain).toContain('href="/e"');
    expect(plain).not.toContain('hx-get');
  });

  it('omits the edit affordance when editAction is not set', async () => {
    const html = await render(
      ActionCard({
        id: 'x',
        actionType: 't',
        proposedBy: 'p',
        subject: 's',
        status: 'proposed',
        approveAction: '/a',
        declineAction: '/d',
      }),
    );
    expect(html).not.toContain('rv-action-card__edit');
  });

  it('renders a view-only note (no forms) when not decidable', async () => {
    const html = await render(
      ActionCard({
        id: 'x',
        actionType: 't',
        proposedBy: 'p',
        subject: 's',
        status: 'blocked',
        approveAction: '/a',
        declineAction: '/d',
        decidable: false,
      }),
    );
    expect(html).toContain('rv-action-card__note');
    expect(html).not.toContain('<form');
  });
});

describe('Page', () => {
  it('renders a <main> landmark with the anchor class, carrying no design', async () => {
    const html = await render(Page({ children: 'content' }));
    expect(html).toContain('<main class="rv-page">');
    expect(html).toContain('content');
    expect(findUtilityClasses(html)).toEqual([]);
  });
});

describe('PageHeader', () => {
  it('renders a <header> landmark with an <h1>, brand, and the operator hat', async () => {
    const html = await render(
      PageHeader({
        brand: 'Reeve',
        title: 'Review queue',
        context: 'Acme Plumbing',
        role: 'Owner',
        hat: 'Operations',
      }),
    );
    expect(html).toContain('<header class="rv-page-header">');
    expect(html).toContain('<h1 class="rv-page-header__title">Review queue</h1>');
    expect(html).toContain('<span class="rv-page-header__brand">Reeve</span>');
    expect(html).toContain('<span class="rv-page-header__hat">Operations</span>');
    expect(findUtilityClasses(html)).toEqual([]);
  });
});

describe('Nav', () => {
  it('renders a <nav> of real links, marking the current one with aria-current', async () => {
    const html = await render(
      Nav({
        items: [
          { label: 'Dashboard', href: '/dashboard', current: true },
          { label: 'Tickets', href: '/tickets' },
        ],
      }),
    );
    expect(html).toContain('<nav class="rv-nav" aria-label="Primary">');
    expect(html).toContain('<a class="rv-nav__link" href="/dashboard" aria-current="page">');
    expect(html).toContain('href="/tickets"');
    expect(findUtilityClasses(html)).toEqual([]);
  });
});

describe('BackLink', () => {
  it('renders a real <a> with an aria-hidden arrow', async () => {
    const html = await render(BackLink({ href: '/tickets', label: 'Back to tickets' }));
    expect(html).toContain('<a class="rv-back-link" href="/tickets">');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('Back to tickets');
    expect(findUtilityClasses(html)).toEqual([]);
  });
});

describe('Section', () => {
  it('renders a <section> named by its <h2> via aria-labelledby', async () => {
    const html = await render(
      Section({ id: 'roster', title: 'Team roster', description: 'Who can act', children: 'body' }),
    );
    expect(html).toContain(
      '<section id="roster" class="rv-section" aria-labelledby="roster-title">',
    );
    expect(html).toContain('<h2 class="rv-section__title" id="roster-title">Team roster</h2>');
    expect(findUtilityClasses(html)).toEqual([]);
  });
});

describe('Table', () => {
  it('renders a semantic table with scoped headers and mono numeric cells', async () => {
    const html = await render(
      Table({
        columns: [
          { key: 'name', label: 'Name' },
          { key: 'amount', label: 'Amount', numeric: true },
        ],
        rows: [{ key: 'r1', cells: { name: 'Bob Vance', amount: '$40.00' } }],
        caption: 'Invoices',
      }),
    );
    expect(html).toContain('<table class="rv-table">');
    expect(html).toContain('<caption class="rv-table__caption">Invoices</caption>');
    expect(html).toContain('scope="col"');
    expect(html).toContain('data-numeric="true"');
    expect(html).toContain('Bob Vance');
    expect(findUtilityClasses(html)).toEqual([]);
  });

  it('renders a single spanning empty cell with a plain notice when there are no rows', async () => {
    const html = await render(
      Table({
        columns: [{ key: 'name', label: 'Name' }],
        rows: [],
        emptyLabel: 'No invoices yet.',
      }),
    );
    expect(html).toContain('rv-table__empty');
    expect(html).toContain('No invoices yet.');
  });
});

describe('Select', () => {
  it('binds label→select, server-selects the value, and wires aria on error', async () => {
    const html = await render(
      Select({
        id: 'service',
        name: 'service',
        label: 'Service',
        options: [
          { value: 'drain', label: 'Drain cleaning' },
          { value: 'install', label: 'Installation' },
        ],
        value: 'install',
        required: true,
        error: 'Pick a service.',
      }),
    );
    expect(html).toContain('<label class="rv-select__label" for="service">');
    expect(html).toContain('<select class="rv-select__control" id="service"');
    // no-JS default selection is server-rendered
    expect(html).toContain('selected');
    expect(html).toContain('aria-required="true"');
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('aria-describedby="service-error"');
    expect(html).toContain('role="alert"');
    expect(findUtilityClasses(html)).toEqual([]);
  });
});

describe('Textarea', () => {
  it('binds label→textarea and server-renders the value as content', async () => {
    const html = await render(
      Textarea({ id: 'notes', name: 'notes', label: 'Notes', value: 'Leaky faucet' }),
    );
    expect(html).toContain('<label class="rv-textarea__label" for="notes">');
    expect(html).toContain('<textarea class="rv-textarea__control" id="notes"');
    expect(html).toContain('Leaky faucet');
    expect(findUtilityClasses(html)).toEqual([]);
  });
});

describe('Callout', () => {
  it('gives a danger callout role="alert"; an info callout is not a live region', async () => {
    const danger = await render(Callout({ tone: 'danger', title: 'Send failed', children: 'x' }));
    expect(danger).toContain('<div class="rv-callout" data-tone="danger" role="alert">');
    const info = await render(Callout({ tone: 'info', children: 'x' }));
    expect(info).toContain('data-tone="info"');
    expect(info).not.toContain('role="alert"');
    expect(findUtilityClasses(danger)).toEqual([]);
  });
});

describe('EmptyState', () => {
  it('renders a title, plain body, and an optional action slot', async () => {
    const html = await render(
      EmptyState({
        title: 'No tickets yet',
        description: 'New requests will appear here as customers reach out.',
        action: await Button({ children: 'Add a ticket' }),
      }),
    );
    expect(html).toContain('rv-empty-state__title');
    expect(html).toContain('No tickets yet');
    expect(html).toContain('rv-empty-state__action');
    expect(findUtilityClasses(html)).toEqual([]);
  });
});

describe('FilterTabs', () => {
  it('renders real filter links with aria-current on the active tab and a count', async () => {
    const html = await render(
      FilterTabs({
        tabs: [
          { label: 'Open', href: '?status=open', current: true, count: 3 },
          { label: 'Closed', href: '?status=closed' },
        ],
      }),
    );
    expect(html).toContain('<nav class="rv-filter-tabs" aria-label="Filter">');
    expect(html).toContain('href="?status=open" aria-current="true"');
    expect(html).toContain('rv-filter-tabs__count');
    expect(html).toContain('href="?status=closed"');
    expect(findUtilityClasses(html)).toEqual([]);
  });
});

describe('rendered components carry no design in markup', () => {
  const cases: Record<string, () => unknown> = {
    button: () => Button({ children: 'x' }),
    card: () => Card({ title: 't', children: 'b' }),
    badge: () => Badge({ children: 'b' }),
    formField: () => FormField({ id: 'i', name: 'n', label: 'L', error: 'e' }),
    reviewItem: () =>
      ReviewQueueItem({
        id: 'a',
        actionType: 't',
        proposedBy: 'p',
        subject: 's',
        body: 'b',
        reviewClass: 'routine',
        approveAction: '/a',
        rejectAction: '/r',
      }),
    actionCard: () =>
      ActionCard({
        id: 'a',
        actionType: 't',
        proposedBy: 'p',
        subject: 's',
        status: 'proposed',
        facts: [{ term: 'Amount', value: '$1.00', mono: true }],
        summary: 'x',
        approveAction: '/a',
        declineAction: '/d',
      }),
    dataList: () => DataList({ entries: [{ term: 'ID', value: 'evt_1', mono: true }] }),
    pageHeader: () =>
      PageHeader({ brand: 'Reeve', title: 'T', context: 'c', role: 'Owner', hat: 'Operations' }),
    nav: () => Nav({ items: [{ label: 'Home', href: '/', current: true }] }),
    page: () => Page({ children: 'content' }),
    backLink: () => BackLink({ href: '/b', label: 'Back' }),
    section: () => Section({ id: 's', title: 'T', description: 'd', children: 'b' }),
    table: () =>
      Table({
        columns: [
          { key: 'name', label: 'Name' },
          { key: 'amt', label: 'Amount', numeric: true },
        ],
        rows: [{ key: 'r1', cells: { name: 'Bob', amt: '$1.00' } }],
      }),
    tableEmpty: () => Table({ columns: [{ key: 'name', label: 'Name' }], rows: [] }),
    select: () =>
      Select({
        id: 'sv',
        name: 'sv',
        label: 'Service',
        options: [{ value: 'a', label: 'A' }],
        value: 'a',
        required: true,
        error: 'e',
      }),
    textarea: () => Textarea({ id: 'n', name: 'n', label: 'Notes', value: 'hi', error: 'e' }),
    callout: () => Callout({ tone: 'danger', title: 'Problem', children: 'msg' }),
    emptyState: () => EmptyState({ title: 'Nothing yet', description: 'Do X.' }),
    filterTabs: () =>
      FilterTabs({ tabs: [{ label: 'Open', href: '?s=open', current: true, count: 3 }] }),
  };

  for (const [name, make] of Object.entries(cases)) {
    it(`${name}: zero utilities, no inline <style>, no raw hex, no <html>`, async () => {
      const html = await render(make());
      expect(findUtilityClasses(html)).toEqual([]);
      expect(html).not.toContain('<style');
      expect(html).not.toMatch(/#[0-9a-fA-F]{6}\b/);
      expect(html).not.toContain('<html');
      // every class token is a semantic component class (rv-*); the lookbehind
      // avoids matching data attributes that end in `class` (data-review-class).
      for (const m of html.matchAll(/(?<![-\w])class="([^"]*)"/g)) {
        for (const token of (m[1] ?? '').split(/\s+/).filter(Boolean)) {
          expect(token, `unexpected class token '${token}' in ${name}`).toMatch(/^rv-[a-z0-9_-]+$/);
        }
      }
    });
  }
});

describe('component contrast gate', () => {
  it('every declared component color pair passes WCAG AA', () => {
    const failures: string[] = [];
    for (const style of componentStyles) {
      for (const pair of style.colorPairs) {
        const res = WCAG_AA.evaluate(pair);
        if (!res.ok) {
          failures.push(`${style.id}: ${JSON.stringify(pair)} ratio=${res.ratio.toFixed(2)}`);
        }
      }
    }
    expect(failures, `failing pairs:\n${failures.join('\n')}`).toEqual([]);
  });
});
