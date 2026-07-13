// Pre-deploy env validator. The function under test is pure (no I/O,
// no process.env reads outside main()): give it a synthetic env, get
// back a check result list. Coverage targets:
//   - prod-only checks gate on NODE_ENV (don't false-fire in dev)
//   - sandbox-shaped values in prod fail
//   - reasonable prod env passes

import { describe, expect, it } from 'vitest';
import { runChecks } from '../../ops/scripts/check-prod-env.js';

const minimalProdEnv = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgres://reeve:pw@db.neon.example/reeve?sslmode=require',
  AUTH_DATABASE_URL: 'postgres://reeve_auth:pw@db.neon.example/reeve?sslmode=require',
  ANTHROPIC_API_KEY: 'sk-ant-api03-xxxxxxxxxxxxxxxxxxxxx',
  RESEND_REEVE_API_KEY: 're_live_xxxxxxx',
  REEVE_PLATFORM_ADMIN_EMAILS: 'founder@reeve.tools',
  BATON_REEVE_CONTROL_URL: 'https://baton-control.reeve.tools',
  BATON_REEVE_CONTROL_API_KEY: 'baton-control-token',
  ALARM_HEARTBEAT_URL: 'https://uptime.betterstack.com/api/v1/heartbeat/tok_example',
  REEVE_BASE_URL: 'https://app.reeve.tools',
  SIGNET_STUB_ENCRYPTION_KEY: 'a'.repeat(48),
  TELNYX_REEVE_API_KEY: 'KEY01...',
  TELNYX_REEVE_PUBLIC_SIGNING_KEY_PEM: '-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----',
  STRIPE_REEVE_SECRET_KEY: 'sk_live_xxxxxxxxxxxxxxxxxxxxxxxx',
  STRIPE_REEVE_PUBLISHABLE_KEY: 'pk_live_xxxxxxxxxxxxxxxxxxxxxxxx',
  STRIPE_REEVE_WEBHOOK_SECRET: 'whsec_xxxxxxxxxxxxxxxxxxxxxxxx',
  QBO_ENV: 'production',
  SENTRY_REEVE_DSN: 'https://abc@o0.ingest.sentry.io/123',
  R2_ACCESS_KEY_ID: 'aws-key',
  R2_SECRET_ACCESS_KEY: 'aws-secret',
  R2_BUCKET: 'reeve-recordings-prod',
  R2_ENDPOINT: 'https://abc.r2.cloudflarestorage.com',
  GCP_REEVE_OAUTH_CLIENT_ID: '1234.apps.googleusercontent.com',
  GCP_REEVE_OAUTH_CLIENT_SECRET: 'GOCSPX-yyyyy',
};

