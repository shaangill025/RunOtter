# M2 plan, shared part: contracts, root files, and owners

**Status: proposal. No implementation is approved.** This file is the only place for each subject that both halves of M2 use. [plan-foundation.md](plan-foundation.md) and `plan-isolation.md` point to it and do not repeat it. If they disagree with this file, this file applies. SPEC.md is authoritative, and this file does not change it.

IDs: F and G are decisions and gaps of the foundation plan. I and X are those of the isolation plan. S1 to S4 are the shared commits.

## Order

| Step | Contents | Owner |
| --- | --- | --- |
| 0 | The end of the engine experiment, and the approval of M2 by the person | Person |
| 1 | The Docker test (last section). Its result can change I3 and I4 and the port of the sandbox | Session SB |
| S1 | The approved changes of SPEC.md, `docs/architecture.md`, the ADRs, and the threat model | Shared session |
| S2 | Root files, empty packages, and the move of the reader of `checks.yaml` | Shared session |
| S3 | Schemas: events, policy, organization, models, checks, and the replay rules | Shared session |
| S4 | Ports, contract suites, fakes, and the scripted provider | Shared session |
| Then | The parallel streams of both plans | One session for each stream |
| Last | `harness run`, then the acceptance test | Stream D, then the acceptance session |

One session makes S1 to S4 in one pull request. **No stream starts before the merge.** After it, a change to `packages/contracts` or to a root file is its own small pull request, and each stream then takes it from `main`.

