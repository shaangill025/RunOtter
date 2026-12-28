import { defineConfig } from "vitest/config";

const source = (path: string) => new URL(`packages/${path}`, import.meta.url).pathname;

export default defineConfig({
  // The tests use the source of each package, so an old build cannot give a wrong result.
  resolve: {
    alias: [
      { find: /^@harness\/contracts\/testing$/, replacement: source("contracts/testing/index.ts") },
      { find: /^@harness\/([a-z-]+)$/, replacement: source("$1/src/index.ts") },
    ],
  },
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
