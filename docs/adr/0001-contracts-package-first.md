# 0001 Create packages when they get code

**Status:** accepted (M0). **Requirements:** QLT-5, QLT-7

**Decision.** Create only `packages/contracts` in M0. `docs/architecture.md` describes the other packages, and a script checks the dependency directions.

**Options.** (a) All packages now: agrees with the layout of section 3, but gives eight empty packages. (b) One package now: less to maintain, and the boundaries stay visible in the document and the script.

**Result.** Option (b). Fakes and contract suites are in `testing/`, with their own entry point and TypeScript project. The production project cannot see that folder.
