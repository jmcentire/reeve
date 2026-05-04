// Operator settings — tenant-level configurations the operator can
// change without going through onboarding. Onboarding stays MVP +
// sine-qua-non; everything else lives here.
//
// Currently covers:
//   - Receptionist voice profile (which canonical voice the agent
//     uses when drafting customer replies).
//
// Future additions land here as more configurable preferences exist:
//   - Voice answer mode (voicemail / live) — the column already
//     exists on tenants but the UI lives in onboarding today.
//   - Per-skill ICL demonstration count.
//   - Per-skill confidence-threshold overrides.
//
// Authorization: owner-only. Settings change tenant-wide behavior;
// journeymen and apprentices have their own permission scope but
// don't get to change the receptionist's voice on a whim.

import { Hono } from 'hono';
import type { FC } from 'hono/jsx';
import {
  type ReceptionistVoiceProfileId,
  type Tenant,
} from '../../domain/types.js';
import { logger } from '../../observability/logger.js';
import {
  getTenantById,
  setTenantReceptionistVoiceProfile,
} from '../../persistence/tenants.js';
import { VOICE_PROFILES } from '../../agents/voice-profiles.js';
import { requireAuth } from '../auth/middleware.js';

export function settingsRoutes(): Hono {
  const app = new Hono();

  app.get('/operator/settings', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    if (auth.operator.role !== 'owner') return c.html(<NotPermitted />, 403);
    const tenant = await getTenantById(auth.tenantId);
    if (!tenant) return c.html(<NotFound />, 404);
    return c.html(<SettingsPage tenant={tenant} />);
  });

  app.post('/operator/settings/voice-profile', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    if (auth.operator.role !== 'owner') return c.html(<NotPermitted />, 403);
    const form = await c.req.formData();
    const raw = (form.get('voice_profile') ?? '').toString();
    if (!isValidProfileId(raw)) {
      return c.html(<VoiceProfileSection tenant={await reloadTenant(auth.tenantId)} error="Invalid profile selection." />);
    }
    try {
      const updated = await setTenantReceptionistVoiceProfile(auth.tenantId, raw);
      return c.html(<VoiceProfileSection tenant={updated} success="Voice profile updated. Takes effect on the next inbound message." />);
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

  return app;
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

const SettingsPage: FC<{ readonly tenant: Tenant }> = ({ tenant }) => (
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
        <p class="mb-6 text-sm text-stone-600">
          Tenant-level preferences. Changes take effect on the next applicable agent run.
        </p>
        <section id="voice-profile-section">
          <VoiceProfileSection tenant={tenant} />
        </section>
      </main>
    </body>
  </html>
);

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
        How the receptionist sounds when drafting replies to customers. Pick the profile that
        best matches your business; the customer-service defaults (no sarcasm, repeat back
        specifics, etc.) apply across every profile.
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
              <input
                type="radio"
                name="voice_profile"
                value={p.id}
                checked={current === p.id}
              />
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
      {success ? (
        <p class="mt-3 text-sm text-emerald-700">{success}</p>
      ) : null}
      {error ? <p class="mt-3 text-sm text-red-700">{error}</p> : null}
    </div>
  );
};
