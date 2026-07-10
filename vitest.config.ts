import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: [
      'tests/**/*.test.ts',
      'packages/beaver-ai/src/**/*.test.ts',
      'packages/cli/src/**/*.test.ts',
      'packages/core/src/**/*.test.ts',
    ],
    environment: 'node',
    testTimeout: 60_000,
  },
});
