// Team management — owner-only surface for inviting members,
// changing roles, deactivating operators, and transferring ownership.
// Companion to slice #1 (hard role-gating): once a tenant has more
// than one operator, the role gate matters. This page is how a
// tenant grows past its bootstrap (single-owner) configuration.
//
// Authorization: every route checks `requireRole(c, ['owner'])`. The
// management surface is gated; the schema-level partial unique index
// `operators_one_owner_per_tenant` enforces the floor (one active
// owner per tenant) regardless of what this UI does.
//
// Pattern: HTMX-driven. Mutations target the section that displays
// the affected data + return the updated section as HTML, so the
// page never does a full reload.

import { type Context, Hono } from 'hono';
import type { FC } from 'hono/jsx';
import type { EmailSender } from '../../adapters/email/interface.js';
import type {
  Operator,
  OperatorId,
  OperatorRole,
  TenantId,
} from '../../domain/types.js';
import { operatorId as toOperatorId } from '../../domain/types.js';
import { logger } from '../../observability/logger.js';
import { appendEvent } from '../../persistence/events.js';
import {
  type OperatorInvite,
  DuplicatePendingInviteError,
  InviteNotFoundError,
  OwnerRoleNotInvitableError,
  createInvite,
  listOperatorInvites,
  revokeInvite,
  statusOfInvite,
} from '../../persistence/operator-invites.js';
import {
  CannotChangeOwnerRoleError,
  CannotDeactivateSoleOwnerError,
  CannotPromoteToOwnerError,
  OperatorNotFoundError,
  TransferOwnershipMismatchError,
  deactivateOperator,
  getOperatorById,
  listActiveOperatorsForTenant,
  setOperatorRole,
  transferOwnership,
} from '../../persistence/operators.js';
import { getTenantById } from '../../persistence/tenants.js';
import { requireRole } from '../auth/middleware.js';
import { sendInviteEmail } from '../auth/invite-email.js';

export interface TeamRoutesConfig {
  readonly emailSender: EmailSender;
  readonly baseUrl: string;
}

const INVITABLE_ROLES: readonly OperatorRole[] = [
  'journeyman',
  'apprentice',
  'bookkeeper',
  'read_only',
];

// Roles a non-owner operator can be moved between via setOperatorRole.
// Owner is excluded — the only path to owner is transferOwnership.
const ASSIGNABLE_NON_OWNER_ROLES: readonly OperatorRole[] = [
  'journeyman',
  'apprentice',
  'bookkeeper',
  'read_only',
];

