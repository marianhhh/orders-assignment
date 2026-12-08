import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Integration test files share one database, so files run one at a time (a root-level option).
    fileParallelism: false,
    projects: [
      { test: { name: 'unit', include: ['test/unit/**/*.test.ts'] } },
      {
        test: {
          name: 'integration',
          include: ['test/integration/**/*.test.ts'],
          // Needs Postgres (TEST_DATABASE_URL) and, for the queue test, Redis.
          globalSetup: ['./test/globalSetup.ts'],
          testTimeout: 30_000,
          hookTimeout: 30_000,
        },
      },
    ],
  },
});
