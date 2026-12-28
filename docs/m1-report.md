# M1 acceptance report

Date: 2026-12-27. **Result: the code is complete. Two items need a person, see below.** Pull requests: [4](https://github.com/shaangill025/RunOtter/pull/4), [5](https://github.com/shaangill025/RunOtter/pull/5), and the pull request that adds this file.

## Acceptance conditions (SPEC.md, section 11)

`pnpm typecheck && pnpm acceptance` makes a sample repository and shows each condition. CI does the same.

| Condition | Result |
| --- | --- |
| `repo verify` writes evidence with no control plane | Satisfactory |
| Without `--execute-on-host`, no code of the commit operates (VER-14) | Satisfactory: code 3, and the marker file does not exist |
| A change to a protected path gets code 2, and passes only with `--accept` (VER-15) | Satisfactory |
| A failed check gives code 1, also with `--accept` (VER-18) | Satisfactory |
| A first repo harness gets code 4, never code 0 (VER-19) | Satisfactory |
| A target branch that is not `main`, and an old start commit (VER-20) | Satisfactory |
| The audit gives the four scores | Satisfactory |

## Definition of done (docs/m1-plan.md)

| Item | Result |
| --- | --- |
| The acceptance test passes with one command, locally and in CI | Satisfactory |
| RunOtter examines its own pull requests with the build of the target branch | **Not fully shown.** The workflow operates, but this pull request can only get code 2. The checks of `.harness/checks.yaml` passed with `repo verify` on a computer, for a small change in a copy. The first pull request after the merge is the test in CI |
| Each ID of the plan has a test in the trace | Satisfactory. The trace has 119 IDs in total, with the IDs of M0 |
| The M0 evidence suite passes for the file system store | Satisfactory |
| The report states what M1 does not protect | See below |

## What needs a person

| Item | Reason |
| --- | --- |
| The merge of the pull request that adds `.harness/` and the workflows | It is the first repo harness, and it changes protected files (VER-19, VER-21). Its check `harness-verify` fails with code 2. This is correct |
| One use of `harness-accept.yml` | GitHub starts a manual workflow only if the default branch contains it. Thus it was examined with actionlint and tests, but it did not operate before the merge |

## Cross-model review

A different Claude model examined each pull request, with one security review and one conformance review. The reviews found defects that the tests did not find, for example a changed object of git that hid a change, and a changed `.git` that made `init` write to a different repository. The corrections of the blocking findings have regression tests. Some small corrections do not, and the acceptance script was examined with deliberate faults by hand.

## What M1 does not protect

[The plan](m1-plan.md#limits-that-stay-after-m1) gives the full list. The most important limits:

1. There is no isolation. With `--execute-on-host`, the code of a commit gets all permissions of the user. The container comes in M2.
2. `--accept` records a decision. It does not show that a person made it. The settings of GitHub must control who can start the workflow and who can merge. **Branch protection is not on** (VER-9, M3).
3. A pull request can change its own check on GitHub. The result is information for the reviewer.
4. In CI, the code of the commit and the harness use the same computer. The code can change the result, also `harness-accepted`. Read the commit first.
5. A commit can make a check weaker with a file that is not protected, for example `eslint.config.js` or a script in `scripts/`.
6. The test count is an estimate.
7. An agent that can write to `.git` can move the local target branch. In CI, a new clone prevents this.
8. **Windows is not verified.**

## Not done

No engine was installed, no model was called by the harness, and no part of M2 was started. The engine experiment and M2 need a separate approval.
