import { defineConfig } from "vitest/config";

const source = (path: string) => new URL(`packages/${path}`, import.meta.url).pathname;

const TESTS = ["packages/*/test/**/*.test.ts", "packages/engines/*/test/**/*.test.ts"];

export default defineConfig({
  // The tests use the source of each package, so an old build cannot give a wrong result.
  resolve: {
    alias: [
      { find: /^@harness\/engine-([a-z-]+)$/, replacement: source("engines/$1/src/index.ts") },
      { find: /^@harness\/([a-z-]+)\/testing$/, replacement: source("$1/testing/index.ts") },
      { find: /^@harness\/([a-z-]+)\/([a-z-]+)$/, replacement: source("$1/src/$2/index.ts") },
      { find: /^@harness\/([a-z-]+)$/, replacement: source("$1/src/index.ts") },
    ],
  },
  test: {
    projects: [
      { extends: true, test: { name: "unit", include: [...TESTS, "scripts/**/*.test.ts"], exclude: ["**/*.docker.test.ts", "**/node_modules/**"] } },
      // Only `pnpm test:docker` starts these. They fail if Docker is absent.
      { extends: true, test: { name: "docker", include: TESTS.map((t) => t.replace(".test.ts", ".docker.test.ts")) } },
    ],
    // The tests are pure functions with no shared state, so workers can be used again.
    isolate: false,
    maxWorkers: 4,
    testTimeout: 30_000,
    // Generated-input tests must be repeatable: every property uses the seed in test/seed.ts.
    passWithNoTests: false,
  },
});
