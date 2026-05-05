// Operator settings — a mix of tenant-level configurations the
// owner can change and per-operator preferences each operator
// owns. The page renders both; route-level guards refuse
// tenant-level changes from non-owners while letting any operator
// manage their own notification preferences.
//
// Sections today:
//   - Receptionist voice profile (owner-only, tenant-wide).
//   - Notification preferences matrix (per-operator).
//
// Future additions land here as more configurable preferences exist:
//   - Voice answer mode (voicemail / live) — the column already
//     exists on tenants but the UI lives in onboarding today.
//   - Per-skill ICL demonstration count.
//   - Per-skill confidence-threshold overrides.

import { Hono } from 'hono';
import type { FC } from 'hono/jsx';
import { VOICE_PROFILES } from '../../agents/voice-profiles.js';
import type { Operator, ReceptionistVoiceProfileId, Tenant } from '../../domain/types.js';
import {
  ALL_CHANNELS,
  NOTIFICATION_TYPES,
  type NotificationChannel,
  type NotificationType,
  defaultPreferenceFor,
  isNotificationChannel,
  isNotificationType,
} from '../../notifications/types.js';
import { logger } from '../../observability/logger.js';
import {
  listPreferencesFor,
  setPreference,
} from '../../persistence/operator-notification-prefs.js';
import { getTenantById, setTenantReceptionistVoiceProfile } from '../../persistence/tenants.js';
import { requireAuth } from '../auth/middleware.js';

export function settingsRoutes(): Hono {
  const app = new Hono();

  app.get('/operator/settings', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    const tenant = auth.operator.role === 'owner' ? await getTenantById(auth.tenantId) : null;
    if (auth.operator.role === 'owner' && !tenant) return c.html(<NotFound />, 404);
    const prefs = await loadEffectiveMatrix(auth.tenantId, auth.operator.id);
    return c.html(<SettingsPage tenant={tenant} operator={auth.operator} prefMatrix={prefs} />);
  });

  app.post('/operator/settings/voice-profile', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    if (auth.operator.role !== 'owner') return c.html(<NotPermitted />, 403);
    const form = await c.req.formData();
    const raw = (form.get('voice_profile') ?? '').toString();
    if (!isValidProfileId(raw)) {
      return c.html(
        <VoiceProfileSection
          tenant={await reloadTenant(auth.tenantId)}
          error="Invalid profile selection."
        />,
      );
    }
    try {
      const updated = await setTenantReceptionistVoiceProfile(auth.tenantId, raw);
      return c.html(
        <VoiceProfileSection
          tenant={updated}
          success="Voice profile updated. Takes effect on the next inbound message."
        />,
      );
    } catch (err) {
      logger.warn(
        { tenantId: auth.tenantId, err: err instanceof Error ? err.message : String(err) },
        'failed to update receptionist voice profile',
      );
      return c.html(
        <VoiceProfileSection
          tenant={await reloadTenant(auth.tenantId)}
          error="Could not save. Try again."
        />,
      );
    }
  });

  // Toggle a single (notification_type, channel) cell. Each cell is
  // its own form so HTMX can swap just the checkbox label, no big
  // re-render. The route validates type + channel against the
  // registry — anything outside the registered set is rejected.
  app.post('/operator/settings/notifications', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    const form = await c.req.formData();
    const typeRaw = (form.get('notification_type') ?? '').toString();
    const channelRaw = (form.get('channel') ?? '').toString();
    const enabledRaw = (form.get('enabled') ?? '').toString();
    if (!isNotificationType(typeRaw) || !isNotificationChannel(channelRaw)) {
      return c.html('Invalid preference', 400);
    }
    const enabled = enabledRaw === 'true' || enabledRaw === 'on';
    try {
      await setPreference(auth.tenantId, auth.operator.id, typeRaw, channelRaw, enabled);
    } catch (err) {
      logger.warn(
        {
          operatorId: auth.operator.id,
          type: typeRaw,
          channel: channelRaw,
          err: err instanceof Error ? err.message : String(err),
        },
        'failed to set notification preference',
      );
      return c.html('Could not save', 500);
    }
    return c.html(<PrefCell type={typeRaw} channel={channelRaw} enabled={enabled} />);
  });

  return app;
}

type PrefMatrix = Readonly<
  Record<NotificationType, Readonly<Record<NotificationChannel, boolean>>>
>;

