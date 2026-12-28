# Threat model

Status: M0, with the requirements for R1, R2, and R5. Examine it again before M1 and M2. Each control names its requirement (QLT-6).
The column "From" gives the milestone where the control starts to operate. A contract in M0 makes a control possible. It does not apply the control.

## Assets

| ID | Asset |
| --- | --- |
| A1 | Source code and the main branch |
| A2 | Credentials: git token, provider keys, run keys, signing key, developer credentials |
| A3 | The policy, the checks, and the rules of the organization |
| A4 | The event log and the evidence |
| A5 | Money: model budgets |
| A6 | The host computer of the developer |
| A7 | Restricted evaluation material: verifiers, reference solutions, holdout tasks |
| A8 | Records of other runs, teams, and organizations |

## Trust boundaries

| ID | Boundary | Trusted side | Side that is not trusted |
| --- | --- | --- | --- |
| B1 | Sandbox | Runtime | Agent, engine, and all code that the agent starts |
| B2 | Verification environment | Runtime, base-commit checks | Candidate code that the checks execute |
| B3 | Worktree and git data on the host | Orchestrator | All files that an agent can write, also `.git` |
| B4 | Tool results, web pages, repository text, review comments | Harness instructions | The text |
| B5 | Model gateway | Gateway | Engine and provider responses |
| B6 | Control plane API | Policy gate, identity | Each caller without a valid token |
| B7 | Organization | Records of one organization | Each other organization |

## Threats and controls

| ID | Threat | Asset, boundary | Control | Requirement | From |
| --- | --- | --- | --- | --- | --- |
| T1 | A prompt injection makes the agent request a harmful action | A1, B4 | Each action gets a decision in code. Text is data and cannot change rules | POL-1, POL-6, SEC-3 | M2 |
| T2 | The gate does not answer, or its answer is lost | A1, B6 | Deny by default | POL-10, POL-19 | M2 |
| T3 | The action control of an engine (a hook or a request) fails and the tool call continues | A1, B1 | An action control counts only if a test shows that it blocks on each failure. In M2, no level is calculated (ASR-2). An unverified capability gives no assurance | ENG-4, ASR-5, ASR-8, ASR-9 | M2, M3 |
| T4 | An engine that was not tested is used for protected work | A1 | In M2, only the permitted engines of the policy limit this. From M3, such an engine has no confirmed level, and the run is rejected | POL-8, ASR-2, ASR-10 | M2, M3 |
| T5 | The agent reads a credential or secret in the worktree | A2, B1 | Mandatory exclusions that no layer can change; scan before the run; redaction before storage | POL-22, SEC-6, EVT-4 | M2 |
| T6 | The agent reads restricted evaluation material | A7, B1 | Mandatory exclusion; the sandbox does not mount it; it does not go into repair output | POL-22, REPO-5, EVAL-3, VER-10 | M2, M4 |
| T7 | The agent reads harness-private data, git data, or data of a different run | A2, A8, B1 | Mandatory exclusion; the container mounts only a volume with a copy of the worktree, and the copy has no excluded content | POL-22, SBX-2 | M2 |
| T8 | A symbolic link or `..` makes a path point outside the worktree | A2, A6, B1 | Resolve the path before the decision. A path that is not resolved is excluded | POL-22, SBX-6 | M2 |
| T9 | A path changes between the decision and the operation | A2, B1 | The sandbox applies the limits itself | POL-16, SBX-6 | M2 |
| T10 | The agent changes the policy, the checks, or CI | A3, B1 | Protected paths, read-only mount, diff guard, policy from the base commit | POL-4, POL-5, RUN-8, SBX-2 | M1, M2 |
| T11 | A shell command has effects that the gate does not see | A1, A6, B1 | The sandbox limits files, network, and processes | POL-16, ASR-6, SBX-6 | M2 |
| T12 | The agent changes git data in its worktree, and git on the host executes a command | A6, B3 | Git data in a private folder that the container does not mount. Git never searches the worktree: it gets only contents and a list. In M1, `repo verify` reads only objects | SBX-9, SBX-10, VER-22, POL-22 | M1, M2 |
| T13 | Candidate code changes the result or the evidence during verification | A4, B2 | Separate container, checks from the base commit or the rules commit, results recorded from outside, and an origin for each evidence item. **Partial**: see R2 | VER-1, VER-2, VER-4, VER-12, VER-13, VER-14 | M1, M2 |
| T14 | The approved plan is not the plan that the person read | A1 | The approval names the plan ID and the event records its hash | RUN-31, RUN-32 | M2 |
| T15 | An old decision is used for a different or later action | A1 | A decision applies to one digest, one actor, one run, and it expires | RUN-6, RUN-29, RUN-30 | M2 |
| T16 | An agent approves work or starts runs in a loop | A1, A5 | An agent has no approver role; agent events start no run; depth limit | IDN-2, RUN-26, RUN-27, ORG-10 | M2, M3 |
| T17 | Events are lost, repeated, or put in a different order | A4 | Sequence with no gaps, refusal of duplicates, digest at the end | EVT-1, EVT-8, EVT-10 | M2 |
| T18 | An event with an unknown version is ignored, and the state is wrong | A4 | Refuse the full run | DAT-4, DAT-5 | M0 |
| T19 | Two different data values get the same hash, or one value gets two hashes | A4 | One canonical form; refusal of values that it cannot represent | DAT-1 | M0 |
| T20 | Parallel calls spend more than the budget | A5, B5 | Atomic reservation of the maximum cost | GW-3, GW-9, GW-10 | M2 |
| T21 | Rounding, overflow, or lost digits hide a cost | A5 | Integers, one round up, refusal out of range, decimal strings | DAT-6, DAT-7, DAT-8 | M0 |
| T22 | A run key or git token leaves the sandbox | A2, B1 | Short life, smallest scope, no git token in the container | SEC-2, SBX-5, GW-2 | M2 |
| T23 | Code leaves through a permitted host | A1, B1 | Proxy with an allowlist. **Partial**: see R3 | SBX-3 | M2 |
| T24 | One organization reads the records of a different one | A8, B7 | Each record has an organization, and each read names it | ORG-1, SEC-5 | M0, M5 |
| T25 | A caller without a token uses the control plane | A3, B6 | Token on each call, also on localhost | SEC-1, IDN-3 | M2 |
| T26 | A dependency or a CI action contains harmful code | A1, A2 | Locked versions, audit, and secret scan | SEC-4 | M0 |
| T27 | The harness merges without a person | A1 | No port has a merge operation | RUN-11, GIT-2 | M0 |

