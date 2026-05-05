// Unit tests for the email-render helper. No DB; just verifies
// the rendered subject + text + HTML for a representative payload.

import { describe, expect, it } from 'vitest';
import { renderNotificationEmail } from '../../src/notifications/render.ts';

describe('renderNotificationEmail', () => {
  it('formats the subject with the Reeve prefix', () => {
    const r = renderNotificationEmail('Jay Owner', {
      type: 'action_needs_review',
      title: 'New email reply needs your review',
      body: 'The receptionist drafted an email reply. Open the review queue.',
    });
    expect(r.subject).toBe('Reeve: New email reply needs your review');
  });

  it('uses first name in the greeting when display name is multi-word', () => {
    const r = renderNotificationEmail('Jay Owner', {
      type: 'action_needs_review',
      title: 'X',
      body: 'Y',
    });
    expect(r.text.startsWith('Hi Jay,')).toBe(true);
    expect(r.html).toContain('Hi Jay,');
  });

  it('falls back to "Hi," for empty display names', () => {
    const r = renderNotificationEmail('', {
      type: 'action_needs_review',
      title: 'X',
      body: 'Y',
    });
    expect(r.text.startsWith('Hi,')).toBe(true);
    expect(r.html).toContain('Hi,');
  });

  it('includes the linkUrl as a button when provided', () => {
    const r = renderNotificationEmail('Jay', {
      type: 'action_needs_review',
      title: 'X',
      body: 'Y',
      linkUrl: 'https://reeve.tools/operator/review-queue#action-abc',
    });
    expect(r.text).toContain('https://reeve.tools/operator/review-queue#action-abc');
    expect(r.html).toContain('https://reeve.tools/operator/review-queue#action-abc');
    expect(r.html).toContain('Open Reeve');
  });

  it('escapes HTML in the title + body to prevent injection', () => {
    const r = renderNotificationEmail('Jay', {
      type: 'action_needs_review',
      title: '<script>alert(1)</script>',
      body: 'Body & more',
    });
    expect(r.html).not.toContain('<script>alert(1)</script>');
    expect(r.html).toContain('&lt;script&gt;');
    expect(r.html).toContain('Body &amp; more');
  });
});