export function teamRoutes(config: TeamRoutesConfig): Hono {
  const app = new Hono();

  app.get('/operator/team', async (c) => {
    const auth = requireRole(c, ['owner']);
    if (auth instanceof Response) return auth;
    const [operators, invites, tenant] = await Promise.all([
      listActiveOperatorsForTenant(auth.tenantId),
      listOperatorInvites(auth.tenantId, { status: 'all', limit: 50 }),
      getTenantById(auth.tenantId),
    ]);
    return c.html(
      <TeamPage
        operators={operators}
        invites={invites}
        tenantName={tenant?.name ?? 'your business'}
        currentOperatorId={auth.operator.id}
      />,
    );
  });

  app.post('/operator/team/invite', async (c) => {
    const auth = requireRole(c, ['owner']);
    if (auth instanceof Response) return auth;
    const form = await c.req.formData();
    const email = form.get('email')?.toString().trim().toLowerCase() ?? '';
    const role = form.get('role')?.toString() ?? '';
    const displayNameRaw = form.get('display_name')?.toString().trim();
    const displayName = displayNameRaw ? displayNameRaw : null;

    if (!email || !email.includes('@')) {
      return renderTeamSection(c, auth.tenantId, auth.operator.id, {
        error: 'A valid email is required.',
      });
    }
    if (!INVITABLE_ROLES.includes(role as OperatorRole)) {
      return renderTeamSection(c, auth.tenantId, auth.operator.id, {
        error: `Role '${role}' cannot be invited. Use transfer-ownership to make someone an owner.`,
      });
    }

    try {
      const { invite, rawToken } = await createInvite(auth.tenantId, {
        email,
        role: role as OperatorRole,
        displayName,
        invitedBy: auth.operator.id,
      });
      const tenant = await getTenantById(auth.tenantId);
      const sent = await sendInviteEmail({
        emailSender: config.emailSender,
        baseUrl: config.baseUrl,
        to: email,
        displayName,
        tenantName: tenant?.name ?? 'your business',
        inviterDisplayName: auth.operator.displayName,
        role: role as OperatorRole,
        rawToken,
        expiresAt: invite.expiresAt,
      });
      await appendEvent(auth.tenantId, {
        eventType: 'operator_invited',
        actor: `operator:${auth.operator.id}`,
        payload: {
          invite_id: invite.id,
          email,
          role,
          email_sent: sent,
        },
      });
      const banner = sent
        ? `Invite sent to ${email}.`
        : `Invite created for ${email}, but the email failed to send. Revoke and try again, or share the invite link directly.`;
      return renderTeamSection(c, auth.tenantId, auth.operator.id, { success: banner });
    } catch (err) {
      if (err instanceof DuplicatePendingInviteError) {
        return renderTeamSection(c, auth.tenantId, auth.operator.id, {
          error: `A pending invite for ${email} already exists. Revoke it first to re-invite.`,
        });
      }
      if (err instanceof OwnerRoleNotInvitableError) {
        return renderTeamSection(c, auth.tenantId, auth.operator.id, {
          error: 'The owner role cannot be invited. Use transfer-ownership.',
        });
      }
      logger.error(
        {
          err: err instanceof Error ? err.message : String(err),
          tenantId: auth.tenantId,
          operatorId: auth.operator.id,
        },
        'invite create failed',
      );
      return renderTeamSection(c, auth.tenantId, auth.operator.id, {
        error: 'Could not create the invite. Try again.',
      });
    }
  });

  app.post('/operator/team/role-change', async (c) => {
    const auth = requireRole(c, ['owner']);
    if (auth instanceof Response) return auth;
    const form = await c.req.formData();
    const operatorIdValue = form.get('operator_id')?.toString() ?? '';
    const newRole = form.get('new_role')?.toString() ?? '';
    if (!ASSIGNABLE_NON_OWNER_ROLES.includes(newRole as OperatorRole)) {
      return renderTeamSection(c, auth.tenantId, auth.operator.id, {
        error: `Role '${newRole}' cannot be assigned via role-change. Use transfer-ownership for owner.`,
      });
    }
    let operatorIdTyped: OperatorId;
    try {
      operatorIdTyped = toOperatorId(operatorIdValue);
    } catch {
      return renderTeamSection(c, auth.tenantId, auth.operator.id, {
        error: 'Invalid operator id.',
      });
    }

    try {
      const oldOperator = await getOperatorById(auth.tenantId, operatorIdTyped);
      const updated = await setOperatorRole(auth.tenantId, operatorIdTyped, newRole as OperatorRole);
      await appendEvent(auth.tenantId, {
        eventType: 'operator_role_changed',
        actor: `operator:${auth.operator.id}`,
        payload: {
          target_operator_id: operatorIdTyped,
          previous_role: oldOperator?.role ?? null,
          new_role: newRole,
        },
      });
      return renderTeamSection(c, auth.tenantId, auth.operator.id, {
        success: `Role updated for ${updated.displayName}.`,
      });
    } catch (err) {
      if (err instanceof CannotChangeOwnerRoleError) {
        return renderTeamSection(c, auth.tenantId, auth.operator.id, {
          error: 'The owner role cannot be changed via role-change. Use transfer-ownership.',
        });
      }
      if (err instanceof CannotPromoteToOwnerError) {
        return renderTeamSection(c, auth.tenantId, auth.operator.id, {
          error: 'Promotion to owner requires transfer-ownership.',
        });
      }
      if (err instanceof OperatorNotFoundError) {
        return renderTeamSection(c, auth.tenantId, auth.operator.id, {
          error: 'Operator not found on this tenant.',
        });
      }
      logger.error(
        {
          err: err instanceof Error ? err.message : String(err),
          tenantId: auth.tenantId,
          operatorId: auth.operator.id,
        },
        'role change failed',
      );
      return renderTeamSection(c, auth.tenantId, auth.operator.id, {
        error: 'Could not update the role. Try again.',
      });
    }
  });

  app.post('/operator/team/deactivate', async (c) => {
    const auth = requireRole(c, ['owner']);
    if (auth instanceof Response) return auth;
    const form = await c.req.formData();
    const operatorIdValue = form.get('operator_id')?.toString() ?? '';
    let operatorIdTyped: OperatorId;
    try {
      operatorIdTyped = toOperatorId(operatorIdValue);
    } catch {
      return renderTeamSection(c, auth.tenantId, auth.operator.id, {
        error: 'Invalid operator id.',
      });
    }

    try {
      const updated = await deactivateOperator(auth.tenantId, operatorIdTyped);
      await appendEvent(auth.tenantId, {
        eventType: 'operator_deactivated',
        actor: `operator:${auth.operator.id}`,
        payload: { target_operator_id: operatorIdTyped, prior_role: updated.role },
      });
      return renderTeamSection(c, auth.tenantId, auth.operator.id, {
        success: `${updated.displayName} has been deactivated.`,
      });
    } catch (err) {
      if (err instanceof CannotDeactivateSoleOwnerError) {
        return renderTeamSection(c, auth.tenantId, auth.operator.id, {
          error:
            'Cannot deactivate the only active owner. Transfer ownership to another operator first.',
        });
      }
      if (err instanceof OperatorNotFoundError) {
        return renderTeamSection(c, auth.tenantId, auth.operator.id, {
          error: 'Operator not found on this tenant.',
        });
      }
      logger.error(
        {
          err: err instanceof Error ? err.message : String(err),
          tenantId: auth.tenantId,
          operatorId: auth.operator.id,
        },
        'deactivate failed',
      );
      return renderTeamSection(c, auth.tenantId, auth.operator.id, {
        error: 'Could not deactivate. Try again.',
      });
    }
  });

  app.post('/operator/team/revoke-invite', async (c) => {
    const auth = requireRole(c, ['owner']);
    if (auth instanceof Response) return auth;
    const form = await c.req.formData();
    const inviteId = form.get('invite_id')?.toString() ?? '';
    if (!inviteId) {
      return renderTeamSection(c, auth.tenantId, auth.operator.id, {
        error: 'Invalid invite id.',
      });
    }
    try {
      const invite = await revokeInvite(auth.tenantId, inviteId, auth.operator.id);
      await appendEvent(auth.tenantId, {
        eventType: 'operator_invite_revoked',
        actor: `operator:${auth.operator.id}`,
        payload: { invite_id: invite.id, invitee_email: invite.email },
      });
      return renderTeamSection(c, auth.tenantId, auth.operator.id, {
        success: `Invite for ${invite.email} revoked.`,
      });
    } catch (err) {
      if (err instanceof InviteNotFoundError) {
        return renderTeamSection(c, auth.tenantId, auth.operator.id, {
          error: 'Invite not found or already accepted/revoked.',
        });
      }
      logger.error(
        {
          err: err instanceof Error ? err.message : String(err),
          tenantId: auth.tenantId,
          operatorId: auth.operator.id,
        },
        'revoke invite failed',
      );
      return renderTeamSection(c, auth.tenantId, auth.operator.id, {
        error: 'Could not revoke the invite. Try again.',
      });
    }
  });

  // Two-step transfer-ownership. The first POST renders a confirmation
  // form; the second POST (with the explicit confirm flag) executes.
  app.post('/operator/team/transfer-ownership', async (c) => {
    const auth = requireRole(c, ['owner']);
    if (auth instanceof Response) return auth;
    const form = await c.req.formData();
    const targetOperatorIdValue = form.get('target_operator_id')?.toString() ?? '';
    const demotedRole = (form.get('demoted_role')?.toString() || 'journeyman') as OperatorRole;
    const confirmed = form.get('confirm')?.toString() === 'yes';

    if (!ASSIGNABLE_NON_OWNER_ROLES.includes(demotedRole)) {
      return renderTeamSection(c, auth.tenantId, auth.operator.id, {
        error: `Cannot demote yourself to '${demotedRole}'. Pick a non-owner role.`,
      });
    }
    let targetIdTyped: OperatorId;
    try {
      targetIdTyped = toOperatorId(targetOperatorIdValue);
    } catch {
      return renderTeamSection(c, auth.tenantId, auth.operator.id, {
        error: 'Invalid target operator id.',
      });
    }
    if (targetIdTyped === auth.operator.id) {
      return renderTeamSection(c, auth.tenantId, auth.operator.id, {
        error: 'Cannot transfer ownership to yourself.',
      });
    }
    const target = await getOperatorById(auth.tenantId, targetIdTyped);
    if (!target) {
      return renderTeamSection(c, auth.tenantId, auth.operator.id, {
        error: 'Target operator not found.',
      });
    }
    if (target.status !== 'active') {
      return renderTeamSection(c, auth.tenantId, auth.operator.id, {
        error: 'Target operator must be active to receive ownership.',
      });
    }

    if (!confirmed) {
      return c.html(<TransferConfirm target={target} demotedRole={demotedRole} />);
    }

    try {
      const result = await transferOwnership(auth.tenantId, {
        currentOwnerId: auth.operator.id,
        targetOperatorId: targetIdTyped,
        demotedRole,
      });
      await appendEvent(auth.tenantId, {
        eventType: 'tenant_ownership_transferred',
        actor: `operator:${auth.operator.id}`,
        payload: {
          previous_owner_id: result.demoted.id,
          previous_owner_demoted_to: result.demoted.role,
          new_owner_id: result.promoted.id,
        },
      });
      return renderTeamSection(c, auth.tenantId, auth.operator.id, {
        success: `Ownership transferred to ${result.promoted.displayName}. You are now ${result.demoted.role}.`,
      });
    } catch (err) {
      if (err instanceof TransferOwnershipMismatchError) {
        return renderTeamSection(c, auth.tenantId, auth.operator.id, {
          error: err.message,
        });
      }
      if (err instanceof OperatorNotFoundError) {
        return renderTeamSection(c, auth.tenantId, auth.operator.id, {
          error: 'Target or current owner not found mid-transfer; try again.',
        });
      }
      logger.error(
        {
          err: err instanceof Error ? err.message : String(err),
          tenantId: auth.tenantId,
          operatorId: auth.operator.id,
        },
        'transfer ownership failed',
      );
      return renderTeamSection(c, auth.tenantId, auth.operator.id, {
        error: 'Could not transfer ownership. Try again.',
      });
    }
  });

  return app;
}

