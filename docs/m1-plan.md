# M1 plan: repo harness

**Status: the decisions D1 to D7 are approved and are in SPEC.md. The start of the code is not approved yet.** Basis: PR 1 (M0) and PR 2 (R1, R2, R5). Merge both, and the PR of this plan, before the work starts.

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
| D1 | A person changes `.harness/` in a PR (EVAL-11). The diff guard must fail this commit (RUN-8), so the CI check can never pass | Exit code 2, "a person must decide". A person starts the command again with `--accept=<full SHA>`, and the report records it. The same argument applies to VER-6 and to deleted tests | Always fail, and a repository administrator merges in spite of the check |
| D2 | A clean checkout has no dependencies. `checks.yaml` has no place for an installation | Add `setup` commands to `checks.yaml`. In M1 the network stays on, because only a container can stop it. The report states this | Each check installs what it needs |
| D3 | REPO-1 says that init makes all files. `eval.yaml` (M4), `context.yaml` (M6), and `map/` (M4) have no format | M1 makes `policy.yaml`, `checks.yaml`, `AGENTS.md`, the pointer files, and the folders `verify/`, `skills/`, and `tasks/`. Each other file comes with its milestone | Make files with no defined contents now |
| D4 | An evidence item needs an organization, a team, and a run. `repo verify` has none | Organization and team `local`, and run `verify-<12 digits of the SHA>-<time>`. The store is outside the repository, in the state folder of the user. `--evidence <folder>` changes it, for example for CI | A new evidence schema with no run |
| D5 | REPO-6 does not define a score | Each item gets 0 to 3 from fixed rules. The report names each rule and what is missing. There is no total and no model call | A percentage |
| D6 | REPO-7: where are the checks of a module? | In the root `checks.yaml`, below `modules`, with paths. `.harness/**` protects this file already | A `.harness/` folder in each module |
| D7 | VER-11 needs secrets hidden before storage, but the log redaction comes in M2 | Commands get a small environment: only the variables that `checks.yaml` names. A list of known secret patterns hides values in the output. The report states that this list is not complete | Store no output until M2 |

## Packages

| Package | Contents | New production dependency |
| --- | --- | --- |
| `contracts` (extended) | Schema of `checks.yaml`, verify report, path matcher, list of files for VER-6 | None |
| `verification` | Git reader, checkout, diff guard, check runner, evidence store | None |
| `repo-harness` | init, audit, and verify as functions; reads the YAML files | `yaml`: the configuration files are YAML. It is a test tool in the boundary check now, so that list changes |
| `cli` | The command `harness`: arguments, output, exit codes | None (`node:util`) |

## How `repo verify` operates

1. It gets the full SHA of the commit and of the base. With no `--base`, it uses the merge base with `main` and shows it (VER-16).
2. It reads the commit through a private, temporary git folder that uses only the objects of the repository.
3. It reads `checks.yaml` and `verify/` **from the base commit**. If the base has no `checks.yaml` and a person accepted the commit, it uses the file of the commit (VER-15).
4. It does the controls that execute no code of the commit: protected paths, the VER-6 list, deleted and empty tests. Origin: `harness`.
5. If a person must decide, it stops with code 2, unless `--accept=<full SHA>` names this commit (VER-15). It also stops here, with code 3, unless `--execute-on-host=<full SHA>` names this commit (VER-14).
6. It makes a clean checkout, does `setup`, then the checks, then the verify scripts. Origin: `candidate`, environment: `host`.
7. It writes evidence and a report.

| Exit code | Meaning |
| --- | --- |
| 0 | All checks passed |
| 1 | A check failed |
| 2 | A person must decide (D1) |
| 3 | The code was not executed. The controls of step 4 passed |
| 64 | Incorrect arguments or configuration |

```yaml
# .harness/checks.yaml
schema_version: 1
env: [CI]                      # variables that the commands get, with PATH and HOME
test_files: ["**/*.test.ts"]   # for RUN-8
setup:
  - { id: install, run: [pnpm, install, --frozen-lockfile], seconds: 300 }
checks:
  - { id: types, run: [pnpm, typecheck], exit: 0, seconds: 300 }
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
| 4 | `verification`: git reader and diff guard | VER-5, VER-6, RUN-8 |
| 5 | `verification`: checkout and check runner | VER-2, VER-3, VER-13, REPO-3, REPO-12 |
| 6 | `repo-harness` and `cli`: verify | VER-8, VER-14 to VER-17, REPO-10 |
| 7 | init | REPO-1, REPO-11 |
| 8 | audit | REPO-6, REPO-11, REPO-13 |
| 9 | A repo harness for RunOtter itself, a CI job that uses it, sample repository, threat model, and M1 report | QLT-4 |

If M1 is too large for one review, commits 1 to 6 are one PR, and 7 to 9 are a second PR.

## Tests

- **Diff guard:** each protected path with a change, deletion, rename, link, submodule, hidden file, and different letters. Generated paths compare the matcher with a second, simple implementation.
- **No execution without permission:** a sample commit whose setup, checks, scripts, git hooks, and filters each write a marker file. Without the argument, or with a different SHA, no marker exists.
- **Base commit:** a commit that changes `checks.yaml` to make itself pass is examined with the old file, and gets code 2. After `--accept`, the old file still applies.
- **Check runner:** exit code, time limit with child processes, very large output, a command that does not exist, and environment variables.
- **Evidence store:** the same suite as the fake, a stop during a write, and two writers at the same time.
- **init:** does not change a file that exists. A second start changes nothing. The files pass their own schemas.
- **Acceptance:** one command makes a sample repository and shows the three acceptance conditions of SPEC.md section 11.

## Limits that stay after M1

1. `--execute-on-host` gives the code all permissions of the user. The code can then change the evidence store too. VER-12 is possible only with the container of M2.
2. A package manifest script can change what `pnpm test` does. VER-6 finds this and asks a person. It does not prevent it.
3. "Makes a test empty" is found only for simple conditions: an empty file, or a file with no test call. A weaker assertion is not found.
4. Files in Git LFS are pointers in the checkout, because no filter of the user operates.
5. Windows is not tested.
6. `--accept` and `--execute-on-host` record a decision. They do not show that a person made it: an agent with a shell on the host can give them. In M2, an agent operates in the container and a run has no such argument.
7. A change to `checks.yaml` is examined with the old file. The new checks apply from the next commit.

## Definition of done

- The acceptance test of M1 in SPEC.md passes with one command, locally and in CI.
- RunOtter examines its own PRs with `harness repo verify`.
- Each ID in the table above has a test in the trace.
- The M0 evidence suite passes for the file system store.
- The report states what M1 does not protect.
