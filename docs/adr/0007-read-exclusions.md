# 0007 Mandatory read exclusions are data

**Status:** accepted (M0). **Requirements:** POL-19, POL-22

**Decision.** `BASELINE_READ_EXCLUSIONS` lists what `fs.read` must never give by default: credentials, secrets, evaluation material, harness-private data, other runs, and paths that are not resolved. The list has a version and no code that evaluates it.

**Details.**
- An action on a file must contain the result of the path resolution. A path that is not resolved has no path field, so an evaluator cannot use it by mistake.
- The full folder `.harness/tasks/` is excluded. A list of only the verifiers is easy to get wrong.
- `READ_EXCLUSION_CASES` in `testing/` gives expected decisions. The policy gate and the sandbox of M2 must pass them.

**Limit.** Patterns do not find each credential. The secret scan and the sandbox are necessary too (threat model, R6).
