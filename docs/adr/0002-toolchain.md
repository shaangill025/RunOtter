# 0002 Toolchain

**Status:** accepted (M0). **Requirements:** QLT-1, QLT-3, SEC-4

**Decision.** Node.js 26 LTS, pnpm 10.21.0, TypeScript 6.0.3, ESLint 10 with typescript-eslint 8.77.0, Vitest 5, all with exact versions.

**Reasons.**
- TypeScript 7 is available, but typescript-eslint 8.77.0 supports only versions below 6.1.0. Without it, the rule against `any` has no check.
- Node.js executes TypeScript scripts directly, so the check scripts need no build tool. The code uses only syntax that Node.js can erase.
- `fast-check` makes generated inputs for the invariant tests. `yaml` reads the examples of SPEC.md. Both are development dependencies.
- CI actions have a commit SHA, not a tag.

**Result.** Move to TypeScript 7 when typescript-eslint supports it.
