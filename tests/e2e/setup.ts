// E2E tests use the same real Postgres test database as integration tests.
// Register the shared cleanup/reset hooks here so `make test-e2e` is
// independently repeatable and does not rely on a prior integration run to
// truncate fixed-email signup rows from an earlier process.

import { registerTestHooks } from '../integration/_helpers/db-test-fixtures.js';

registerTestHooks();
