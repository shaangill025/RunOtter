import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts", "scripts/**/*.test.ts"],
    // Generated-input tests must be repeatable: every property uses the seed in test/seed.ts.
    passWithNoTests: false,
  },
});
