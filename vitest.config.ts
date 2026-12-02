import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      // The CLI's own argv plumbing and the launch path are covered by behaviour tests
      // that spawn nothing; the thresholds below are for the logic underneath.
      thresholds: { statements: 90, branches: 85, functions: 90, lines: 90 },
    },
  },
});
