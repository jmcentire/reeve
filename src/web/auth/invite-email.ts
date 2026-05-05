// Operator-invite email render + send. Mirrors the magic-link email
// shape in src/web/auth/flows.ts, with copy adapted to the invite use
// case (someone-invited-you, role, expiry).
//
// Transactional: this email is system-generated; there is no
// receptionist draft / review-queue gating. The route layer (in
// src/web/operator/team.tsx) calls sendInviteEmail directly through
// the configured EmailSender.

import type { EmailSender } from '../../adapters/email/interface.js';
import type { OperatorRole } from '../../domain/types.js';
import { logger } from '../../observability/logger.js';

export interface SendInviteEmailArgs {
  readonly emailSender: EmailSender;
  readonly senderAddress?: string; // 'Reeve <hello@reeve.tools>' default
  readonly to: string;
  readonly displayName: string | null;
  readonly tenantName: string;
  readonly inviterDisplayName: string;
  readonly role: OperatorRole;
  readonly rawToken: string;
  readonly baseUrl: string;
  readonly expiresAt: Date;
}

interface InviteBody {
  readonly recipientFirstName: string | null;
  readonly tenantName: string;
  readonly inviterDisplayName: string;
  readonly role: OperatorRole;
  readonly acceptUrl: string;
  readonly expiresAt: Date;
}

const ROLE_LABEL: Readonly<Record<OperatorRole, string>> = {
  owner: 'owner',
  journeyman: 'journeyman',
  apprentice: 'apprentice',
  bookkeeper: 'bookkeeper',
  read_only: 'read-only',
};

function firstName(displayName: string | null): string | null {
  if (!displayName) return null;
  const trimmed = displayName.trim();
  if (!trimmed) return null;
  const space = trimmed.indexOf(' ');
  return space === -1 ? trimmed : trimmed.slice(0, space);
}

function formatExpiry(expiresAt: Date): string {
  const now = Date.now();
  const ms = expiresAt.getTime() - now;
  const days = Math.round(ms / (24 * 60 * 60 * 1000));
  if (days <= 0) return 'soon';
  if (days === 1) return 'tomorrow';
  return `in ${days} days`;
}

export function renderInviteText(body: InviteBody): string {
  const greeting = body.recipientFirstName ? `Hi ${body.recipientFirstName},` : 'Hi,';
  return [
    greeting,
    '',
    `${body.inviterDisplayName} has invited you to ${body.tenantName} on Reeve as a ${ROLE_LABEL[body.role]}.`,
    '',
    `Accept the invite here:`,
    body.acceptUrl,
    '',
    `This link expires ${formatExpiry(body.expiresAt)} and can be used once.`,
    `If you weren't expecting this, you can ignore the email — no account is created until you click.`,
    '',
    '— Reeve',
  ].join('\n');
}

export function renderInviteHtml(body: InviteBody): string {
  const greeting = body.recipientFirstName ? `Hi ${escapeHtml(body.recipientFirstName)},` : 'Hi,';
  return `<!doctype html><html><body style="font-family: ui-sans-serif, system-ui; max-width: 480px; margin: 32px auto; color: #1c1917;">
<p>${greeting}</p>
<p><strong>${escapeHtml(body.inviterDisplayName)}</strong> has invited you to <strong>${escapeHtml(body.tenantName)}</strong> on Reeve as a <strong>${ROLE_LABEL[body.role]}</strong>.</p>
<p><a href="${escapeHtmlAttr(body.acceptUrl)}" style="background:#1c1917;color:#fafaf9;padding:10px 18px;text-decoration:none;border-radius:6px;display:inline-block;">Accept the invite</a></p>
<p style="color:#57534e;font-size:14px;">This link expires ${formatExpiry(body.expiresAt)} and can be used once. If you weren't expecting this, you can ignore the email — no account is created until you click.</p>
<p style="color:#a8a29e;font-size:12px;">— Reeve</p>
</body></html>`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeHtmlAttr(s: string): string {
  return escapeHtml(s);
}

// Send the invite email. Returns true on success, false on send
// failure (logged at error). The invite row is already persisted at
// this point, so a send failure is a recoverable warning — the
// operator can resend (revoke + re-invite) without data loss. The
// raw token does NOT appear in the log on either path.
export async function sendInviteEmail(args: SendInviteEmailArgs): Promise<boolean> {
  const acceptUrl = `${args.baseUrl}/accept-invite/${encodeURIComponent(args.rawToken)}`;
  const subject = `You've been invited to ${args.tenantName} on Reeve`;
  const body: InviteBody = {
    recipientFirstName: firstName(args.displayName),
    tenantName: args.tenantName,
    inviterDisplayName: args.inviterDisplayName,
    role: args.role,
    acceptUrl,
    expiresAt: args.expiresAt,
  };
  try {
    await args.emailSender.send({
      from: args.senderAddress ?? 'Reeve <hello@reeve.tools>',
      to: args.to,
      subject,
      text: renderInviteText(body),
      html: renderInviteHtml(body),
    });
    return true;
  } catch (err) {
    logger.error(
      {
        err: err instanceof Error ? err.message : String(err),
        to: args.to,
        tenantName: args.tenantName,
      },
      'failed to send operator invite email',
    );
    return false;
  }
}