S2 changes `.github/workflows/`, `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, and `vitest.config.ts`. `harness repo verify` stops at these with code 2 (VER-6, VER-15). A person must decide about this pull request with `harness-accept.yml` (VER-21).

## Versions

- **Events: version 1 stays open until the end of M2, and then it is released.** No event is in permanent storage before. During M2, a log is test data: a change of version 1 also changes a number in the database file, and the harness refuses an older test log with a clear message. It does not convert it. The last commit of M2 fixes version 1, stores one sample of each event type as a file, and adds a test that reads these samples. From then on, DAT-4 applies.
- **`policy.yaml` and `checks.yaml`: version 1 was released with M1.** `harness repo init` writes it, and this repository uses it. New fields need version 2 with a function from version 1 (DAT-2, DAT-4). A file with version 1 stays valid.
- `org.yaml`, `models.yaml`, `policy-tests.yaml`, and `secret-exceptions.yaml` are new and start with version 1. They are released at the end of M2 too.

## Events (S3)

| Event | Change | Replay rule | Source |
| --- | --- | --- | --- |
| `policy.recorded` (new) | The policy snapshot and its hash | One time, in `preparing`, before `config.recorded`. The hash in `config.recorded` and in each `action.decision` must be the same | G1, POL-15 |
| `secret.scan` (new) | `phase`: `start` or `publication`. `commit_sha`. Name, version, and hash of the scanner. `result`: `clean`, `found`, or `error`. `findings`: rule, path, line, fingerprint, and `permitted`. Never the value. `clean` means that each finding is permitted, or that there is none | The cause `prepared` needs the result `clean` for the start commit. If the person approves X9, `publication.completed` needs `clean` for the candidate commit | SEC-6 |
| `plan.approved` | Optional `waiver`: rule name, owner, expiry date | – | G3, ORG-6 |
| `check.result`, source `check` | `end` (`exited`, `timed-out`, `memory-limit`, `container-lost`, `not-started`), `duration_ms`, `output_hash`, and `exit_code` only if `end` is `exited` | `passed` needs `exited` | X4, VER-12, VER-18 |
| `check.result`, source `proof` (new) | The ID is `proof-<n>`. `criterion` is `n`, the same number as in the evidence item. `proof_type`: `red-green` or `test`. `candidate_end`, and `target_end` only for `red-green`, are values of `TestEnd`. `output_hash`. A failed proof is a failed check, so the run can repair it | `passed` agrees with `redGreenProves`, or for `test` with the end `passed`. The publication needs a satisfactory result for each criterion of the task: `proof-<n>` for these two types, and `verify-<script>` for the type `verify`. `human-review` has no result and stays open in the PR (X10) | RUN-9, RUN-14 |
| `model.call` | `usage` in the place of the two counts of today: `fresh`, `cache-write`, `cache-read`, `output`, and optional `reasoning`. The three input kinds do not overlap: `fresh` is only the input with no cache. `reasoning` is a **part of** `output`, for information, with no price of its own. If the use is not known, `usage` is absent. Zero would be a false statement. Also `price_list_version`, `max_input_tokens`, and `max_output_tokens` | – | GW-3, GW-11 |
| `run.state` with the cause `pr_merged` or `pr_closed` | `pr_end`: the login and the kind of the person who ended the PR, and the head commit | Exactly these two causes contain it | GIT-1, GIT-3 |

- **Reserved check IDs:** `proof-`, `setup-`, and `verify-` are prefixes of the harness for a run. `setup-<id>` and `verify-<id>` record the other commands of `checks.yaml` (VER-18). S3 adds the rule that a check in version 2 of `checks.yaml` cannot start with one of them.
- **No new event for the end of a PR.** The event is `run.state` with the field `pr_end`. If its head commit is not the candidate commit, the status shows that a person added a commit.
- **No new event for a revocation.** `revocation.added` exists, with organization or team scope.
- `AppendRefusal` gets `secret` (G5, EVT-4).

**Events that need one append.** The storage writes all events of one append or none. The replay refuses a second plan or a second decision if a crash separates a pair. Thus these events and their `run.state` are always in one append:

| Event | With the change to |
| --- | --- |
| `plan.proposed` | `awaiting_plan_approval` |
| `plan.approved`, `plan.refused`, `plan.revision_requested` | `running` or `planned`, `failed`, `planning` |
| `decision.requested` | `awaiting_decision` |
| `decision.resolved`, and `plan.invalidated` if there is one | The next state |
| `plan.invalidated` in `checking` | `planning` |
| `engine.session` (`ended`, in `running` or `repairing`, with the result `completed`) and `candidate.created` | `checking`. The end of a session because of a stop, an error, or a crash is a separate event |
| The end of the PR for a run in `pr_open`, and `run.finalized` | `merged` or `closed`. No reservation is open in `pr_open` |
| `publication.completed` | `pr_open`. A crash between the push and this append stays possible (RUN-36) |

`RunWriter` refuses such an event alone. The replay still accepts a history that stops between the two, because SPEC.md says that a crash can occur there.

## Policy, version 2 (S3)

| New field | Meaning | More than one layer |
| --- | --- | --- |
| `sandbox.image` | Name with a digest (X8, SBX-7) | **Only the organization layer can contain it.** A different layer with this field is not valid, so a repository cannot select its own image |
| `sandbox.cpus`, `memory_mb`, `processes`, `disk_mb` | Limits (SBX-4, X16) | The smallest value |
| `network.hosts` | Hosts for the implementation container and for `setup` of the verification (SBX-3). No list: no network | Only a name that each layer with this list contains |
| `network.check_hosts` | Hosts that a check can use after `setup` (X6). No list: no network | The same |
| `server_tools` | Tools on the server side of a provider, each with the provider format and the name (GW-5) | Only a name that each layer with this list contains. No list: none |

The rules for the fields of version 1 are in G2.

**Network lists.** They are separate from the rules for `net.fetch`, because the proxy cannot ask a person and accepts only full names. A pattern in a list is not valid. The compilation then makes the lists more strict:

1. Remove each name that a `deny` or `ask` rule for `net.fetch` matches in one of the layers. A person who forbids a host thus does it in one place.
2. If the person approves I5 and X3, remove the hosts of Git services, **for all containers**.

An `allow` rule for `net.fetch` gives a permission only for the typed action. It does not open the proxy. `harness policy test` shows a warning for such a host that is not in `network.hosts`.

The snapshot contains the two results. The gate still gives the decision for a typed `net.fetch`. A revocation of `net.fetch` removes the host from the list too.

**Snapshot.** All values after the compilation: tier, minimum level, engines, model aliases, limits, waiting times, `keep_days`, the new fields, the lists above, the layers, and the hash. Money is a decimal string. It contains no prices and no credentials. `CompiledPolicy` is the type in the code for the same data.

## Organization configuration (S3)

The files are in `~/.harness/`. An agent has no access to them.

| File | Contents | Who changes it |
| --- | --- | --- |
| `org.yaml` | Teams, roles, exceptions, knowledge, profile (SPEC.md section 4), and `repositories` (below) | Policy owner |
| `policy/organization.yaml`, `policy/teams/<team>.yaml` | Layers in the format of `policy.yaml` | Policy owner |
| `models.yaml` | The price list with its version. For each alias: `format`, `base_url`, `region`, `snapshot`, `context_window`, `input_addition`, `max_output_tokens`, `cache_duration`, `data_label`, a price for each kind of token, the size from which a long input has a different price, and the **name** of the credential | Budget owner |
| `keys/signing.pem` | F3 | `harness init` |
| `credentials/<name>` | Provider keys and the git token (I16). No other file contains a value | Person |

The gateway adds `max_output_tokens` of the alias to a request that has none, before it calculates the reservation, and refuses a larger value (GW-11). An alias has one `cache_duration`, and the gateway refuses a different one, so one price for `cache-write` is sufficient.

`models.yaml` is separate from `org.yaml`, because prices change more frequently and a different role owns them. The gateway reads it, and the control plane does not.

**`repositories` (new gap G15).** SPEC.md does not say how the harness finds the team of a run or the Git host of a repository. Each entry has `id`, `team`, `path`, `target_branch`, and `git_host` with `kind`, `owner`, `name`, and the name of the credential. `harness run` finds the entry by the folder, compared by device and file number. The remote address in `.git/config` has no effect, because an agent can change it. A repository with no entry gets no run.

In the repository, protected by POL-5 and read from the target commit:

| File | Contents | Source |
| --- | --- | --- |
| `.harness/checks.yaml` version 2 | New list `proofs`: ID, command, time limit, report format | X5 |
| `.harness/policy-tests.yaml` | Cases with expected decisions | POL-11, G12 |
| `.harness/secret-exceptions.yaml` | Fingerprints that a person permitted, each with a reason | I14, X9 |

With version 2, `harness repo verify` continues to operate without a run. It does not execute `proofs`, and its report says so.

## Interfaces and fakes (S4)

Each interface has a contract suite and one fake. The names can change in S4. The responsibilities cannot.

| Interface | Operations | Implemented by | Called by |
| --- | --- | --- | --- |
| `ControlPlaneClient` | `compilePolicy`, `decide`, `decidePublication`, `authorize`, `issueAgentToken` | C | C, D |
| `SessionEnvironment` | `open(input, signal)` with the run, the phase, the worktree, the policy snapshot, and the paths with a permitted finding (to mask) gives `tools` and a stream of questions. `close` returns only after no process of the container can write | SB | D |
| `SandboxPort` (extended) | The table in `plan-isolation.md`, with the corrections below | SB | SB, VC |
| `SecretScanPort` | `scan(input, signal)`. The input has the folder, the exceptions, and the target: the full worktree, or only the changed files of a candidate commit. The result has the fields of `secret.scan` | PB | D |
| `ContextPort` | `build(run, phase, reason, feedback)` gives the manifest and the texts, and reads the organization repository | OL | D |
| `VerificationPort` | `inspect`, `verify`, `repairInput` | VC | D |
| `PublicationPort` | `publish`, `readPullRequest` | PB | D |
| `BudgetJournal` | `read(run)`, `append(event)` | B | GA |
| `GatewayPort` (extended) | `start`, `stop`, `openRun` with the permitted aliases and `server_tools` of the snapshot, `revoke(run, model or key)` (POL-17), and `closeRun`, which also operates in a process that did not open the run | GA | D |
| `ToolPort` | The four tools in the container. `SessionEnvironment` gives it, and `RunContext.tools` contains it | SB, OL | OL |
| `EngineAdapter` | Provisional. `RunContext` gets `tools` and `ask` | OL | D |

```ts
export interface ControlPlaneClient {
  compilePolicy(token: string, input: { team_id: string; repository: string; commit: string; policy_text: string }): Promise<ApiResult<PolicySnapshot>>;
  /** An action of the agent. The actor and the run come from the agent token. */
  decide(agentToken: string, input: DecisionInput): Promise<ApiResult<GateDecision>>;
  /** `git.push` and `pr.open` of the orchestrator, in `checking`. There is no engine session, so there is no agent token. */
  decidePublication(personToken: string, input: PublicationDecisionInput): Promise<ApiResult<GateDecision>>;
  authorize(token: string, input: { command: PersonCommand; requester?: string }): Promise<ApiResult<{ actor_id: string; waiver?: AppliedWaiver }>>;
  issueAgentToken(token: string, request: AgentTokenRequest): Promise<ApiResult<{ token: string }>>;
}

