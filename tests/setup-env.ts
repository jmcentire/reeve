// Test-only env defaults. Loaded before any test module imports application
// code so that `loadEnv()` succeeds without requiring real credentials in
// CI or local test runs.

process.env.NODE_ENV = process.env.NODE_ENV ?? 'test';
// 'warn' for tests so receptionist/orchestrator failure diagnostics
// surface in vitest output without flooding success runs.
process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? 'warn';
process.env.PORT = process.env.PORT ?? '8081';

process.env.DATABASE_URL =
  process.env.DATABASE_URL ??
  'postgres://reeve:reeve_dev_password@localhost:5432/reeve_test?sslmode=disable';

process.env.SIGNET_STUB_ENCRYPTION_KEY =
  process.env.SIGNET_STUB_ENCRYPTION_KEY ?? 'test-encryption-key-not-for-production-use';

// Platform-admin (super-admin console) allowlist for tests. The
// super-admin-console e2e test signs up an operator with this exact
// email so requirePlatformAdmin() admits it; every other test signs up
// with a random email and is therefore NOT a platform admin, which is
// what the "non-admin cannot reach /admin" assertion relies on. Set
// here (before any app module's loadEnv() runs) because loadEnv caches.
process.env.REEVE_PLATFORM_ADMIN_EMAILS =
  process.env.REEVE_PLATFORM_ADMIN_EMAILS ?? 'platform-admin@reeve.test';

// Load first-party plugins (TCPA, future ones) so tests that consult
// the compliance registry / role catalog see them registered. Dynamic
// import so the static env vars above are in process.env BEFORE the
// app modules' loadEnv() runs at their own module-load time.
const { bootstrapFirstPartyPlugins } = await import('../src/plugins/bootstrap.ts');
await bootstrapFirstPartyPlugins();
