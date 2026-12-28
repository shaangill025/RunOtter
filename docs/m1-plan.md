# M1 plan: repo harness

**Status: approved, with the clarifications of the review.** The work starts on a new branch from `main` after a person merged the PRs 1, 2, and 3. The engine experiment and M2 need a separate approval.

## Goal

A team can use three commands in a repository, with no control plane, no runtime, and no engine:

- `harness repo init` makes the repo harness.
- `harness repo verify <commit>` examines a commit and writes evidence.
- `harness repo audit` gives four scores.

**Not in M1:** containers, policy evaluation, event log, engines, model calls, red-green proofs (RUN-14, M2), Git host settings (VER-9, M3), repo map (M4), evaluations (M4).

## Decisions

SPEC.md did not answer these. The person approved each recommendation. The requirements are VER-15 (D1), REPO-12 and VER-3 (D2), REPO-1 (D3), VER-16 (D4), REPO-6 and REPO-13 (D5), REPO-7 (D6), and VER-11 and REPO-12 (D7).

| ID | Question | Decision | Alternative, not selected |
| --- | --- | --- | --- |
| D1 | A person changes `.harness/` in a PR (EVAL-11). The diff guard must fail this commit (RUN-8), so the CI check can never pass | Exit code 2, "a person must decide". A person starts the command again with `--accept=<full SHA>` and `--decision-ref`, and the report records both. The same argument applies to VER-6 and to deleted tests. **Changed after the cross-model review:** in CI, the check of the PR stays failed, and the accepted result is a separate status. A person merges in spite of the failed check (VER-21) | Always fail, with no accepted result to examine |
| D2 | A clean checkout has no dependencies. `checks.yaml` has no place for an installation | Add `setup` commands to `checks.yaml`. In M1 the network stays on, because only a container can stop it. The report states this | Each check installs what it needs |
| D3 | REPO-1 says that init makes all files. `eval.yaml` (M4), `context.yaml` (M6), and `map/` (M4) have no format | M1 makes `policy.yaml`, `checks.yaml`, `AGENTS.md`, the pointer files, and the folders `verify/`, `skills/`, and `tasks/`. Each other file comes with its milestone | Make files with no defined contents now |
| D4 | An evidence item needs an organization, a team, and a run. `repo verify` has none | Organization and team `local`, and run `verify-<12 digits of the SHA>-<time>`. The store is outside the repository, in the state folder of the user. `--evidence <folder>` changes it, for example for CI | A new evidence schema with no run |
| D5 | REPO-6 does not define a score | Each item gets 0 to 3 from fixed rules. The report names each rule and what is missing. There is no total and no model call | A percentage |
| D6 | REPO-7: where are the checks of a module? | In the root `checks.yaml`, below `modules`, with paths. `.harness/**` protects this file already | A `.harness/` folder in each module |
| D7 | VER-11 needs secrets hidden before storage, but the log redaction comes in M2 | Commands get a small environment: only the variables that `checks.yaml` names. A list of known secret patterns hides values in the output. The report states that this list is not complete | Store no output until M2 |

## Clarifications of the review

| Subject | Rule | Requirement |
| --- | --- | --- |
| Default | Static inspection for each repository | VER-14 |
| Execution on the host | Only with an explicit argument and a basis: trusted commit, fixture, or isolated CI | VER-14 |
| Claims | A full SHA does not show that a person gave a permission. M1 gives no isolation | VER-14, VER-15 |
| Environment | Temporary `HOME` and `TMPDIR`, and a `PATH` that the harness makes | REPO-12 |
| Protected files in CI | The PR workflow stays failed. A person starts a separate workflow by hand | VER-21 |
| First repo harness | The commit's own checks give code 4 and the source `candidate`, never a success | VER-19 |
| Base | `--base`, `--target`, local configuration, or the default branch of the remote. The checks come from the newest commit of the target branch, so an old start commit cannot give old checks | VER-20 |
| Reading | Only through a private git folder. No git operation examines the working files | VER-22 |
| Arguments | Incomplete or different arguments give code 64 | VER-23 |
| Failed checks | Each one blocks, with each origin | VER-18 |
| Boundary | Container isolation, runtime policy, and independent verification stay in M2 | VER-14 |

[ADR 0014](adr/0014-verify-claims-before-m2.md) gives the reasons.

## Packages