export interface DecisionInput {
  readonly action: Action;
  readonly policy: PolicySnapshot;
  readonly phase: Phase;                         // from the log (POL-6)
  readonly secret_found: boolean;                // POL-22
  readonly revocations: readonly Revocation[];
}
/** No phase: `Phase` names only the work of an engine. */
export interface PublicationDecisionInput {
  readonly run_id: string;
  readonly action: Action;                       // only git.push and pr.open
  readonly candidate_sha: string;
  readonly policy: PolicySnapshot;
  readonly revocations: readonly Revocation[];
}

/** `RunIdentity` exists in `engine/adapter.ts` and contains the target commit and the start commit. */
export interface CandidateInput { readonly run: RunIdentity; readonly candidate_sha: string; readonly git_folder: string }

export interface VerificationPort {
  /** Executes no code of the commit: RUN-8, RUN-18, VER-6, and collisions of names. */
  inspect(input: CandidateInput & { plan: Plan }): Promise<Inspection>;
  /** Gives each result to `record` when it exists. `done` has the IDs that the log contains already. */
  verify(input: CandidateInput & { task: Task; policy: PolicySnapshot; permitted_findings: readonly string[]; done: ReadonlySet<string> },
    record: (result: Payload<"check.result">, evidence: readonly EvidenceItem[]) => Promise<void>, signal: AbortSignal): Promise<{ complete: boolean; masked_paths: readonly string[] }>;
  /** VER-10. From the events and the evidence store only, so it gives the same result after a crash. D gives it to `ContextPort`. */
  repairInput(input: { run: RunIdentity; candidate_sha: string; events: readonly RunEvent[] }): Promise<readonly Feedback[]>;
}
export type Inspection =
  | { result: "satisfactory" }
  | { result: "failed"; paths: readonly string[] }                        // protected path or collision: the run fails (X11)
  | { result: "decision"; cause: "test-removed" | "dependency-or-test-config-changed"; paths: readonly string[] }
  | { result: "outside-plan"; paths: readonly string[] };                 // plan.invalidated (RUN-18)