// Helper: re-renders the section with current data + a banner. All
// HTMX-driven mutations swap into `#team-section`.
async function renderTeamSection(
  c: Context,
  tenantId: TenantId,
  currentOperatorId: OperatorId,
  banner: { success?: string; error?: string },
): Promise<Response> {
  const [operators, invites, tenant] = await Promise.all([
    listActiveOperatorsForTenant(tenantId),
    listOperatorInvites(tenantId, { status: 'all', limit: 50 }),
    getTenantById(tenantId),
  ]);
  return c.html(
    <TeamSection
      operators={operators}
      invites={invites}
      tenantName={tenant?.name ?? 'your business'}
      currentOperatorId={currentOperatorId}
      banner={banner}
    />,
  );
}

// ---- Rendering ----

interface TeamSectionProps {
  readonly operators: readonly Operator[];
  readonly invites: readonly OperatorInvite[];
  readonly tenantName: string;
  readonly currentOperatorId: OperatorId;
  readonly banner?: { success?: string; error?: string };
}

const TeamPage: FC<Omit<TeamSectionProps, 'banner'>> = (props) => (
  <html lang="en">
    <head>
      <meta charSet="utf-8" />
      <title>Team · Reeve</title>
      <script src="https://cdn.tailwindcss.com" />
      <script src="https://unpkg.com/htmx.org@1.9.10" />
    </head>
    <body class="bg-stone-50 text-stone-900 font-sans">
      <main class="mx-auto max-w-3xl p-8">
        <header class="mb-6 flex items-baseline justify-between">
          <h1 class="text-2xl font-semibold">Team</h1>
          <a class="text-sm text-stone-500 hover:underline" href="/operator/dashboard">
            ← dashboard
          </a>
        </header>
        <p class="mb-6 text-sm text-stone-600">
          Invite teammates and manage their roles. Only the tenant owner sees this page.
        </p>
        <section id="team-section">
          <TeamSection {...props} />
        </section>
      </main>
    </body>
  </html>
);