| Package | Contents | New production dependency |
| --- | --- | --- |
| `contracts` (extended) | Schema of `checks.yaml`, verify report, path matcher, list of files for VER-6 | None |
| `verification` | Git reader, checkout, diff guard, check runner, evidence store | None |
| `repo-harness` | init, audit, and verify as functions; reads the YAML files | `yaml`: the configuration files are YAML. It is a test tool in the boundary check now, so that list changes |
| `cli` | The command `harness`: arguments, output, exit codes | None (`node:util`) |

## How `repo verify` operates

1. It examines the arguments (VER-23). It finds the diff base and the rules commit by the order of VER-20 and shows both.
2. It reads the commit through a private, temporary git folder that uses only the objects of the repository.
3. It reads `checks.yaml` and `verify/` **from the rules commit**. If the rules commit has no `checks.yaml` and the commit was accepted, it uses the file of the commit and reports the source `candidate` (VER-19).
4. It does the controls that execute no code of the commit: protected paths, the VER-6 list, deleted and empty tests. Origin: `harness`, environment: `none`.
5. If a person must decide, it stops with code 2, unless `--accept=<full SHA>` names this commit (VER-15). It also stops here, with code 3, unless `--execute-on-host=<full SHA>` names this commit and `--basis` is given (VER-14).
6. It makes a clean checkout, a temporary `HOME`, and a controlled `PATH`. It does `setup`, then the checks, then the verify scripts. Origin: `candidate`, environment: `host`.
7. It writes evidence and a report.

| Exit code | Meaning |
| --- | --- |
| 0 | All checks of the rules commit passed. Only this is a success. With an execution on the host, it is not an independent verification |
| 1 | A check failed |
| 2 | A person must decide (D1) |
| 3 | The static inspection passed. The code was not executed |
| 4 | Only checks that the commit defined for itself passed |
| 64 | Incorrect arguments or configuration |

```yaml
# .harness/checks.yaml
schema_version: 1
env: [CI]                      # variables that the commands get, with PATH, HOME, and TMPDIR
test_files: ["**/*.test.ts"]   # for RUN-8
setup:
  - { id: install, run: [pnpm, install, --frozen-lockfile], seconds: 300 }
checks:                        # one or more
  - { id: types, run: [pnpm, typecheck], exit: 0, seconds: 300 }
verify:                        # scripts of .harness/verify/ (REPO-3)
  - { id: invoice-view, run: [node], script: invoice-view.mjs, seconds: 120 }
modules:
  - { name: billing, paths: ["src/billing/**"], checks: [{ id: billing-tests, run: [pnpm, test, billing], exit: 0, seconds: 120 }] }
```

A command is a list of words, with no shell.

## Test results that changed this plan

| Test | Result | Effect |
| --- | --- | --- |
| A private git folder that uses only the objects of a repository with a harmful configuration | No harmful command operated. With normal git in the same repository, it operated | Step 2 |
| `path.matchesGlob` of Node with `.harness/**` | It does not match `.harness` replaced by a link, hidden files in a subfolder, or `.Harness/policy.yaml`. The last is the same file on this computer | An own matcher in `contracts`: hidden files, the folder itself, and no difference between capital and small letters for protected paths |
| Rename detection of git | Off by default in `diff-tree`, but a user setting can change other commands | Renames are always a deletion and an addition |
| Stop of a process group at the time limit | No process stayed | The check runner uses it on macOS and Linux |

## Commits

| # | Contents | Main requirement IDs |
| --- | --- | --- |
| 1 | SPEC.md changes for D1 to D7, and this plan | – |
| 2 | Contracts: checks schema, report, path matcher | REPO-2, REPO-7, POL-5 |
| 3 | `verification`: evidence store on the file system, with the M0 suite and cases for a crash during a write | VER-4, VER-7, VER-11 |
| 4 | `verification`: git reader and diff guard | VER-5, VER-6, VER-20, VER-22, RUN-8 |
| 5 | `verification`: checkout and check runner | VER-2, VER-3, VER-13, REPO-3, REPO-12 |
| 6 | `repo-harness` and `cli`: verify | VER-8, VER-14 to VER-19, VER-23, REPO-10 |
| 7 | init | REPO-1, REPO-11 |
| 8 | audit | REPO-6, REPO-11, REPO-13 |
| 9 | A repo harness for RunOtter itself, a CI job that uses it, sample repository, the two CI workflows, threat model, and M1 report | QLT-4, VER-21 |