export interface PublicationInput {
  readonly run: RunIdentity;
  readonly git_folder: string;
  readonly git_host: GitHostEntry;               // from org.yaml, never from the worktree
  readonly branch: string;
  readonly target_branch: string;
  readonly candidate_sha: string;
  readonly expected_remote_sha: string | undefined;   // undefined: the branch must not exist
  readonly task: Task;
  readonly policy_hash: Sha256;
  readonly cost: MicroUsd;
  readonly results: readonly Payload<"check.result">[];
  readonly evidence: readonly EvidenceItem[];
  readonly open_criteria: readonly number[];     // `human-review` (X10)
  readonly unanswered_questions: readonly string[];   // RUN-23
  readonly explanation: string;                  // text of the agent, only data
  readonly assurance: "not-calculated";          // see the open question
  readonly idempotency_key: string;
}

export interface PublicationPort {
  /** Reads the remote branch and the PR first, so it can be repeated after a crash. */
  publish(input: PublicationInput, signal: AbortSignal): Promise<{ ok: true; pr_id: string; branch: string } | { ok: false; reason: string }>;
  /** Facts only. It writes no event. */
  /** `own_objects`: the IDs that the harness made, for the kind of an author (GIT-4, X15). */
  readPullRequest(input: { git_host: GitHostEntry; pr_id: string; own_objects: readonly string[] }): Promise<{ pr: PullRequest; comments: readonly ReviewComment[] } | undefined>;
}

