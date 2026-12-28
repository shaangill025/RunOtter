# M0 acceptance report

Date: 2026-12-27. Branch: `m0-contracts`. **Result: complete, locally and in CI.** Pull request: [shaangill025/RunOtter#1](https://github.com/shaangill025/RunOtter/pull/1).

## Definition of done (SPEC.md, section 13)

| Item | Result | Evidence |
| --- | --- | --- |
| `pnpm lint` and `pnpm test` locally | Satisfactory | 456 tests in 14 files, also in a clean clone of commit `54bc2dd` |
| `pnpm lint` and `pnpm test` in CI | Satisfactory | [run 52203694969](https://github.com/shaangill025/RunOtter/actions/runs/52203694969) for commit `2d40c03`: the jobs `verify` and `supply-chain` pass |
| One storage suite, two fakes, the same results | Satisfactory | `test/ports/contracts.test.ts`: 12 cases. Six storages with a defect fail the suite |
| Each transition, refusal of others, replay | Satisfactory | `test/run/transitions.test.ts`, `test/run/rebuild.test.ts` |
| Assurance level for each combination | Satisfactory | `test/engine/assurance.test.ts`: 393216 combinations of all conditions, and 18750 of the operation controls. A status other than `verified` never increases the level, for each of the 13 capabilities |
| RFC 8785, money, schema versions | Satisfactory | `test/formats/` |
| Tests with generated inputs | Satisfactory | State machine, replay, canonical form, reservations, and expiry use generated inputs. The assurance test is exhaustive instead |
| Architecture and import check | Satisfactory | `docs/architecture.md`, `pnpm check:boundaries` |
| Threat model with a control and an ID for each threat | Satisfactory with a limit | 29 threats. T12 is open: its ID is only a partial control (R1) |
| Trace of each implemented ID | Satisfactory | `docs/trace.md`: 90 IDs |

## Checks

| Check | Result |
| --- | --- |
| Lint, type check, tests, trace, boundaries | Pass |
| `pnpm install --frozen-lockfile` in a clean clone | Pass |
| Built entry points `.` and `./testing` | Import correctly. The storage suite passes on the built files. The main entry point contains no fake |
| `pnpm audit --audit-level high` | No known vulnerabilities |
| Secret scan with gitleaks | Pass in CI, for the full history. The tool is not on the local computer |
| Validation of the CI file with actionlint | **Not done.** The tool is not on the local computer. GitHub accepted the file and ran the two jobs |
| Tests on the pinned Node 26.15.1 | Pass in CI. The local version is 26.10.0, which the package permits |

## What M0 contains

One package, `@harness/contracts`: schemas, canonical form, money, schema versions, the state machine and its replay, decision and chain rules, provisional engine interfaces, the assurance calculation, and six ports. The entry point `./testing` contains the suites and the fakes. The decisions are in [docs/adr](adr/).

M0 does not contain an engine, an adapter, a policy evaluator, a repo command, a sandbox, a database, or a call to a model.

**The meaning of "implemented".** An ID in the trace has a type, a rule, or a contract case, and a test. For many IDs (for example SBX, GW, GIT, IDN) this is the contract only. A fake shows no isolation and no durability. The milestone of the real implementation must run the same suite.

## Specification

[m0-spec.diff](m0-spec.diff) is the difference between the version that was approved before M0 and the final version. The corrections of the last approval are in it: section 7.1, ASR-2, ASR-5, ASR-7, ASR-9, ASR-10, POL-22, and DAT-1 to DAT-8. The copy in the Documents folder does not contain this difference.

## Deviations

1. The first event of a run also has the field `repository`. RUN-35 does not list it, but the mandatory exclusions and the chain rules need it.
2. The canonical form refuses integers outside the safe range. RFC 8785 accepts them. This is DAT-1.
3. The reader has only version 1 of each real schema. The test for an earlier version uses a sample schema with two versions.
4. `org.yaml` has no schema. SPEC.md does not define its fields.
5. One lint-configuration test exceeded its time limit of 5 seconds while the computer had a high load. The limit is now 30 seconds.
6. `main` started with the specification commit `bcb4893` only, after the work of M0 was complete. The pull request contains all other work.

## Risks that are not resolved

R1 to R6 in the [threat model](threat-model.md). Two need a decision early:

- **R5, before `harness repo verify` operates in M1:** it executes candidate code on the host, because the container comes in M2.
- **R2, design in M1:** code that executes in the verification environment can write its own evidence. The result must come from outside that environment.

R1 (git on the host executes data that an agent can write) needs a requirement before M2.
The engine interfaces are provisional. No statement about the capabilities of Claude Code or Codex was tested.

## Recommended next steps

1. Examine and merge the pull request. Then make the jobs `verify` and `supply-chain` necessary for a merge into `main`. No branch protection exists now.
2. Approve three small changes to SPEC.md: requirements for R1 and R2, and the rule for R5. Recommended for R5: `harness repo verify` operates only on commits that a person trusts, or in CI, until M2.
3. Do M1 in this order: evidence store on the file system (with the M0 suite), check runner, diff guard, `repo verify`, then `repo init` and `repo audit`.
4. Do the engine experiment after M1 and before M2.