| T28 | A push removes a commit that a person added to the branch | A1 | The push names the commit that the caller read. A different commit stops the push | GIT-2 | M0, M1 |
| T29 | A changed, expired, or incomplete token gets permissions | A3, B6 | Signature first, then each claim, then the expiry time. An agent token has no more permissions than its person | IDN-1, IDN-3, ORG-4 | M0, M2 |
| T30 | A workflow or an agent accepts a protected change with no decision of a person | A3 | The PR workflow never contains `--accept`. A person starts a separate workflow from the target branch, and the report names the record. **Partial**: the harness cannot examine who gave an argument, and on GitHub a PR can change its own workflow until VER-9 | VER-15, VER-21 | M1 |
| T31 | A commit defines its own checks, selects its own base, or starts from an old commit with weaker checks, and the result looks independent | A3, A4 | The checks come from the newest commit of the target branch. Its own checks give code 4, not a success. The commit cannot select the base. The name of each object is calculated again. **Partial**: an agent that can write to `.git` can move the local target branch | VER-2, VER-19, VER-20 | M1 |
| T32 | A link in the place of a folder, or a changed `.git`, makes `harness repo init` write outside the repository | A1 | Each folder must be a real folder before the first file is written, and no file that exists is opened for writing. The configuration file must belong to this repository. **Partial**: a program that changes the folder during the command is not stopped | REPO-1 | M1 |

## What M0 contains

M0 has contracts and fakes only. Nothing in M0 stops a real agent. The table shows which threats already have a type, a rule, or a contract case that a later implementation must obey.

| In the contracts | Not in M0 | Threat |
| --- | --- | --- |
| Calculation of the level from verified facts, for the tested versions only | The tests of real engines | T3, T4 |
| The mandatory exclusions as data, with examples of paths | The evaluator, the mounts, the resolution of real paths | T5, T6, T7, T8 |
| Protected paths, which a sandbox specification must contain | The mount and the diff guard | T10 |
| Rules for plan commands, decisions, and child runs | The policy gate and the API | T14, T15, T16 |
| Storage suite and replay | Durable storage | T17, T18, T24 |
| Implemented fully | None | T19, T21 |
| Gateway suite, with parallel calls and recovery | A gateway that calls a provider | T20 |
| Locked versions, audit, and secret scan in CI | Branch protection on `main` that makes the CI jobs necessary | T26 |
| Git host suite | The connection to a real host | T27, T28 |
| Identity suite | The token issuer and its key storage | T29 |

## Residual risks

| ID | Risk | Necessary before |
| --- | --- | --- |
| R1 | **Git on the host.** Tests showed that a replaced `.git` or a nested repository can make git on the host execute a command. Safer git options do not prevent this, and a search for the name `.git` does not find `.GIT` on macOS. SBX-9, SBX-10, and VER-22 are the control. VER-22 is implemented and has a test with a harmful configuration. SBX-9 and SBX-10 are not implemented. The risk that remains: a person or a different tool, or `repo init` and `repo audit` in M1, uses git in a folder that an agent changed. These two commands must read files directly and use git only as VER-22 permits | M1 for `repo verify`, M2 for runs |
| R2 | **Candidate code in the verification container.** A test showed that the code can write a proof and end with code 0, and that `node --test` then reports success. VER-12 and VER-13 make this visible, but do not prevent it: a unit test imports the changed code, so its result always has the origin `candidate`. A person must examine it | M2 |
| R3 | **Permitted hosts.** An allowlist by host name does not stop a push to a different account on `github.com` | M2 |
| R4 | **Local owner.** On one computer, the owner of the files can change the log. The digest shows a change only if a copy of it is somewhere else | M5 |
| R5 | **M1 has no sandbox.** `harness repo verify` executes candidate code before the container of M2 exists. VER-14 makes the static inspection the default and needs an argument with the full SHA and a basis, so this does not occur by accident. A temporary `HOME` is not an isolation: a test showed that a command can still read `~/.ssh`. It does not stop an agent that has a shell on the host: the agent can give the argument | M2 |
| R6 | **Pattern exclusions.** A list of names does not find each credential. The secret scan (SEC-6) is necessary too | M2 |
| R7 | **No minimum level in M2.** The minimum assurance level of a repository has no effect (ASR-2). The runtime says this at each start of a run | M3 |
| R8 | **Keys in files.** The provider keys, the git token, and the signing key of the local issuer are files with the mode 0600 and no encryption. Each program of the same user can read them, and can then make a token. The agent has no access: the container never mounts `~/.harness` (SBX-2) | M5 |
| R9 | **Incomplete list of Git services.** The proxy refuses the known services for each container. A Git service with a different name is refused only if no policy names it (SBX-3) | M2 |
