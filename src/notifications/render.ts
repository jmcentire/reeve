// Renders a notification's email subject + plain-text + HTML body.
// One module per channel renderer keeps the email-specific HTML
// out of the publisher loop.

import type { NotificationPayload } from './publisher.js';

const EMAIL_SUBJECT_PREFIX = 'Reeve';

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface RenderedEmail {
  readonly subject: string;
  readonly text: string;
  readonly html: string;
}

export function renderNotificationEmail(
  recipientDisplayName: string,
  notification: NotificationPayload,
): RenderedEmail {
  const greeting = firstName(recipientDisplayName);
  const subject = `${EMAIL_SUBJECT_PREFIX}: ${notification.title}`;
  const linkLine = notification.linkUrl ? `\n\nOpen Reeve:\n${notification.linkUrl}` : '';
  const text = [
    greeting ? `Hi ${greeting},` : 'Hi,',
    '',
    notification.title,
    '',
    notification.body,
    linkLine,
    '',
    '— Reeve',
  ].join('\n');

  const buttonHtml = notification.linkUrl
    ? `<p><a href="${escapeHtml(notification.linkUrl)}" style="background:#1c1917;color:#fafaf9;padding:10px 18px;text-decoration:none;border-radius:6px;display:inline-block;">Open Reeve</a></p>`
    : '';
  const html = `<!doctype html><html><body style="font-family: ui-sans-serif, system-ui; max-width: 480px; margin: 32px auto; color: #1c1917;">
<p>${greeting ? `Hi ${escapeHtml(greeting)},` : 'Hi,'}</p>
<p><strong>${escapeHtml(notification.title)}</strong></p>
<p>${escapeHtml(notification.body)}</p>
${buttonHtml}
<p style="color:#a8a29e;font-size:12px;">— Reeve</p>
</body></html>`;

  return { subject, text, html };
}

function firstName(displayName: string | null): string | null {
  if (!displayName) return null;
  const trimmed = displayName.trim();
  if (!trimmed) return null;
  const space = trimmed.indexOf(' ');
  return space === -1 ? trimmed : trimmed.slice(0, space);
}
