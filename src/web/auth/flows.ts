// High-level authentication flows that orchestrate persistence + email.
// Routes call into these; tests exercise them directly.
//
// Email-enumeration resistance: /login responses are constant-shape whether
// the email is on file or not. We DO NOT issue magic links for unknown
// emails (avoids polluting the magic_links table with phantom rows). The
// auth_events log records both paths for audit so operators can investigate
// suspicious activity.

import type { EmailSender } from '../../adapters/email/interface.js';
import type { Operator, Tenant } from '../../domain/types.js';
import { provisionTenant, selfServeActor } from '../../jobs/provisioning-service.js';
import { logger } from '../../observability/logger.js';
import { appendAuthEvent } from '../../persistence/auth-events.js';
import {
  type IssueMagicLinkArgs,
  type MagicLink,
  type MagicLinkPurpose,
  issueMagicLink,
  redeemMagicLink,
} from '../../persistence/magic-links.js';
import { createOperator, lookupOperatorByEmail } from '../../persistence/operators.js';
import {
  type CreatedSession,
  type SessionId,
  createSession,
  revokeSession,
} from '../../persistence/sessions.js';

export interface AuthFlowsConfig {
  readonly emailSender: EmailSender;
  readonly baseUrl: string;
  readonly magicLinkSenderAddress?: string; // 'Reeve <hello@reeve.tools>' default
}

export interface SignupPayload {
  readonly businessName: string;
  readonly displayName: string;
  readonly timezone?: string;
}

export interface VerifyResult {
  readonly session: CreatedSession;
  readonly operator: Operator;
  readonly tenant: Tenant;
  readonly purpose: MagicLinkPurpose;
}

export interface AuthFlows {
  startSignup(args: {
    email: string;
    payload: SignupPayload;
    ipAddress?: string | null;
  }): Promise<{ accepted: true; emailSent: boolean }>;

  startLogin(args: {
    email: string;
    ipAddress?: string | null;
  }): Promise<{ accepted: true; emailSent: boolean }>;

  verifyToken(args: {
    token: string;
    ipAddress?: string | null;
    userAgent?: string | null;
  }): Promise<VerifyResult | null>;

  logout(sessionIdValue: SessionId): Promise<void>;
}

interface MagicLinkBody {
  readonly token: string;
  readonly purpose: MagicLinkPurpose;
  readonly recipientEmail: string;
  readonly verifyUrl: string;
}

function renderMagicLinkText(body: MagicLinkBody): string {
  const minutes = 15;
  const action = body.purpose === 'signup' ? 'finish signing up' : 'sign in';
  return [
    `Click the link below to ${action} to reeve.`,
    '',
    body.verifyUrl,
    '',
    `This link expires in ${minutes} minutes and can only be used once.`,
    `If you didn't request this, you can ignore this email.`,
    '',
    `— Reeve (${body.recipientEmail})`,
  ].join('\n');
}

function renderMagicLinkHtml(body: MagicLinkBody): string {
  const action = body.purpose === 'signup' ? 'Finish signing up' : 'Sign in';
  return `<!doctype html><html><body style="font-family: ui-sans-serif, system-ui; max-width: 480px; margin: 32px auto; color: #1c1917;">
<h1 style="font-size: 20px; font-weight: 600;">${action} to Reeve</h1>
<p>Click the button below to ${action.toLowerCase()}:</p>
<p><a href="${body.verifyUrl}" style="background:#1c1917;color:#fafaf9;padding:10px 18px;text-decoration:none;border-radius:6px;display:inline-block;">${action}</a></p>
<p style="color:#57534e;font-size:14px;">This link expires in 15 minutes and can only be used once. If you didn't request this, you can ignore this email.</p>
<p style="color:#a8a29e;font-size:12px;">— Reeve</p>
</body></html>`;
}