async function loadEffectiveMatrix(
  tenantId: Parameters<typeof setPreference>[0],
  operatorId: Parameters<typeof setPreference>[1],
): Promise<PrefMatrix> {
  const overrides = await listPreferencesFor(tenantId, operatorId);
  const matrix: Record<NotificationType, Record<NotificationChannel, boolean>> = {
    action_needs_review: {
      email: defaultPreferenceFor('action_needs_review', 'email'),
      in_app: defaultPreferenceFor('action_needs_review', 'in_app'),
      sms: defaultPreferenceFor('action_needs_review', 'sms'),
      push: defaultPreferenceFor('action_needs_review', 'push'),
    },
    team_member_joined: {
      email: defaultPreferenceFor('team_member_joined', 'email'),
      in_app: defaultPreferenceFor('team_member_joined', 'in_app'),
      sms: defaultPreferenceFor('team_member_joined', 'sms'),
      push: defaultPreferenceFor('team_member_joined', 'push'),
    },
    invite_revoked: {
      email: defaultPreferenceFor('invite_revoked', 'email'),
      in_app: defaultPreferenceFor('invite_revoked', 'in_app'),
      sms: defaultPreferenceFor('invite_revoked', 'sms'),
      push: defaultPreferenceFor('invite_revoked', 'push'),
    },
    role_changed: {
      email: defaultPreferenceFor('role_changed', 'email'),
      in_app: defaultPreferenceFor('role_changed', 'in_app'),
      sms: defaultPreferenceFor('role_changed', 'sms'),
      push: defaultPreferenceFor('role_changed', 'push'),
    },
    ownership_transferred: {
      email: defaultPreferenceFor('ownership_transferred', 'email'),
      in_app: defaultPreferenceFor('ownership_transferred', 'in_app'),
      sms: defaultPreferenceFor('ownership_transferred', 'sms'),
      push: defaultPreferenceFor('ownership_transferred', 'push'),
    },
  };
  for (const o of overrides) matrix[o.notificationType][o.channel] = o.enabled;
  return matrix;
}

async function reloadTenant(id: Parameters<typeof getTenantById>[0]): Promise<Tenant> {
  const t = await getTenantById(id);
  if (!t) throw new Error(`tenant ${id} not found after settings update`);
  return t;
}

function isValidProfileId(s: string): s is ReceptionistVoiceProfileId {
  return s in VOICE_PROFILES;
}

const NotPermitted: FC = () => (
  <html lang="en">
    <body class="bg-stone-50 text-stone-900 font-sans">
      <main class="mx-auto max-w-xl p-8">
        <p>Settings are owner-only.</p>
      </main>
    </body>
  </html>
);

const NotFound: FC = () => (
  <html lang="en">
    <body class="bg-stone-50 text-stone-900 font-sans">
      <main class="mx-auto max-w-xl p-8">
        <p>Tenant not found.</p>
      </main>
    </body>
  </html>
);

interface SettingsPageProps {
  readonly tenant: Tenant | null;
  readonly operator: Operator;
  readonly prefMatrix: PrefMatrix;
}

const SettingsPage: FC<SettingsPageProps> = ({ tenant, operator, prefMatrix }) => (
  <html lang="en">
    <head>
      <meta charSet="utf-8" />
      <title>Settings · Reeve</title>
      <script src="https://cdn.tailwindcss.com" />
      <script src="https://unpkg.com/htmx.org@1.9.10" />
    </head>
    <body class="bg-stone-50 text-stone-900 font-sans">
      <main class="mx-auto max-w-2xl p-8">
        <header class="mb-6 flex items-baseline justify-between">
          <h1 class="text-2xl font-semibold">Settings</h1>
          <a class="text-sm text-stone-500 hover:underline" href="/operator/dashboard">
            ← dashboard
          </a>
        </header>
        {tenant ? (
          <>
            <p class="mb-6 text-sm text-stone-600">
              Tenant-level preferences. Changes take effect on the next applicable agent run.
            </p>
            <section id="voice-profile-section" class="mb-8">
              <VoiceProfileSection tenant={tenant} />
            </section>
          </>
        ) : null}
        <section id="notification-prefs-section">
          <NotificationPrefsSection operator={operator} prefMatrix={prefMatrix} />
        </section>
      </main>
    </body>
  </html>
);

