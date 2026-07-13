// Pre-deploy environment validator for reeve. Runs against the
// secrets that will be active on the target Fly app and refuses to
// proceed when any production-shaped requirement is missing or when
// any value looks sandbox-shaped against a NODE_ENV=production target.
//
// Usage:
//   tsx ops/scripts/check-prod-env.ts                    # validates process.env
//   fly ssh console -a reeve -C "node /app/dist/ops/scripts/check-prod-env.js"
//
// Exit codes:
//   0  all checks passed
//   1  one or more required checks failed
//
// The script complements env.ts (which validates shape at boot) by
// adding production-specific *value* checks: that test_-prefixed
// Stripe keys, sandbox QBO settings, localhost URLs, etc. don't
// leak into a NODE_ENV=production deploy.

interface CheckResult {
  readonly name: string;
  readonly status: 'pass' | 'fail' | 'warn';
  readonly detail?: string;
}

function runChecks(env: NodeJS.ProcessEnv): readonly CheckResult[] {
  const isProd = env.NODE_ENV === 'production';
  const isStaging = env.NODE_ENV === 'staging';
  const checks: CheckResult[] = [];

  // 1. NODE_ENV must be a non-dev value or we're not validating prod.
  if (isProd || isStaging) {
    checks.push({ name: 'NODE_ENV', status: 'pass', detail: env.NODE_ENV ?? '' });
  } else {
    checks.push({
      name: 'NODE_ENV',
      status: 'fail',
      detail: `expected 'production' or 'staging', got '${env.NODE_ENV ?? 'unset'}'`,
    });
  }

  // 2. Required core secrets present.
  for (const key of [
    'DATABASE_URL',
    'AUTH_DATABASE_URL',
    'ANTHROPIC_API_KEY',
    'RESEND_REEVE_API_KEY',
    'REEVE_BASE_URL',
    'SIGNET_STUB_ENCRYPTION_KEY',
    'TELNYX_REEVE_API_KEY',
    'TELNYX_REEVE_PUBLIC_SIGNING_KEY_PEM',
  ]) {
    checks.push(
      env[key] ? { name: key, status: 'pass' } : { name: key, status: 'fail', detail: 'unset' },
    );
  }

  // 3. SIGNET_STUB_ENCRYPTION_KEY length sanity (env.ts enforces ≥16
  // but a 16-byte literal in prod is not enough entropy).
  if (env.SIGNET_STUB_ENCRYPTION_KEY) {
    const len = env.SIGNET_STUB_ENCRYPTION_KEY.length;
    checks.push(
      len >= 32
        ? { name: 'SIGNET_STUB_ENCRYPTION_KEY length', status: 'pass', detail: `${len} chars` }
        : {
            name: 'SIGNET_STUB_ENCRYPTION_KEY length',
            status: 'warn',
            detail: `${len} chars (recommend ≥32 for prod)`,
          },
    );
  }

  // 4. Stripe Connect: all-or-nothing per launch-checklist Phase C.
  // Either Stripe is fully wired (API key + webhook secret + publishable
  // key, all live-shaped), or it is entirely unset and the runtime
  // declines to mount stripeRoutes (server.ts:160). The asymmetric case
  // — webhook secret without API key — is a foot-gun: the runtime
  // silently no-ops payments, but the operator believes Stripe is
  // configured because the validator passed.
  if (isProd) {
    const hasApiKey = Boolean(env.STRIPE_REEVE_SECRET_KEY || env.STRIPE_REEVE_RESTRICTED_KEY);
    const hasWebhookSecret = Boolean(env.STRIPE_REEVE_WEBHOOK_SECRET);
    const hasPublishableKey = Boolean(env.STRIPE_REEVE_PUBLISHABLE_KEY);
    const anyStripe = hasApiKey || hasWebhookSecret || hasPublishableKey;

    if (!anyStripe) {
      checks.push({
        name: 'Stripe Connect',
        status: 'warn',
        detail: 'unset; payment routes will not mount (acceptable pre-Stripe-approval)',
      });
    } else {
      // Partial config — flag every missing piece.
      if (!hasApiKey) {
        checks.push({
          name: 'STRIPE_REEVE_SECRET_KEY (or RESTRICTED_KEY)',
          status: 'fail',
          detail:
            'unset while other Stripe vars are set; server.ts will silently skip stripeRoutes mount',
        });
      }
      if (!hasWebhookSecret) {
        checks.push({
          name: 'STRIPE_REEVE_WEBHOOK_SECRET',
          status: 'fail',
          detail: 'unset; webhooks will reject every event',
        });
      }
      // Test-mode prefix checks for whichever keys are present.
      if (env.STRIPE_REEVE_SECRET_KEY) {
        const looksTest = env.STRIPE_REEVE_SECRET_KEY.startsWith('sk_test_');
        checks.push(
          looksTest
            ? {
                name: 'STRIPE_REEVE_SECRET_KEY mode',
                status: 'fail',
                detail: 'looks like a test_ key in a prod deploy',
              }
            : {
                name: 'STRIPE_REEVE_SECRET_KEY mode',
                status: 'pass',
                detail: 'live mode (sk_live_ prefix)',
              },
        );
      }
      if (env.STRIPE_REEVE_RESTRICTED_KEY) {
        const looksTest = env.STRIPE_REEVE_RESTRICTED_KEY.startsWith('rk_test_');
        checks.push(
          looksTest
            ? {
                name: 'STRIPE_REEVE_RESTRICTED_KEY mode',
                status: 'fail',
                detail: 'looks like a test_ key in a prod deploy',
              }
            : {
                name: 'STRIPE_REEVE_RESTRICTED_KEY mode',
                status: 'pass',
                detail: 'live mode (rk_live_ prefix)',
              },
        );
      }
      if (env.STRIPE_REEVE_PUBLISHABLE_KEY) {
        const looksTest = env.STRIPE_REEVE_PUBLISHABLE_KEY.startsWith('pk_test_');
        checks.push(
          looksTest
            ? {
                name: 'STRIPE_REEVE_PUBLISHABLE_KEY mode',
                status: 'fail',
                detail: 'looks like a test_ key in a prod deploy',
              }
            : { name: 'STRIPE_REEVE_PUBLISHABLE_KEY mode', status: 'pass' },
        );
      }
      if (hasApiKey && hasWebhookSecret) {
        checks.push({ name: 'STRIPE_REEVE_WEBHOOK_SECRET', status: 'pass' });
      }
    }
  }

  // 5. QBO_ENV — fine to be 'sandbox' in prod (Intuit production
  // approval is a separate process), but flag it loudly so we don't
  // ship sandbox imports to a real customer by accident.
  if (isProd) {
    if (env.QBO_ENV === 'production') {
      checks.push({ name: 'QBO_ENV', status: 'pass', detail: 'production' });
    } else {
      checks.push({
        name: 'QBO_ENV',
        status: 'warn',
        detail:
          'sandbox in a prod deploy — design partner sees sandbox QBO until Intuit approval lands',
      });
    }
  }

  // 6. REEVE_BASE_URL must look prod-shaped in a prod deploy.
  if (isProd && env.REEVE_BASE_URL) {
    const url = env.REEVE_BASE_URL.toLowerCase();
    if (url.includes('localhost') || url.includes('127.0.0.1')) {
      checks.push({
        name: 'REEVE_BASE_URL shape',
        status: 'fail',
        detail: 'localhost in a prod deploy',
      });
    } else if (url.includes('staging') || url.includes('preview')) {
      checks.push({
        name: 'REEVE_BASE_URL shape',
        status: 'fail',
        detail: 'staging-shaped URL in a prod deploy',
      });
    } else if (!url.startsWith('https://')) {
      checks.push({
        name: 'REEVE_BASE_URL shape',
        status: 'fail',
        detail: 'not https in a prod deploy',
      });
    } else {
      checks.push({ name: 'REEVE_BASE_URL shape', status: 'pass', detail: env.REEVE_BASE_URL });
    }
  }

  // 7. DATABASE_URL must not point at localhost in prod.
  if (isProd && env.DATABASE_URL) {
    const looksLocal =
      env.DATABASE_URL.includes('localhost') || env.DATABASE_URL.includes('127.0.0.1');
    checks.push(
      looksLocal
        ? {
            name: 'DATABASE_URL host',
            status: 'fail',
            detail: 'localhost in a prod deploy',
          }
        : { name: 'DATABASE_URL host', status: 'pass' },
    );
  }

  // 8. Sentry DSN strongly recommended in prod (warn not fail — there
  // are honest reasons to delay wiring it in the first 48h).
  if (isProd) {
    checks.push(
      env.SENTRY_REEVE_DSN
        ? { name: 'SENTRY_REEVE_DSN', status: 'pass' }
        : {
            name: 'SENTRY_REEVE_DSN',
            status: 'warn',
            detail: 'Sentry not wired in prod — only structured logs capture errors',
          },
    );
  }

  // 9. page-operator alarms are operational controls, not log hints. A
  // deploy without an explicit platform-admin recipient cannot claim a
  // working escalation path.
  if (isProd || isStaging) {
    const recipients = (env.REEVE_PLATFORM_ADMIN_EMAILS ?? '')
      .split(',')
      .map((email) => email.trim())
      .filter(Boolean);
    checks.push(
      recipients.length > 0
        ? {
            name: 'REEVE_PLATFORM_ADMIN_EMAILS',
            status: 'pass',
            detail: `${recipients.length} page recipient${recipients.length === 1 ? '' : 's'}`,
          }
        : {
            name: 'REEVE_PLATFORM_ADMIN_EMAILS',
            status: 'fail',
            detail: 'unset or empty; page-operator alarms have no recipient',
          },
    );
  }

  // 10. Baton taint control is required in deployed environments. The
  // endpoint drains Baton's in-memory violation buffer, so an absent client
  // would turn a declared page alarm into a permanently unknown signal.
  if (isProd || isStaging) {
    for (const key of ['BATON_REEVE_CONTROL_URL', 'BATON_REEVE_CONTROL_API_KEY']) {
      checks.push(
        env[key]
          ? { name: key, status: 'pass' }
          : {
              name: key,
              status: 'fail',
              detail: 'unset; Baton TaintScanner violations cannot be observed or paged',
            },
      );
    }
  }

  // 10b. Alarm-runner heartbeat is the dead-man's switch for the whole
  // alarm control plane: the runner pings this URL after each successful
  // evaluation cycle and the external monitor pages when the pings stop.
  // Without it a dead scheduler/alarm runner is silent — alarms stop
  // evaluating and nothing notices. Mirrors the fail-closed boot check in
  // configureAlarmHeartbeatFromEnv.
  if (isProd || isStaging) {
    checks.push(
      env.ALARM_HEARTBEAT_URL
        ? { name: 'ALARM_HEARTBEAT_URL', status: 'pass' }
        : {
            name: 'ALARM_HEARTBEAT_URL',
            status: 'fail',
            detail: 'unset; a dead alarm runner cannot page (no dead-man heartbeat)',
          },
    );
  }

  // 11. R2 storage required in prod for voice recordings.
  if (isProd) {
    for (const key of ['R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET', 'R2_ENDPOINT']) {
      checks.push(
        env[key]
          ? { name: key, status: 'pass' }
          : {
              name: key,
              status: 'fail',
              detail: 'unset; voicemail recordings will 503',
            },
      );
    }
  }

  // 12. OAuth providers — Google is required for the email/calendar
  // surface; Intuit is optional until QBO_ENV=production.
  if (isProd) {
    checks.push(
      env.GCP_REEVE_OAUTH_CLIENT_ID && env.GCP_REEVE_OAUTH_CLIENT_SECRET
        ? { name: 'GCP_REEVE_OAUTH credentials', status: 'pass' }
        : {
            name: 'GCP_REEVE_OAUTH credentials',
            status: 'fail',
            detail: 'one or both unset; Gmail + Calendar will not function',
          },
    );
  }

  // 13. ADMIN_INJECT_TOKEN must be unset in production. The inject
  // harness is for staging rehearsal only; if a token is present in a
  // prod deploy, server.ts refuses to register the routes — but we
  // want the operator to know loudly so the secret gets unset rather
  // than left in place as a time bomb.
  if (isProd) {
    checks.push(
      env.ADMIN_INJECT_TOKEN
        ? {
            name: 'ADMIN_INJECT_TOKEN',
            status: 'fail',
            detail:
              'set in a prod deploy; unset via `fly secrets unset ADMIN_INJECT_TOKEN -a reeve`',
          }
        : { name: 'ADMIN_INJECT_TOKEN', status: 'pass', detail: 'unset (correct for prod)' },
    );
  }

  return checks;
}

function render(checks: readonly CheckResult[]): string {
  const lines: string[] = [];
  for (const c of checks) {
    const icon = c.status === 'pass' ? '[ok]' : c.status === 'warn' ? '[warn]' : '[FAIL]';
    const detail = c.detail ? ` — ${c.detail}` : '';
    lines.push(`${icon} ${c.name}${detail}`);
  }
  return lines.join('\n');
}

function main(): void {
  const checks = runChecks(process.env);
  const output = render(checks);
  process.stdout.write(`${output}\n`);

  const failures = checks.filter((c) => c.status === 'fail').length;
  const warnings = checks.filter((c) => c.status === 'warn').length;
  const passes = checks.filter((c) => c.status === 'pass').length;
  process.stdout.write(`\nsummary: ${passes} pass, ${warnings} warn, ${failures} fail\n`);

  if (failures > 0) process.exit(1);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}

export { runChecks };
export type { CheckResult };