const TeamSection: FC<TeamSectionProps> = ({
  operators,
  invites,
  currentOperatorId,
  banner,
}) => {
  const pending = invites.filter((i) => statusOfInvite(i) === 'pending');
  const recent = invites.filter((i) => statusOfInvite(i) !== 'pending').slice(0, 10);
  return (
    <div>
      {banner?.success ? (
        <div class="mb-4 rounded border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-900">
          {banner.success}
        </div>
      ) : null}
      {banner?.error ? (
        <div class="mb-4 rounded border border-red-200 bg-red-50 p-3 text-sm text-red-900">
          {banner.error}
        </div>
      ) : null}

      <section class="rounded border border-stone-200 bg-white p-5">
        <h2 class="text-lg font-medium">Invite a member</h2>
        <p class="mt-1 text-sm text-stone-600">
          We'll email them a one-time link that signs them in as the chosen role. The link expires
          in 7 days.
        </p>
        <form
          class="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-[1fr_180px_auto]"
          hx-post="/operator/team/invite"
          hx-target="#team-section"
          hx-swap="innerHTML"
        >
          <input
            type="email"
            name="email"
            placeholder="email@example.com"
            required
            class="rounded border border-stone-300 bg-white px-3 py-2 text-sm"
          />
          <select
            name="role"
            required
            class="rounded border border-stone-300 bg-white px-3 py-2 text-sm"
          >
            {INVITABLE_ROLES.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
          <button
            type="submit"
            class="rounded bg-stone-900 px-4 py-2 text-sm font-medium text-white hover:bg-stone-800"
          >
            Send invite
          </button>
        </form>
      </section>

      {pending.length > 0 ? (
        <section class="mt-6 rounded border border-stone-200 bg-white p-5">
          <h2 class="text-lg font-medium">Pending invites</h2>
          <ul class="mt-3 divide-y divide-stone-100">
            {pending.map((invite) => (
              <li key={invite.id} class="flex items-center justify-between py-2 text-sm">
                <span>
                  <span class="font-medium">{invite.email}</span>{' '}
                  <span class="text-stone-500">— {invite.role}</span>
                </span>
                <form
                  hx-post="/operator/team/revoke-invite"
                  hx-target="#team-section"
                  hx-swap="innerHTML"
                >
                  <input type="hidden" name="invite_id" value={invite.id} />
                  <button
                    type="submit"
                    class="text-sm text-red-700 hover:underline"
                    hx-confirm="Revoke this invite?"
                  >
                    Revoke
                  </button>
                </form>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section class="mt-6 rounded border border-stone-200 bg-white p-5">
        <h2 class="text-lg font-medium">Active members</h2>
        <ul class="mt-3 divide-y divide-stone-100">
          {operators.map((op) => (
            <li key={op.id} class="flex items-center justify-between py-3 text-sm">
              <div class="flex flex-col">
                <span class="font-medium">{op.displayName}</span>
                <span class="text-xs text-stone-500">
                  {op.email} · joined{' '}
                  {(op.joinedAt ?? op.createdAt).toISOString().slice(0, 10)}
                  {op.id === currentOperatorId ? ' · you' : ''}
                </span>
              </div>
              <div class="flex items-center gap-2">
                {op.role === 'owner' ? (
                  <span class="rounded bg-stone-900 px-2 py-1 text-xs font-medium text-white">
                    owner
                  </span>
                ) : (
                  <form
                    hx-post="/operator/team/role-change"
                    hx-target="#team-section"
                    hx-swap="innerHTML"
                    class="flex items-center gap-2"
                  >
                    <input type="hidden" name="operator_id" value={op.id} />
                    <select
                      name="new_role"
                      class="rounded border border-stone-300 bg-white px-2 py-1 text-xs"
                    >
                      {ASSIGNABLE_NON_OWNER_ROLES.map((r) => (
                        <option key={r} value={r} selected={r === op.role}>
                          {r}
                        </option>
                      ))}
                    </select>
                    <button
                      type="submit"
                      class="rounded border border-stone-300 px-2 py-1 text-xs hover:bg-stone-100"
                    >
                      Save
                    </button>
                  </form>
                )}
                {op.role !== 'owner' ? (
                  <form
                    hx-post="/operator/team/deactivate"
                    hx-target="#team-section"
                    hx-swap="innerHTML"
                  >
                    <input type="hidden" name="operator_id" value={op.id} />
                    <button
                      type="submit"
                      class="text-xs text-red-700 hover:underline"
                      hx-confirm={`Deactivate ${op.displayName}? They lose access immediately.`}
                    >
                      Deactivate
                    </button>
                  </form>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      </section>

      <section class="mt-6 rounded border border-amber-200 bg-amber-50 p-5">
        <h2 class="text-lg font-medium text-amber-900">Transfer ownership</h2>
        <p class="mt-1 text-sm text-amber-900">
          Permanently move owner privileges to another active operator. You are demoted to the role
          you choose. You stay an operator on this tenant.
        </p>
        <form
          class="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-[1fr_180px_auto]"
          hx-post="/operator/team/transfer-ownership"
          hx-target="#team-section"
          hx-swap="innerHTML"
        >
          <select
            name="target_operator_id"
            required
            class="rounded border border-amber-300 bg-white px-3 py-2 text-sm"
          >
            <option value="">— choose new owner —</option>
            {operators
              .filter((op) => op.id !== currentOperatorId && op.role !== 'owner')
              .map((op) => (
                <option key={op.id} value={op.id}>
                  {op.displayName} ({op.email})
                </option>
              ))}
          </select>
          <select
            name="demoted_role"
            class="rounded border border-amber-300 bg-white px-3 py-2 text-sm"
          >
            {ASSIGNABLE_NON_OWNER_ROLES.map((r) => (
              <option key={r} value={r} selected={r === 'journeyman'}>
                I become {r}
              </option>
            ))}
          </select>
          <button
            type="submit"
            class="rounded border border-amber-700 bg-amber-100 px-4 py-2 text-sm font-medium text-amber-900 hover:bg-amber-200"
          >
            Begin transfer
          </button>
        </form>
      </section>

      {recent.length > 0 ? (
        <section class="mt-6 rounded border border-stone-200 bg-white p-5">
          <h2 class="text-lg font-medium">Recent invites</h2>
          <ul class="mt-3 divide-y divide-stone-100">
            {recent.map((invite) => (
              <li key={invite.id} class="flex items-center justify-between py-2 text-sm">
                <span>
                  <span class="font-medium">{invite.email}</span>{' '}
                  <span class="text-stone-500">— {invite.role}</span>
                </span>
                <span class="text-xs text-stone-500">{statusOfInvite(invite)}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
};

const TransferConfirm: FC<{ readonly target: Operator; readonly demotedRole: OperatorRole }> = ({
  target,
  demotedRole,
}) => (
  <div class="rounded border border-red-300 bg-red-50 p-5">
    <h2 class="text-lg font-medium text-red-900">Confirm ownership transfer</h2>
    <p class="mt-2 text-sm text-red-900">
      <strong>{target.displayName}</strong> ({target.email}) will become the owner of this tenant.
      You will lose owner privileges and become a <strong>{demotedRole}</strong>.
    </p>
    <p class="mt-1 text-sm text-red-900">
      This is reversible only if the new owner transfers ownership back to you.
    </p>
    <form
      class="mt-3 flex gap-3"
      hx-post="/operator/team/transfer-ownership"
      hx-target="#team-section"
      hx-swap="innerHTML"
    >
      <input type="hidden" name="target_operator_id" value={target.id} />
      <input type="hidden" name="demoted_role" value={demotedRole} />
      <input type="hidden" name="confirm" value="yes" />
      <button
        type="submit"
        class="rounded bg-red-700 px-4 py-2 text-sm font-medium text-white hover:bg-red-800"
      >
        Yes, transfer ownership
      </button>
      <a
        href="/operator/team"
        class="rounded border border-stone-300 px-4 py-2 text-sm text-stone-900 hover:bg-stone-100"
      >
        Cancel
      </a>
    </form>
  </div>
);