M1 has three PRs: commits 2 to 6, commits 7 and 8, and commit 9. Commit 9 changes only protected files and their documents, so a person decides about it (VER-19, VER-21). **State:** all commits exist. [The report](m1-report.md) shows the result and what needs a person.

## Tests

- **Diff guard:** each protected path with a change, deletion, rename, link, submodule, hidden file, and different letters. Generated paths compare the matcher with a second, simple implementation.
- **No execution without permission:** a sample commit whose setup, checks, scripts, git hooks, and filters each write a marker file. Without the argument, or with a different SHA, no marker exists.
- **Base commit:** a commit that changes `checks.yaml` to make itself pass is examined with the old file, and gets code 2. After `--accept`, the old file still applies.
- **Old start commit:** the target branch gets a stricter check, and a commit that starts before it is examined with the stricter check.
- **Safe reading:** a repository with a harmful configuration, attributes, file monitor, and nested repositories starts no command in the static inspection.
- **Arguments:** each incomplete or different combination of VER-23 gives code 64 and executes nothing.
- **First repo harness:** a rules commit with no `checks.yaml` gives code 2, then code 4 after `--accept`. No sequence of arguments gives code 0. An invalid or absent file, or a file with no root check, gives code 64.
- **Base:** repositories with the target branches `main`, `develop`, and `trunk`. A target branch in the files of the commit has no effect.
- **Mandatory checks:** each kind of failure, for each origin, gives code 1.
- **Environment:** a command that writes to `HOME` changes no file of the user, and `PATH` contains no inherited folder.
- **CI workflows:** a test reads the PR workflow and fails if it contains `--accept`. actionlint examines both workflows.
- **Check runner:** exit code, time limit with child processes, very large output, a command that does not exist, and environment variables.
- **Evidence store:** the same suite as the fake, a stop during a write, and two writers at the same time.
- **init:** does not change a file that exists. A second start changes nothing. The files pass their own schemas.
- **Acceptance:** one command makes a sample repository and shows the three acceptance conditions of SPEC.md section 11.

## Limits that stay after M1

1. `--execute-on-host` gives the code all permissions of the user. The code can then change the evidence store too. VER-12 is possible only with the container of M2.
2. A package manifest script can change what `pnpm test` does. VER-6 finds this and asks a person. It does not prevent it.
3. The harness counts the test calls in a test file, with no comments, texts, and skipped tests. Fewer tests need a decision. This is an estimate: a weaker assertion, a test that other code removes, or an unusual form is not found.
4. The checkout contains no git data, so a check that uses `git` does not operate. Files in Git LFS are pointers in the checkout, because no filter of the user operates.
5. **Windows is not verified.** M1 is for macOS and Linux. This does not delay M1.
6. `--accept` and `--execute-on-host` record a decision. They do not show that a person made it: an agent with a shell on the host can give them. In M2, an agent operates in the container and a run has no such argument.
7. A change to `checks.yaml` is examined with the old file. The new checks apply after the merge.
8. On a Git host that uses the workflow file of the commit for a PR, such as GitHub for `pull_request`, a PR can change its own check. The result is information for the reviewer (VER-21). The settings of VER-9 come in M3.
9. A process that leaves its process group continues after the time limit. Only a container can stop it.
10. An agent that can write to `.git` can move the local copy of the target branch, for example to a commit with weaker checks. The report shows the SHA. In CI, a new clone prevents this.
11. The reftable format of git is not supported. The command stops with code 64.
12. In CI, the code of the commit operates on the same computer as the harness. It can change the harness, the report, or the result of the job, so also `harness-accepted` can be false. The person must read the commit first. Only the container of M2 separates them.
13. A pull request from a branch of the same repository can add a workflow that writes the status `harness-accepted`. The person must open the run that the status names.
14. A check uses the files of the commit. A commit can thus make a check weaker with a file that is not in the list of VER-6, for example `eslint.config.js`, `tsconfig.json`, or a script in `scripts/`. The reviewer must examine such a change.
15. `harness-accept.yml` accepts only pull requests for the default branch.

## Definition of done

- The acceptance test of M1 in SPEC.md passes with one command, locally and in CI.
- RunOtter examines its own PRs with `harness repo verify`, with the build of the target branch.
- Each ID in the table above has a test in the trace.
- The M0 evidence suite passes for the file system store.
- The report states what M1 does not protect.
