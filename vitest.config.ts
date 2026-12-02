import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      /**
       * Set to what the suite actually reaches, not to a round number it does not.
       *
       * What the remaining branches are, so nobody has to go and find out: the
       * `.catch(() => …)` arms around filesystem calls that only fire on a failing disk,
       * the TTY checks that pick colour, and the path that spawns the tool interactively
       * — which a test must not take, because it would start a real agent session.
       */
      thresholds: { statements: 94, branches: 82, functions: 94, lines: 94 },
    },
  },
});
