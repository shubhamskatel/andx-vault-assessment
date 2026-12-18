import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // Integration suites start their own anvil instances; keep them from racing for ports.
    fileParallelism: false,
    reporters: ['default', 'json'],
    outputFile: { json: '../evidence/test/backend-vitest.json' },
  },
});