export interface BudgetJournal {
  read(runId: string): Promise<readonly BudgetEvent[]>;
  /** Durable when it returns. The same key gives the same event. `refused`: the run is in an end state, or the event is not possible. */
  append(runId: string, event: BudgetEvent, idempotencyKey: string): Promise<"stored" | "refused">;
}
/** For the channel of the sandbox and for the loop (G10). The waiting time does not count (X12). */
export type AskPerson = (question: { text: string; blocking: boolean }, signal: AbortSignal) => Promise<{ answer: string } | { answer: undefined }>;
```

**Token for the publication (F7).** The token of the person who started the run, with the scope `run.publish`. The rules of the policy apply as for an action of the agent. If the answer is `ask`, the run waits with a permission from `checking`. If it is `deny`, the run fails. No answer means deny. An agent token gets a refusal.

**`harness run --continue`** needs the person who started the run, because each agent token names this person (ORG-4).

**Corrections for the sandbox port**

- `remove` deletes the empty places that the driver made for protected paths that did not exist. The file list of SBX-10 has no exception for them. After a crash, the driver must still know them, for example from a label.
- M2 has the purposes `implementation` and `verification`, and no `driver`.
- `remove` returns only when the host sees the last write of the container.
- `list` gives each container of the installation with its run and purpose.
- **Masks (POL-22) apply to both purposes.** If the verification container shows `.env`, a candidate test can print it, and the repair input then gives it to the agent. The two containers of a red-green proof have the same masks. Two results of this rule:
  - `**/.npmrc` is in the exclusions, so `setup` and the checks see an empty file. This repository has such a file. A check that needs a masked file fails, and the report names the masked paths.
  - A file with a finding that a person permitted (I14) is masked for the agent, but **not** in the verification. The person said that it is a false alarm, and it is usually a test file: an empty file would make the checks fail. The output still goes through the redaction.

### Budget: the ledger and the log

The gateway owns the ledger `budget.db`. The log is the history. Both can stop at different points, and `harness stop` operates in a different process. The rules are:

1. The gateway reserves in the ledger, and then appends `budget.reserved`. If the append is `refused`, it releases the reservation in the ledger and sends nothing.
2. Immediately before it sends, it changes the reservation in the ledger from `reserved` to `sending`, in one transaction. If the reservation is closed already, it sends nothing.
3. `closeRun` reads the journal for each reservation that is not closed:

| Ledger | Log | Action of `closeRun` |
| --- | --- | --- |
| `reserved` | No `budget.reserved` | Releases in the ledger only. Nothing was sent, and **no event is written** |
| `reserved` | `budget.reserved` | Releases in the ledger, then appends `budget.released` |
| `sending` | `budget.reserved` | Settles in full, not certain, then appends `budget.settled` |
| Closed | `budget.reserved` with no end | Appends the end that the ledger contains, with the same key |

`harness stop` appends `cancelled` before it calls `closeRun`. After this, the log refuses a new `budget.reserved`, so the first row cannot become incorrect later. The review proposed to append the missing `budget.reserved` instead. This is not possible: the replay refuses this event in an end state, and the log would show a call that never existed.

### Run in `pr_open`

`readPullRequest` (stream PB) gives facts. One function in `runtime/src/control/` (stream D) writes: `refreshPullRequests(runs)`.

- `harness status` and `harness inbox` call it first. A process of `harness run` calls it each five minutes for all runs in `pr_open` (GIT-3).
- A new comment gives `review.comment`. The end of the PR gives `run.state`, and then `run.finalized`, for each run that `runsToEnd` names.
- The idempotency key contains the PR and the comment or the end state. Two processes at the same time thus write one event.
- If the Git host does not answer, the commands show the last known state, its time, and a warning. The code stays 0.
- It never starts a run.

### Fakes and test tools

| Item | Location | Notes |
| --- | --- | --- |
| Fakes for each new interface | `packages/contracts/testing/fakes/` | Each one can give each refusal, an error, a late answer, and a stop |
| Engine fake with a script | The same | Makes a plan, questions, tool calls, and a session that stops |
| Scripted provider for the two model formats | `packages/contracts/testing/provider/` | The gateway and the loop both need it and cannot import each other |
| Wrapper that stops a process before or after a selected call | `packages/contracts/testing/` | For the crash tests of both plans |

## Root files (S2)

| File | Change |
| --- | --- |
| `pnpm-workspace.yaml` | Add `packages/engines/*` |
| `scripts/boundaries.ts` | It reads `packages/<dir>/package.json` now, so it stops with an error at `packages/engines`. Find each `package.json` in both levels, and use `engines` as the name for the table. The folders `log`, `worktree`, `sandbox`, `secret-scan`, `publication`, `context`, `gate`, and `control` of `runtime` import each other only through `control`, except `gate`, which can import `log`. Only `private-git.ts` starts git, and only `log/` and the gateway import `node:sqlite` |
| `scripts/checks.test.ts` | Cases for these rules, and one that shows that a package in `packages/engines/` is found |
| `vitest.config.ts` | Add `packages/engines/*/test/**` and the alias `@harness/engine-<name>`. Two projects: `unit`, and `docker` for files with the name `*.docker.test.ts` |
| `eslint.config.js` | Add the three `tsconfig.json` patterns for `packages/engines/*` |
| `tsconfig.json` | References for `control-plane`, `runtime`, `gateway`, and `engines/own-loop` |
| `package.json` | `test` stays without Docker. New: `test:docker`, which **fails** if Docker is absent |
| `.github/workflows/ci.yml` | A separate Linux job for `test:docker`, with no secrets. A person decides about this file |
| `docs/architecture.md` | The new folders. The gateway owns the budget ledger, not the control plane. The own loop has the two provider adapters (GW-4, I8), not the gateway |
| `packages/verification/src/checks-file.ts` | Moves from `repo-harness`, with its dependency `yaml` (I18). `repo-harness` imports it. The behaviour does not change |
| `packages/control-plane`, `runtime`, `gateway`, `engines/own-loop` | Empty packages with all dependencies of both plans, so `pnpm-lock.yaml` changes one time. `yaml` for `control-plane` and `gateway` |
| `packages/runtime` | One entry file for each folder. No stream changes a common `index.ts` |
| `packages/cli/src/commands/` | One file for each group of commands, with the behaviour of today |

A first test in S2 puts a failing test in `packages/engines/own-loop/test/` and shows that `pnpm test` finds it. The final commit does not contain it.

`docs/trace.md` is generated. Each stream makes it again after it takes `main`. Nobody merges it by hand.

## Owners

Streams of the foundation plan: A git, B log, C control plane, D gate and run control. Streams of the isolation plan: SB sandbox, VC verification, GA gateway, OL own loop, PB scan and publication. The commit numbers are the numbers of each plan.

| Work item | IDs | Owner |
| --- | --- | --- |
| Start of a run: task, repository entry, ID, first event, target commit, **permitted engine and model alias**, tier, scan, snapshot | RUN-1, RUN-2, RUN-35, POL-4, POL-8, POL-15 | D, foundation 11 |
| **Configuration identity** and `config.recorded`. The first manifest comes from `ContextPort`. OL gives the prompt hash and the tool versions, GA the model snapshot, SB the image digest, and C the policy hash | EVT-11, EVAL-9, ENG-6 | D, foundation 11. Real values in 15 |
| Order of the states, limits, repair, recovery | RUN-12, RUN-17 to RUN-19, POL-7, RUN-36 | D, foundation 11 |
| **`harness run` and `--continue`**: the connection of all real parts | RUN-5, RUN-12 | **D, foundation 15**, after all streams. No other session |
| `harness policy revoke`: the command and the event | POL-17 | D, foundation 12. C gives the role examination and the evaluation |
| Effect of a revocation on the network list; on models and provider keys | POL-17 | SB; GA |
| Private git folder, candidate commit, and the **push** with an expected SHA | SBX-5, SBX-9, SBX-10, RUN-7 | A, foundation 4 and 5 |
| Host controls of a candidate commit (`inspect`) | RUN-8, RUN-18, VER-6 | VC, isolation 11. D writes the events and the change of the state |
| Verification, proofs as `check.result`, completion rule | VER-1, VER-3, VER-12, VER-13, RUN-9, RUN-14 | VC |
| Secret scan | SEC-6 | PB |
| Publication and facts of the PR | RUN-10, GIT-1, GIT-2, GIT-4 | PB |
| Change of a run in `pr_open`, comments as events, finalization | GIT-3, RUN-16, EVT-10 | D, foundation 13 |
| Budget ledger, `closeRun` | GW-3, GW-9, GW-10 | GA |
| Context manifest and organization repository | CTX-1, CTX-2, CTX-8 | OL |
| Material that the harness cannot see (CTX-7) | CTX-7 | OL. The log contains the manifest and each `fs.read`. The replay shows reads by `bash` as unknown |
| `harness stop`, `harness status`, `harness inbox` | RUN-13, RUN-15 | D, foundation 13 |
| Acceptance test, final M2 report, fixed event samples | Section 11 | The session of isolation 22 and 23 |

**Not in M2, if the person agrees**

- `harness outcome` (RUN-21). The schema exists. SPEC.md gives no milestone, and the M2 row does not name the command. Proposal: M3.
- Removal of old logs and run folders. SPEC.md has a time only for evidence (VER-11). `removeBefore` exists for evidence, and no command calls it.
- A driver container for the origin `harness` (VER-13). SPEC.md gives it only as an example.

## Open question for the person: assurance level

**This is not decided. Both plans point here.**

SPEC.md disagrees with itself. The M3 row delivers “the assurance level of each run” and the refusal below the minimum. But ASR-1 to ASR-3 have no milestone, and ASR-2 says that the runtime must refuse a run whose engine has no confirmed level. With the text of today, no run of M2 is possible until this is answered.

| | Contents | Result |
| --- | --- | --- |
| **Recommendation** | The level stays in M3, as in the M3 row. In M2, `RunContext.assurance` is “not calculated”. The status, the replay, and the PR say this. The minimum level of the policy is recorded, but M2 does not apply it, and `harness run` prints this each time. Proposed text for ASR-2: “This requirement applies from M3. In M2, each run must record that its level was not calculated, and must not state a level.” | Less work and no false statement. A repository that needs a minimum level must not use M2 |
| Alternative | Move the calculation into M2. The function `assuranceLevel` exists. The capability tests of the own loop and the status of the five controls of ASR-10 must then be complete in M2 | The policy minimum has an effect immediately, but M2 gets work of M3 before its acceptance test |

In both cases, a setting of the repository on the Git host is not the control “PR checks” of ASR-10. This control depends on the contract suite of its implementation.

## Docker test before the contracts

This test starts containers, so it needs its own approval of the person, or the approval of M2. It uses only temporary folders and an image with a locked digest. It is not production code. The limit is 2 hours. **S3 and S4 wait for its result**, because an alternative of I3 (a volume in the place of a mount) also changes how stream A reads the worktree.

| # | Question | If the result is bad |
| --- | --- | --- |
| DT-1 | Does a read-only mount on top of the worktree prevent a write, a rename of the folder above, and a new folder with the same name? | I3: a volume, and `SessionEnvironment.close` then gives a folder with a copy. Or accept the diff guard as the only control for this case (X2) |
| DT-2 | macOS: can the container write to `.HARNESS` if only `.harness` is protected? | The same |
| DT-3 | What does Docker make for a protected path that does not exist, who owns it, and can the driver delete it after the stop? | The driver makes and deletes the places itself before the start |
| DT-4 | If the source of a mount is a link, does Docker follow it? Can the driver examine each part of the path so that no link is followed, also with a change at the last moment? | Refuse the start if a protected path or a part of it is a link |
| DT-5 | After `remove`, does the host see each last write? Can a process of the container still write? | `remove` waits, or the volume of I3 |
| DT-6 | Does the network mode `isolated` operate on Docker Desktop, and does the container reach no address of the host? | I4: a different network design. The port does not change |
| DT-7 | Does the Engine API give the exit code, the memory limit, and a lost container as different results? | Change the values of `end` in `check.result` |
| DT-8 | Can the same container lose its network after `setup`, also for a process that operates already? | Two containers and a copy between them |

The result is one table with the versions of Docker, the file system, and the operating system. It goes into the ADR for I3 and I4 in S1. Linux results come from the CI job later, and a different result there needs a new decision.
