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
import { Badge } from '../../../../src/web/design/components/badge.js';
import { Button } from '../../../../src/web/design/components/button.js';
import { Card } from '../../../../src/web/design/components/card.js';
import { FormField } from '../../../../src/web/design/components/form-field.js';
import { componentStyles } from '../../../../src/web/design/components/index.js';
import { ReviewQueueItem } from '../../../../src/web/design/components/review-queue-item.js';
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
