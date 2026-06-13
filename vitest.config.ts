import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Integration and e2e projects share a real Postgres. Several jobs
    // (draftPendingMessages, shipOutboundActions, pollAllTenants*) are
    // cross-tenant cycle handlers that grab every matching row regardless
    // of which test created it. Two test files running such cycles in
    // parallel race on the same queue. Serializing all files removes
    // this entire class of flakiness; the wall-clock cost is small.
    // (We tried per-project fileParallelism: false; vitest 3 ignores it
    // inside the projects array, so we set it at the top level.)
    //
    // singleFork is the second half of the same defense. Without it,
    // vitest spawns multiple worker processes (default pool='threads'
    // or 'forks'), and even with fileParallelism=false the workers
    // cycle one file per worker. Each worker has its own pg pool —
    // but they share the underlying database. Connection-singleton
    // caches and per-worker advisory-lock waits across the same
    // physical Postgres produce a ~50% flake rate on tests touching
    // the events+actions persistence path (kindex watch
    // eaca0ccb5397). singleFork=true keeps everything in a single
    // Node process: one pg pool, deterministic state, no cross-worker
    // confusion.
    fileParallelism: false,
    pool: 'forks',
    poolOptions: {
      forks: {
        singleFork: true,
      },
    },
    projects: [
      {
        test: {
          name: 'unit',
          include: ['tests/unit/**/*.test.ts'],
          environment: 'node',
          setupFiles: ['tests/setup-env.ts'],
        },
      },
      {
        test: {
          name: 'integration',
          include: ['tests/integration/**/*.test.ts'],
          environment: 'node',
          setupFiles: ['tests/setup-env.ts'],
          testTimeout: 30000,
          hookTimeout: 30000,
        },
      },
      {
        test: {
          name: 'e2e',
          include: ['tests/e2e/**/*.test.ts'],
          environment: 'node',
          setupFiles: ['tests/setup-env.ts', 'tests/e2e/setup.ts'],
          testTimeout: 60000,
          hookTimeout: 60000,
        },
      },
    ],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts', 'src/**/*.d.ts'],
    },
  },
  resolve: {
    alias: {
      '@reeve': new URL('./src', import.meta.url).pathname,
    },
  },
});
