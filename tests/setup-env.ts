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

// Load first-party plugins (TCPA, future ones) so tests that consult
// the compliance registry / role catalog see them registered. Dynamic
// import so the static env vars above are in process.env BEFORE the
// app modules' loadEnv() runs at their own module-load time.
const { bootstrapFirstPartyPlugins } = await import('../src/plugins/bootstrap.ts');
await bootstrapFirstPartyPlugins();