describe('runChecks', () => {
  it('passes a fully-wired production env', () => {
    const checks = runChecks(minimalProdEnv);
    const failures = checks.filter((c) => c.status === 'fail');
    expect(failures).toEqual([]);
  });

  it('fails when NODE_ENV is unset', () => {
    const env = { ...minimalProdEnv };
    (env as Record<string, string | undefined>).NODE_ENV = undefined;
    const checks = runChecks(env as NodeJS.ProcessEnv);
    expect(checks.find((c) => c.name === 'NODE_ENV')?.status).toBe('fail');
  });

  it('fails when a Stripe test key shows up in a prod deploy', () => {
    const checks = runChecks({
      ...minimalProdEnv,
      STRIPE_REEVE_SECRET_KEY: 'sk_test_aaaaaaaaaa',
    });
    expect(checks.find((c) => c.name === 'STRIPE_REEVE_SECRET_KEY mode')?.status).toBe('fail');
  });

  it('fails on localhost REEVE_BASE_URL in prod', () => {
    const checks = runChecks({
      ...minimalProdEnv,
      REEVE_BASE_URL: 'http://localhost:8080',
    });
    expect(checks.find((c) => c.name === 'REEVE_BASE_URL shape')?.status).toBe('fail');
  });

  it('fails on a staging-shaped URL in prod', () => {
    const checks = runChecks({
      ...minimalProdEnv,
      REEVE_BASE_URL: 'https://staging.reeve.tools',
    });
    expect(checks.find((c) => c.name === 'REEVE_BASE_URL shape')?.status).toBe('fail');
  });

  it('fails on an http (non-https) base URL in prod', () => {
    const checks = runChecks({
      ...minimalProdEnv,
      REEVE_BASE_URL: 'http://app.reeve.tools',
    });
    expect(checks.find((c) => c.name === 'REEVE_BASE_URL shape')?.status).toBe('fail');
  });

  it('fails on a localhost DATABASE_URL in prod', () => {
    const checks = runChecks({
      ...minimalProdEnv,
      DATABASE_URL: 'postgres://reeve:pw@localhost:5432/reeve',
    });
    expect(checks.find((c) => c.name === 'DATABASE_URL host')?.status).toBe('fail');
  });

  it('warns (not fails) when QBO_ENV is sandbox in a prod deploy', () => {
    const checks = runChecks({ ...minimalProdEnv, QBO_ENV: 'sandbox' });
    expect(checks.find((c) => c.name === 'QBO_ENV')?.status).toBe('warn');
  });

  it('warns (not fails) when Sentry DSN is missing in prod', () => {
    const env = { ...minimalProdEnv };
    (env as Record<string, string | undefined>).SENTRY_REEVE_DSN = undefined;
    const checks = runChecks(env as NodeJS.ProcessEnv);
    expect(checks.find((c) => c.name === 'SENTRY_REEVE_DSN')?.status).toBe('warn');
  });

  it('warns (not fails) on a short SIGNET_STUB_ENCRYPTION_KEY', () => {
    const checks = runChecks({
      ...minimalProdEnv,
      SIGNET_STUB_ENCRYPTION_KEY: 'short-but-≥-16-bytes!',
    });
    expect(checks.find((c) => c.name === 'SIGNET_STUB_ENCRYPTION_KEY length')?.status).toBe('warn');
  });

  it('does not run prod-only checks when NODE_ENV=staging', () => {
    const checks = runChecks({
      ...minimalProdEnv,
      NODE_ENV: 'staging',
      STRIPE_REEVE_SECRET_KEY: 'sk_test_acceptable_in_staging',
      REEVE_BASE_URL: 'http://localhost:8080',
    });
    // The Stripe-mode and base-URL checks only run when isProd; in
    // staging they shouldn't fire.
    expect(checks.find((c) => c.name === 'STRIPE_REEVE_SECRET_KEY mode')).toBeUndefined();
    expect(checks.find((c) => c.name === 'REEVE_BASE_URL shape')).toBeUndefined();
    // NODE_ENV check still passes for staging.
    expect(checks.find((c) => c.name === 'NODE_ENV')?.status).toBe('pass');
  });

  it('warns (not fails) when Stripe is entirely unset in prod (pre-approval)', () => {
    const env = { ...minimalProdEnv };
    (env as Record<string, string | undefined>).STRIPE_REEVE_SECRET_KEY = undefined;
    (env as Record<string, string | undefined>).STRIPE_REEVE_PUBLISHABLE_KEY = undefined;
    (env as Record<string, string | undefined>).STRIPE_REEVE_WEBHOOK_SECRET = undefined;
    const checks = runChecks(env as NodeJS.ProcessEnv);
    expect(checks.find((c) => c.name === 'Stripe Connect')?.status).toBe('warn');
  });

  it('fails when only the webhook secret is set (silent payment route no-op)', () => {
    // The asymmetric foot-gun: webhook secret without API key passed
    // the old validator but server.ts then refused to mount stripeRoutes.
    const env = { ...minimalProdEnv };
    (env as Record<string, string | undefined>).STRIPE_REEVE_SECRET_KEY = undefined;
    (env as Record<string, string | undefined>).STRIPE_REEVE_PUBLISHABLE_KEY = undefined;
    const checks = runChecks(env as NodeJS.ProcessEnv);
    expect(
      checks.find((c) => c.name === 'STRIPE_REEVE_SECRET_KEY (or RESTRICTED_KEY)')?.status,
    ).toBe('fail');
  });

  it('accepts STRIPE_REEVE_RESTRICTED_KEY as the API key', () => {
    const env = { ...minimalProdEnv };
    (env as Record<string, string | undefined>).STRIPE_REEVE_SECRET_KEY = undefined;
    (env as Record<string, string | undefined>).STRIPE_REEVE_RESTRICTED_KEY =
      'rk_live_xxxxxxxxxxxxx';
    const checks = runChecks(env as NodeJS.ProcessEnv);
    expect(
      checks.find((c) => c.name === 'STRIPE_REEVE_SECRET_KEY (or RESTRICTED_KEY)'),
    ).toBeUndefined();
    expect(checks.find((c) => c.name === 'STRIPE_REEVE_RESTRICTED_KEY mode')?.status).toBe('pass');
  });

  it('fails on missing R2 credentials in prod', () => {
    const env = { ...minimalProdEnv };
    (env as Record<string, string | undefined>).R2_BUCKET = undefined;
    const checks = runChecks(env as NodeJS.ProcessEnv);
    expect(checks.find((c) => c.name === 'R2_BUCKET')?.status).toBe('fail');
  });

  it('fails without a platform-admin page recipient in staging or production', () => {
    const env = { ...minimalProdEnv };
    (env as Record<string, string | undefined>).REEVE_PLATFORM_ADMIN_EMAILS = undefined;
    const prodChecks = runChecks(env as NodeJS.ProcessEnv);
    expect(prodChecks.find((c) => c.name === 'REEVE_PLATFORM_ADMIN_EMAILS')?.status).toBe('fail');

    const stagingChecks = runChecks({ ...env, NODE_ENV: 'staging' } as NodeJS.ProcessEnv);
    expect(stagingChecks.find((c) => c.name === 'REEVE_PLATFORM_ADMIN_EMAILS')?.status).toBe(
      'fail',
    );
  });

  it('fails without the alarm dead-man heartbeat URL in staging or production', () => {
    const env = { ...minimalProdEnv };
    (env as Record<string, string | undefined>).ALARM_HEARTBEAT_URL = undefined;

    const prodChecks = runChecks(env as NodeJS.ProcessEnv);
    expect(prodChecks.find((c) => c.name === 'ALARM_HEARTBEAT_URL')?.status).toBe('fail');

    const stagingChecks = runChecks({ ...env, NODE_ENV: 'staging' } as NodeJS.ProcessEnv);
    expect(stagingChecks.find((c) => c.name === 'ALARM_HEARTBEAT_URL')?.status).toBe('fail');
  });

  it('fails without Baton taint control credentials in staging or production', () => {
    const env = { ...minimalProdEnv };
    (env as Record<string, string | undefined>).BATON_REEVE_CONTROL_URL = undefined;
    (env as Record<string, string | undefined>).BATON_REEVE_CONTROL_API_KEY = undefined;

    const prodChecks = runChecks(env as NodeJS.ProcessEnv);
    expect(prodChecks.find((c) => c.name === 'BATON_REEVE_CONTROL_URL')?.status).toBe('fail');
    expect(prodChecks.find((c) => c.name === 'BATON_REEVE_CONTROL_API_KEY')?.status).toBe('fail');

    const stagingChecks = runChecks({ ...env, NODE_ENV: 'staging' } as NodeJS.ProcessEnv);
    expect(stagingChecks.find((c) => c.name === 'BATON_REEVE_CONTROL_URL')?.status).toBe('fail');
  });
});
