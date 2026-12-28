import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts", "scripts/**/*.test.ts"],
    // The tests are pure functions with no shared state, so workers can be used again.
    isolate: false,
    maxWorkers: 4,
    testTimeout: 30_000,
    // Generated-input tests must be repeatable: every property uses the seed in test/seed.ts.
    passWithNoTests: false,
  },
});