export function createAuthFlows(config: AuthFlowsConfig): AuthFlows {
  const senderAddress = config.magicLinkSenderAddress ?? 'Reeve <hello@reeve.tools>';

  async function sendMagicLink(args: {
    email: string;
    token: string;
    purpose: MagicLinkPurpose;
  }): Promise<void> {
    const verifyUrl = `${config.baseUrl}/auth/verify?token=${encodeURIComponent(args.token)}`;
    const subject =
      args.purpose === 'signup' ? 'Finish signing up to Reeve' : 'Your Reeve sign-in link';
    await config.emailSender.send({
      from: senderAddress,
      to: args.email,
      subject,
      text: renderMagicLinkText({
        token: args.token,
        purpose: args.purpose,
        recipientEmail: args.email,
        verifyUrl,
      }),
      html: renderMagicLinkHtml({
        token: args.token,
        purpose: args.purpose,
        recipientEmail: args.email,
        verifyUrl,
      }),
    });
  }

  async function issueAndSend(
    args: IssueMagicLinkArgs & { recipientEmail: string },
  ): Promise<{ accepted: true; emailSent: boolean }> {
    const issued = await issueMagicLink(args);
    try {
      await sendMagicLink({
        email: args.recipientEmail,
        token: issued.token,
        purpose: args.purpose,
      });
      return { accepted: true, emailSent: true };
    } catch (err) {
      logger.error({ err, email: args.recipientEmail }, 'failed to send magic link email');
      // We don't re-throw because we don't want to leak email-failure timing
      // to the caller (which would be enumeration-adjacent). The auth_events
      // log records the failure.
      await appendAuthEvent({
        eventType: 'magic_link_email_failed',
        actor: `email:${args.recipientEmail}`,
        email: args.recipientEmail,
        ipAddress: args.ipAddress ?? null,
        payload: { purpose: args.purpose, magic_link_id: issued.id },
      });
      return { accepted: true, emailSent: false };
    }
  }

  return {
    async startSignup({ email, payload, ipAddress }) {
      // Even if the email is already an operator, we issue a signup link
      // because attempting to verify will then fall through to login on
      // redemption. Avoiding the lookup here also avoids enumeration.
      await appendAuthEvent({
        eventType: 'signup_started',
        actor: `email:${email}`,
        email,
        ipAddress: ipAddress ?? null,
        payload: { business_name: payload.businessName },
      });
      return issueAndSend({
        email,
        recipientEmail: email,
        purpose: 'signup',
        pendingSignupPayload: { ...payload },
        ipAddress: ipAddress ?? null,
      });
    },

    async startLogin({ email, ipAddress }) {
      // Look up the operator privately. If no operator, audit-log and
      // return the same shape — we do NOT issue a magic link for unknown
      // emails (would leak that the email is a known operator if we did
      // and the response shape was different). The audit captures the
      // attempt either way.
      const operator = await lookupOperatorByEmail(email);
      if (!operator) {
        await appendAuthEvent({
          eventType: 'login_attempt_unknown_email',
          actor: `email:${email}`,
          email,
          ipAddress: ipAddress ?? null,
        });
        return { accepted: true, emailSent: false };
      }
      await appendAuthEvent({
        eventType: 'login_started',
        actor: `email:${email}`,
        email,
        operatorId: operator.id,
        tenantId: operator.tenantId,
        ipAddress: ipAddress ?? null,
      });
      return issueAndSend({
        email,
        recipientEmail: email,
        purpose: 'login',
        ipAddress: ipAddress ?? null,
      });
    },

    async verifyToken({ token, ipAddress, userAgent }) {
      const link = await redeemMagicLink(token, ipAddress ?? null);
      if (!link) {
        await appendAuthEvent({
          eventType: 'verify_failed_invalid_or_expired',
          actor: 'anonymous',
          ipAddress: ipAddress ?? null,
          userAgent: userAgent ?? null,
        });
        return null;
      }
      if (link.purpose === 'signup') {
        return finishSignup({ link, ipAddress, userAgent });
      }
      return finishLogin({ link, ipAddress, userAgent });
    },

    async logout(sessionIdValue) {
      await revokeSession(sessionIdValue, 'logout');
      await appendAuthEvent({
        eventType: 'logout',
        actor: 'system',
        payload: { session_id: sessionIdValue },
      });
    },
  };
}

async function finishSignup(args: {
  link: MagicLink;
  ipAddress: string | null | undefined;
  userAgent: string | null | undefined;
}): Promise<VerifyResult | null> {
  const payload = args.link.pendingSignupPayload;
  if (!payload || typeof payload !== 'object') {
    logger.warn({ magic_link_id: args.link.id }, 'signup verify with missing payload');
    return null;
  }
  const businessName = typeof payload.businessName === 'string' ? payload.businessName : null;
  const displayName = typeof payload.displayName === 'string' ? payload.displayName : null;
  const timezone = typeof payload.timezone === 'string' ? payload.timezone : 'America/Chicago';
  if (!businessName || !displayName) {
    logger.warn({ magic_link_id: args.link.id }, 'signup verify with malformed payload');
    return null;
  }

  // Race condition: between issuance and redemption, an operator may have
  // been created with this email. Look up first; if found, treat as login.
  const existing = await lookupOperatorByEmail(args.link.email);
  if (existing) {
    return finishLoginForOperator({
      operator: existing,
      email: args.link.email,
      ipAddress: args.ipAddress,
      userAgent: args.userAgent,
    });
  }

  // Route tenant creation through the provisioning service with a
  // self_serve actor (kindex C-provisioning-authority). This is the SAME
  // authority boundary the self-serve SaaS surface (src/web/saas) uses: a
  // self_serve actor may ONLY mint a PENDING tenant — never an active one.
  // (Previously this called createTenant({status:'active'}) directly,
  // bypassing the service and making the boundary non-structural.) The
  // tenant is born pending+unprovisioned; activation is a separate gated
  // transition (platform-admin / future auto-gate), and the per-tenant
  // effective_external_authority gate keeps a pending tenant inert until
  // it is both activated AND provisioned.
  const tenant = await provisionTenant({
    actor: selfServeActor(`signup:${args.link.email}`),
    name: businessName,
    timezone,
  });
  const operator = await createOperator(tenant.id, {
    email: args.link.email,
    displayName,
    status: 'active',
  });
  const session = await createSession({
    operatorId: operator.id,
    tenantId: tenant.id,
    ipAddress: args.ipAddress ?? null,
    userAgent: args.userAgent ?? null,
  });
  await appendAuthEvent({
    eventType: 'signup_completed',
    actor: `operator:${operator.id}`,
    email: args.link.email,
    operatorId: operator.id,
    tenantId: tenant.id,
    ipAddress: args.ipAddress ?? null,
    userAgent: args.userAgent ?? null,
  });
  return { session, operator, tenant, purpose: 'signup' };
}

