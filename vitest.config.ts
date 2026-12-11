import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // Several tests reset modules and re-import the Azure SDK inside the test,
    // which takes 1-5 s cold on Windows when every file runs at once, as the
    // pre-commit hook does. The 5 s default failed commits at random; nothing
    // here legitimately takes longer than a second warm.
    testTimeout: 20_000,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      reporter: ['text-summary', 'lcov', 'json-summary'],
      // A floor, not a target. Set just under today's numbers so an honest
      // refactor does not trip it, and raised as coverage improves. The point
      // is that it cannot silently fall: three of the six defects found in the
      // September audit were in paths nothing exercised, and the suite was
      // green throughout.
      thresholds: {
        statements: 77,
        branches: 69,
        functions: 73,
        lines: 79,
      },
    },
  },
});