const NotificationPrefsSection: FC<{
  readonly operator: Operator;
  readonly prefMatrix: PrefMatrix;
}> = ({ operator, prefMatrix }) => (
  <div class="rounded border border-stone-200 bg-white p-5">
    <h2 class="text-lg font-medium">Notifications</h2>
    <p class="mt-1 text-sm text-stone-600">
      How you'd like Reeve to reach you. The bell icon on your dashboard always shows everything;
      the channels below decide what else gets a copy.
    </p>
    <p class="mt-1 text-xs text-stone-500">
      Changes save automatically. SMS and push notifications are reserved for a future release; the
      toggles are visible so you can opt in ahead of time.
    </p>
    <p class="mt-1 text-xs text-stone-500">Signed in as {operator.email}</p>
    <div class="mt-4 overflow-x-auto rounded border border-stone-200">
      <table class="w-full text-sm">
        <thead class="bg-stone-100 text-stone-700">
          <tr>
            <th class="text-left px-3 py-2 font-medium">Notification</th>
            {ALL_CHANNELS.map((ch) => (
              <th key={ch} class="text-center px-3 py-2 font-medium">
                {channelLabel(ch)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {NOTIFICATION_TYPES.map((meta) => (
            <tr key={meta.type} class="border-t border-stone-100">
              <td class="px-3 py-2">
                <p class="font-medium">{meta.label}</p>
                <p class="text-xs text-stone-600">{meta.description}</p>
              </td>
              {ALL_CHANNELS.map((ch) => (
                <td key={ch} class="px-3 py-2 text-center">
                  <PrefCell type={meta.type} channel={ch} enabled={prefMatrix[meta.type][ch]} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  </div>
);

function channelLabel(ch: NotificationChannel): string {
  switch (ch) {
    case 'in_app':
      return 'In-app';
    case 'email':
      return 'Email';
    case 'sms':
      return 'SMS';
    case 'push':
      return 'Push';
  }
}

const PrefCell: FC<{
  readonly type: NotificationType;
  readonly channel: NotificationChannel;
  readonly enabled: boolean;
}> = ({ type, channel, enabled }) => {
  const cellId = `pref-${type}-${channel}`;
  const nextEnabled = !enabled;
  return (
    <span id={cellId} class="inline-block">
      <button
        type="button"
        hx-post="/operator/settings/notifications"
        hx-target={`#${cellId}`}
        hx-swap="outerHTML"
        hx-vals={JSON.stringify({
          notification_type: type,
          channel,
          enabled: nextEnabled ? 'true' : 'false',
        })}
        class={
          enabled
            ? 'inline-flex items-center justify-center w-12 h-6 rounded-full bg-stone-900 text-xs text-white'
            : 'inline-flex items-center justify-center w-12 h-6 rounded-full bg-stone-200 text-xs text-stone-700'
        }
        aria-label={`Toggle ${type} ${channel}`}
      >
        {enabled ? 'on' : 'off'}
      </button>
    </span>
  );
};

const VoiceProfileSection: FC<{
  readonly tenant: Tenant;
  readonly success?: string;
  readonly error?: string;
}> = ({ tenant, success, error }) => {
  const current = tenant.receptionistVoiceProfile;
  return (
    <div class="rounded border border-stone-200 bg-white p-5">
      <h2 class="text-lg font-medium">Receptionist voice profile</h2>
      <p class="mt-1 text-sm text-stone-600">
        How the receptionist sounds when drafting replies to customers. Pick the profile that best
        matches your business; the customer-service defaults (no sarcasm, repeat back specifics,
        etc.) apply across every profile.
      </p>
      <form
        class="mt-4 space-y-3"
        hx-post="/operator/settings/voice-profile"
        hx-target="#voice-profile-section"
        hx-swap="innerHTML"
      >
        {Object.values(VOICE_PROFILES).map((p) => (
          <label
            key={p.id}
            class={`flex cursor-pointer flex-col rounded border p-3 ${
              current === p.id ? 'border-stone-900 bg-stone-100' : 'border-stone-200'
            }`}
          >
            <span class="flex items-center gap-2">
              <input type="radio" name="voice_profile" value={p.id} checked={current === p.id} />
              <span class="font-medium">{p.name}</span>
              {current === p.id ? (
                <span class="rounded bg-stone-900 px-2 py-0.5 text-xs font-medium text-white">
                  current
                </span>
              ) : null}
            </span>
            <span class="ml-6 mt-1 text-sm text-stone-600">{p.description}</span>
          </label>
        ))}
        <button
          type="submit"
          class="rounded bg-stone-900 px-4 py-2 text-sm font-medium text-white hover:bg-stone-800"
        >
          Save profile
        </button>
      </form>
      {success ? <p class="mt-3 text-sm text-emerald-700">{success}</p> : null}
      {error ? <p class="mt-3 text-sm text-red-700">{error}</p> : null}
    </div>
  );
};