async function finishLogin(args: {
  link: MagicLink;
  ipAddress: string | null | undefined;
  userAgent: string | null | undefined;
}): Promise<VerifyResult | null> {
  const operator = await lookupOperatorByEmail(args.link.email);
  if (!operator) {
    await appendAuthEvent({
      eventType: 'verify_login_unknown_email',
      actor: `email:${args.link.email}`,
      email: args.link.email,
      ipAddress: args.ipAddress ?? null,
      userAgent: args.userAgent ?? null,
    });
    return null;
  }
  return finishLoginForOperator({
    operator,
    email: args.link.email,
    ipAddress: args.ipAddress,
    userAgent: args.userAgent,
  });
}

async function finishLoginForOperator(args: {
  operator: Operator;
  email: string;
  ipAddress: string | null | undefined;
  userAgent: string | null | undefined;
}): Promise<VerifyResult | null> {
  // We need a Tenant object to return; load it via the operator's tenantId.
  // Use a privileged path (tenants table is RLS-protected). Inline because
  // this is the one place the auth flow needs a tenants row pre-context.
  const { getAuthPool } = await import('../../persistence/auth-pool.js');
  const tenantRow = await getAuthPool().query<{
    id: string;
    name: string;
    status: 'pending' | 'active' | 'suspended' | 'archived';
    timezone: string;
    voice_mode: 'voicemail' | 'live';
    receptionist_voice_profile:
      | 'warm_professional'
      | 'direct_transactional'
      | 'boutique_personal'
      | 'formal_dispatch';
    hours_text: string;
    contact_email: string | null;
    contact_phone: string | null;
    vertical_id: string | null;
    provisioning_state: 'unprovisioned' | 'provisioning' | 'ready' | 'failed';
    billing_state: 'none' | 'trialing' | 'active' | 'past_due' | 'canceled';
    security_state: 'healthy' | 'keys_missing' | 'suspended';
    created_at: Date;
    updated_at: Date;
  }>(
    `SELECT id, name, status, timezone, voice_mode, receptionist_voice_profile,
            hours_text, contact_email, contact_phone, vertical_id,
            provisioning_state, billing_state, security_state,
            created_at, updated_at
       FROM tenants WHERE id = $1`,
    [args.operator.tenantId],
  );
  const t = tenantRow.rows[0];
  if (!t) {
    logger.error({ tenant_id: args.operator.tenantId }, 'operator referenced missing tenant');
    return null;
  }
  const tenant: Tenant = {
    id: args.operator.tenantId,
    name: t.name,
    status: t.status,
    timezone: t.timezone,
    voiceMode: t.voice_mode,
    receptionistVoiceProfile: t.receptionist_voice_profile,
    hoursText: t.hours_text,
    contactEmail: t.contact_email,
    contactPhone: t.contact_phone,
    verticalId: t.vertical_id,
    provisioningState: t.provisioning_state,
    billingState: t.billing_state,
    securityState: t.security_state,
    createdAt: t.created_at,
    updatedAt: t.updated_at,
  };

  const session = await createSession({
    operatorId: args.operator.id,
    tenantId: args.operator.tenantId,
    ipAddress: args.ipAddress ?? null,
    userAgent: args.userAgent ?? null,
  });
  await appendAuthEvent({
    eventType: 'login_completed',
    actor: `operator:${args.operator.id}`,
    email: args.email,
    operatorId: args.operator.id,
    tenantId: args.operator.tenantId,
    ipAddress: args.ipAddress ?? null,
    userAgent: args.userAgent ?? null,
  });
  return { session, operator: args.operator, tenant, purpose: 'login' };
}
