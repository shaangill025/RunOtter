# M2 plan, shared part: contracts, root files, and owners

**Status: proposal. No implementation is approved.** This file is the only place for each subject that both halves of M2 use. [plan-foundation.md](plan-foundation.md) and [plan-isolation.md](plan-isolation.md) point to it and do not repeat it. If they disagree with this file, this file applies. SPEC.md is authoritative, and this file does not change it.

IDs: F and G are decisions and gaps of the foundation plan. I and X are those of the isolation plan. S1 to S4 are the shared commits. DT-1 to DT-8 are the questions of the Docker test. P1 to P8 are the proposals of the engine experiment.

## Order

| Step | Contents | Owner |
| --- | --- | --- |
| 0 | The answers to I3 and to P1, P2, and P7 of the [engine experiment](../engine-experiment.md). Part A is complete | Person |
| 1 | The Docker test. **Complete:** [docker-test.md](docker-test.md). It changes I3. I4 stays | – |
| – | **The approval of M2.** Nothing below starts before it | Person |
| S1 | The approved changes of SPEC.md, `docs/architecture.md`, the ADRs, and the threat model | Shared session |
| S2 | Root files, empty packages, and the move of the reader of `checks.yaml` | Shared session |
| S3 | Schemas: events, policy, organization, models, checks, the replay rules, and the writer in `repo-harness/src/init.ts` | Shared session |
| S4 | Ports, contract suites, fakes, and the scripted provider | Shared session |
| Then | The parallel streams of both plans | One session for each stream |
| Last | `harness run`, then the acceptance test | Stream D, then the acceptance session |

One session makes S1 to S4 in one pull request. **No stream starts before the merge.** After it, a change to `packages/contracts` or to a root file is its own small pull request, and each stream then takes it from `main`.

S2 changes `.github/workflows/`, `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, and `vitest.config.ts`. `harness repo verify` stops at these with code 2 (VER-6, VER-15). A person must decide about this pull request with `harness-accept.yml` (VER-21).

## Versions

- **Events: version 1 stays open until the end of M2, and then it is released.** No event is in permanent storage before. During M2, a log is test data: a change of version 1 also changes a number in the database file, and the harness refuses an older test log with a clear message. It does not convert it. The last commit of M2 fixes version 1, stores one sample of each event type as a file, and adds a test that reads these samples. From then on, DAT-4 applies.
- **`policy.yaml` and `checks.yaml`: version 1 was released with M1.** `harness repo init` writes it, and this repository uses it. New fields need version 2 with a function from version 1 (DAT-2, DAT-4). A file with version 1 stays valid.
- **S3 also changes the writer** `packages/repo-harness/src/init.ts` and its tests. It writes the number 1 for both files today, and `VersionedSchema.write` refuses each version except the newest (DAT-3). `harness repo init` then writes version 2 of both, with no `sandbox`, `network`, or `server_tools` field: only the organization decides these first.
- `org.yaml`, `models.yaml`, `policy-tests.yaml`, and `secret-exceptions.yaml` are new and start with version 1. They are released at the end of M2 too.

## Events (S3)

| Event | Change | Replay rule | Source |
| --- | --- | --- | --- |
| `policy.recorded` (new) | The policy snapshot and its hash | One time, in `preparing`, before `config.recorded`. After a crash, the stored one applies and no second one is written. The hash in `config.recorded` and in each `action.decision` must be the same | G1, POL-15 |
| `secret.scan` (new) | `phase`: `start` or `publication`. `commit_sha`. Name, version, and hash of the scanner. `result`: `clean`, `found`, or `error`. `findings`: rule, path, line, fingerprint, and `permitted`. Never the value. `clean` means that each finding is permitted, or that there is none | The cause `prepared` needs the result `clean` for the start commit. A second scan after a crash is permitted, and the newest result applies. If the person approves X9, `publication.completed` needs `clean` for the candidate commit | SEC-6 |
| `config.recorded` | `assurance`, next to `identity` and not in its hash. **Conditional on the open question.** With the recommendation: `{ status: "not-calculated" }`, and no other value exists in M2. With the alternative: `{ status: "confirmed", level, capabilities }` (ASR-3) | Always present | ASR-2, ASR-3 |
| `engine.session` (`started`) | Optional `volume: "remade"`: the volume was absent at a recovery, so work after the last candidate commit is lost | Only with a recovery | RUN-12 |
| `plan.approved` | Optional `waiver`: rule name, owner, expiry date | – | G3, ORG-6 |
| `check.result`, source `check` | `end` (`exited`, `timed-out`, `memory-limit`, `container-lost`, `not-started`), `duration_ms`, `output_hash`, and `exit_code` only if `end` is `exited` | `passed` needs `exited` | X4, VER-12, VER-18 |
| `check.result`, source `proof` (new) | The ID is `proof-<n>`. `criterion` is `n`, the same number as in the evidence item. `proof_type`: `red-green` or `test`. `candidate_end`, and `target_end` only for `red-green`, are values of `TestEnd`. `output_hash`. A failed proof is a failed check, so the run can repair it | `passed` agrees with `redGreenProves`, or for `test` with the end `passed`. The publication needs a satisfactory result for each criterion of the task: `proof-<n>` for these two types, and `verify-<script>` for the type `verify`. `human-review` has no result and stays open in the PR (X10) | RUN-9, RUN-14 |
| `model.call` | `usage` in the place of the two counts of today: `fresh`, `cache-write`, `cache-read`, `output`, and optional `reasoning`. The three input kinds do not overlap: `fresh` is only the input with no cache. `reasoning` is a **part of** `output`, for information, with no price of its own. If the use is not known, `usage` is absent. Zero would be a false statement. Also `price_list_version`, `max_input_tokens`, and `max_output_tokens` | – | GW-3, GW-11 |
| `run.state` with the cause `pr_merged` or `pr_closed` | `pr_end`: the login and the kind of the person who ended the PR, and the head commit | Exactly these two causes contain it | GIT-1, GIT-3 |

- **Reserved check IDs:** `proof-`, `setup-`, and `verify-` are prefixes of the harness for a run. `setup-<id>` and `verify-<id>` record the other commands of `checks.yaml` (VER-18). `decision-<id>` is the failed check of a person who denied a verification (RUN-29). An ID in a `checks` list, also in a module, cannot start with one of these four prefixes:
  - The schema of version 2 refuses it.
  - Version 1 was released, so its schema does not change, and `harness repo verify` still accepts such a file. The function `reservedCheckIds(file)` in `contracts` finds the IDs in each version. The start of a run (foundation 11) refuses the file of the target commit and names the ID.
- **No new event for the end of a PR.** The event is `run.state` with the field `pr_end`. If its head commit is not the candidate commit, the status shows that a person added a commit.
- **No new event for a revocation.** `revocation.added` exists, with organization or team scope.
- `AppendRefusal` gets `secret` (G5, EVT-4).

**Events that need one append.** The storage writes all events of one append or none. The replay refuses a second plan or a second decision if a crash separates a pair. Thus these events and their `run.state` are always in one append:

| Event | With the change to |
| --- | --- |
| `config.recorded` | `planning` (cause `prepared`). The replay permits this event one time, so a crash after it alone would block the run |
| `plan.proposed` | `awaiting_plan_approval` |
| `plan.approved`, `plan.refused`, `plan.revision_requested` | `running` or `planned`, `failed`, `planning` |
| `decision.requested` | `awaiting_decision` |
| `decision.resolved`, and `plan.invalidated` if there is one | The next state |
| `decision.resolved` with `deny` for a verification, and the failed `check.result` with the source `person` | `checking`. The order is: decision, change of the state, check result, because the replay accepts a check result only in `checking`. Without the check result, the run stays in `checking`: this commit cannot be published, and no failed check permits a repair |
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
| `network.check_hosts` | Hosts that a check can use after `setup` (X6). No list: no network | The same. The name must also be in the result of `network.hosts`, because a list of a container can only become smaller |
| `server_tools` | Tools on the server side of a provider, each with the provider format and the name (GW-5) | Only a name that each layer with this list contains. No list: none |

The rules for the fields of version 1 are in G2.

**Network lists.** They are separate from the rules for `net.fetch`, because the proxy cannot ask a person and accepts only full names. A pattern in a list is not valid. The compilation then makes the lists more strict:

1. Remove each name that a `deny` or `ask` rule for `net.fetch` matches in one of the layers. A person who forbids a host thus does it in one place.
2. If the person approves I5 and X3, remove the hosts of Git services, **for all containers**. The list is the constant `GIT_SERVICE_HOSTS` in `packages/contracts/src/formats/hosts.ts` (S3). The compilation and the proxy use the same function `isGitServiceHost(name)`. First contents, each with all names below it: `github.com`, `gitlab.com`, `bitbucket.org`, `codeberg.org`, `dev.azure.com`, `visualstudio.com`. No configuration can make it shorter. It is not complete: a Git service with a different name is permitted if a person names it in `network.hosts`.
3. Remove each name in `network.check_hosts` that is not in the result for `network.hosts`.

`harness init` writes `network.hosts`, `network.check_hosts`, and `server_tools` as **empty lists** in the policy of the organization. Without them, only the list of a repository would decide. A policy owner thus names each host first.

An `allow` rule for `net.fetch` gives a permission only for the typed action. It does not open the proxy. `harness policy test` shows a warning for such a host that is not in `network.hosts`.

The snapshot contains the two results. The gate still gives the decision for a typed `net.fetch`. A revocation of `net.fetch` removes the host from the list too.

**Revocation of a host (POL-17).** The snapshot does not change. The pure function `effectiveNetwork(policy, revocations)` in `contracts` gives the two lists without the removed hosts.

- **Session that operates:** stream D reads the revocation from the log and calls `SessionEnvironment.setNetwork` with the new list.
- **Verification that operates:** stream D stops it through its signal if a list became smaller, and calls `verify` again with the revocations. A check that the signal stopped has no result. The checks with a result do not operate again.
- **New container:** `open` and `verify` get the revocations as an input. If not, a container after a revocation would open the host again.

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

**`repositories` (new gap G15).** SPEC.md does not say how the harness finds the team of a run or the Git host of a repository. Each entry has `id`, `team`, `path`, `target_branch`, and `git_host` with `kind`, `owner`, `name`, and the name of the credential. `harness run` finds the entry by the folder, compared by device and file number. The remote address in `.git/config` has no effect, because an agent can change it. A repository with no entry gets no run. `git_host` contains no address and no certificate: `kind` gives the fixed `https` address.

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
| `SessionEnvironment` | `open(input, signal)` with the run, the phase, the worktree, the policy snapshot, the revocations, and the paths with a permitted finding (to mask) gives `tools`, `resolve(path)`, a stream of questions, and `setNetwork(hosts)`. `close` returns only after no process of the container can write, and gives the archive and the two lists | SB | D |
| `SandboxPort` (extended) | The table in `plan-isolation.md`, with the corrections below | SB | SB, VC |
| `SecretScanPort` | `scan(input, signal)`. The input has the folder, the exceptions, and the target: the full worktree, or only the changed files of a candidate commit. The result has the fields of `secret.scan` | PB | D |
| `ContextPort` | `build(input)` gives the manifest and the texts, and reads the organization repository | OL | D |
| `VerificationPort` | `inspect`, `verify`, `repairInput` | VC | D |
| `PublicationPort` | `publish`, `readPullRequest` | PB | D |
| `BudgetJournal` | `read(run)`, `append(event)` | B | GA |
| `GatewayPort` (extended) | `start`, `stop`, `openRun` with the permitted aliases and `server_tools` of the snapshot and the revocations, `revoke(run, model or key)` (POL-17), and `closeRun`, which also operates in a process that did not open the run | GA | D |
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

export interface ContextInput {
  readonly run: RunIdentity;
  readonly phase: Phase;
  readonly reason: Delivery["reason"];
  readonly task: Task;                           // the newest one (RUN-24)
  readonly plan?: Plan;                          // the approved plan, or the plan to revise
  readonly feedback: readonly Feedback[];
  /** All events of the run. After a stop, the context comes from these only (CTX-4): answers, actions, candidate, earlier manifests. */
  readonly events: readonly RunEvent[];
  readonly policy: PolicySnapshot;               // exclusions of POL-22, model alias
  readonly git_folder: string;                   // instruction files come from the target commit, not from the worktree
  readonly organization_repository?: string;     // from org.yaml (CTX-8)
}
export interface ContextPort {
  /** `items` agrees with the manifest (`deliveryErrors`). An organization repository that cannot be read is an error. */
  build(input: ContextInput, signal: AbortSignal): Promise<{ manifest: ContextManifest; items: readonly ContextItemText[] }>;
}

export interface VerificationPort {
  /** Executes no code of the commit: RUN-8, RUN-18, VER-6, and collisions of names. */
  inspect(input: CandidateInput & { plan: Plan }): Promise<Inspection>;
  /**
   * Gives each result to `record` when it exists. `done` has the IDs that the log contains already.
   * `masked_paths` depends only on the commit and the input. If `done` has all IDs, it starts no container and gives the list again.
   */
  verify(input: CandidateInput & { task: Task; policy: PolicySnapshot; revocations: readonly Revocation[]; permitted_findings: readonly string[]; done: ReadonlySet<string> },
    record: (result: Payload<"check.result">, evidence: readonly EvidenceItem[]) => Promise<void>, signal: AbortSignal): Promise<{ complete: boolean; masked_paths: readonly string[] }>;
  /** VER-10. From the events and the evidence store only, so it gives the same result after a crash. D gives it to `ContextPort`. */
  repairInput(input: { run: RunIdentity; candidate_sha: string; events: readonly RunEvent[] }): Promise<readonly Feedback[]>;
}
/** The first condition that applies, in this order: failed, outside-plan, decision. */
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
  readonly masked_paths: readonly string[];      // from `verify`; the PR names them (X17)
  readonly assurance: RunAssurance;              // the field of `config.recorded`; see the open question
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

**Network of a container.** `SandboxPort.setNetwork(container_id, hosts)` and `SessionEnvironment.setNetwork(hosts)` replace the list of permitted hosts. Each name must be in the list of now. If not, the call is refused and nothing changes. A connection to a removed host closes. An empty list means no network. It is satisfactory to repeat a call. The verification starts with `network.hosts` for `setup`, and uses `network.check_hosts` before the first check.

**Address and certificate of the Git host.** Only `https` is possible, also with a CA file. The push of stream A and the implementation of `PublicationPort` accept an optional `ca_file`, an absolute path that only the calling code gives. The implementation of `PublicationPort` gets it, and a different address, when the code makes it, and gives both to the push. `harness run` gives none of them, and no option, variable, configuration file, or repository can. The acceptance test has its own small program. It calls the same function as `harness run`, also to continue a run, and gives the address and the CA of its local Git host. The examination of the certificate is never off.

**Token for the publication (F7).** The token of the person who started the run, with the scope `run.publish`. The rules of the policy apply as for an action of the agent. If the answer is `ask`, the run waits with a permission from `checking`. If it is `deny`, the run fails. No answer means deny. An agent token gets a refusal.

**`harness run --continue`** needs the person who started the run, because each agent token names this person (ORG-4).

**Corrections for the sandbox port**

- The driver gives two lists after `copyOut`: the empty places that it made for absent protected paths, and the masked paths. The file list of SBX-10 leaves out the first and keeps the entry of the start commit for the second. After a crash, the lists come from a label of the volume.
- `SessionEnvironment.close` gives the archive and the two lists, not a folder.
- `SessionEnvironment.resolve(path)` finds the real path in the container for the gate (POL-22). SB implements it, D calls it, and S4 has its type and its fake.
- `SandboxPort` lists and removes the volumes of a run by label. SB implements it, and D calls it.
- `end` of `check.result` uses the rules for DT-7 in [docker-test.md](docker-test.md).
- M2 has the purposes `implementation` and `verification`, and no `driver`.
- `copyOut` starts only after the stop, so the archive contains the last write.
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
| `packages/cli/src/main.ts` | Registers each group of commands of both plans, with an empty file for each new group, and `revoke.ts` for `policy revoke`. No stream changes it |
| `packages/cli/package.json` | All dependencies of both plans. No stream changes it |
| `packages/verification` | The export of `private-git.ts` in `src/index.ts`, and a separate entry `./container` in `package.json`, with empty files. No stream changes these two files |

A first test in S2 puts a failing test in `packages/engines/own-loop/test/` and shows that `pnpm test` finds it. The final commit does not contain it.

`docs/trace.md` is generated. Each stream makes it again after it takes `main`. Nobody merges it by hand.

## Owners

Streams of the foundation plan: A git, B log, C control plane, D gate and run control. Streams of the isolation plan: SB sandbox, VC verification, GA gateway, OL own loop, PB scan and publication. The commit numbers are the numbers of each plan.

| Work item | IDs | Owner |
| --- | --- | --- |
| Start of a run: task, repository entry, ID, first event, target commit, **permitted engine and model alias**, tier, scan, snapshot | RUN-1, RUN-2, RUN-35, POL-4, POL-8, POL-15 | D, foundation 11 |
| **Configuration identity** and `config.recorded`. The first manifest comes from `ContextPort`. The event and the change to `planning` are one append. OL gives the prompt hash and the tool versions, GA the model snapshot, SB the image digest, and C the policy hash | EVT-11, EVAL-9, ENG-6 | D, foundation 11. Real values in 15 |
| Order of the states, limits, repair, recovery | RUN-12, RUN-17 to RUN-19, POL-7, RUN-36 | D, foundation 11 |
| **`harness run` and `--continue`**: the connection of all real parts | RUN-5, RUN-12 | **D, foundation 15**, after all streams. No other session |
| `harness policy revoke`: the command and the event | POL-17 | D, foundation 12. C gives the role examination and the evaluation |
| Effect of a revocation on the network list; on models and provider keys | POL-17 | SB; GA |
| Private git folder, candidate commit, and the **push** with an expected SHA | SBX-5, SBX-9, SBX-10, RUN-7 | A, foundation 4 and 5 |
| Archive of the volume, and the two lists (empty places, masked paths) | SBX-10 | S4 has the types, a fake, and a contract suite in `contracts`. SB gives the archive and the lists. A, foundation 5, reads the archive as data |
| Host controls of a candidate commit (`inspect`) | RUN-8, RUN-18, VER-6 | VC, isolation 11. D writes the events and the change of the state |
| Verification, proofs as `check.result`, completion rule | VER-1, VER-3, VER-12, VER-13, RUN-9, RUN-14 | VC |
| Secret scan | SEC-6 | PB |
| Publication and facts of the PR | RUN-10, GIT-1, GIT-2, GIT-4 | PB |
| Change of a run in `pr_open`, comments as events, finalization | GIT-3, RUN-16, EVT-10 | D, foundation 13 |
| Budget ledger, `closeRun` | GW-3, GW-9, GW-10 | GA |
| Context manifest and organization repository | CTX-1, CTX-2, CTX-8 | OL |
| Material that the harness cannot see (CTX-7), **in M2** | CTX-7 | OL, isolation 17. The log contains the manifest and each `fs.read`. The replay shows reads by `bash` as unknown |
| `harness stop`, `harness status`, `harness inbox` | RUN-13, RUN-15 | D, foundation 13 |
| Acceptance test, final M2 report, fixed event samples | Section 11 | The session of isolation 22 and 23 |

**Not in M2, if the person agrees**

- `harness outcome` (RUN-21). The schema exists. SPEC.md gives no milestone, and the M2 row does not name the command. Proposal: M3.
- Removal of old logs and run folders. SPEC.md has a time only for evidence (VER-11). `removeBefore` exists for evidence, and no command calls it.
- A driver container for the origin `harness` (VER-13). SPEC.md gives it only as an example.

## Decisions of the person

F and G are in plan-foundation.md, and I and X are in `plan-isolation.md`. S1 changes SPEC.md, so the first table contains each decision that changes its text or the structure of the two plans. “Latest” in the second table is the first commit that cannot start without the answer.

**Before S1**

| Decision | Recommendation |
| --- | --- |
| Approval of M2 | The report of part A exists now. No plan gives this approval, and the merge of this plan does not give it |
| Does M2 wait for part B of the engine experiment? Section 11 of SPEC.md says that `EngineAdapter`, `EngineSession`, and `Delivery` are provisional until the experiment is complete, and that M2 starts after it | No. This needs a change of these two statements in S1. M2 uses only the own loop, and part B examines vendor engines with a real model. Do it before M3. Its result can then change the interfaces again |
| P1, P2, and P7 of the [report](../engine-experiment.md): approval requests as a control, the new names, and `stop` for the full container | Accept them, with the conditions of the report. The own loop has no access to the container, so S4 must say that the runtime removes the container after `stop`. S4 fixes the interfaces, so it waits for the answers |
| P3: is an answer with no decision a failure? | Accept it, but it makes ASR-8 a little weaker. It has no effect on M2, so it can also wait until M3 |
| P6 and P8: the rules of the gateway for a used budget, and the empty mount | Accept them. The output limit of P6 was in the plan before. Its status 429 is new in M2. Only M3 needs P8 |
| P4: the gateway supplies the model snapshot | Do not decide now. M3 |
| I3: a volume in the place of the bind mount, because a masked secret was readable on macOS | Yes. New text for SBX-2: “The container must mount only the worktree, or a volume that contains only a copy of its files and the empty places of the harness.” And for RUN-2: “If the agent works on a copy of the worktree, the rules for the worktree apply to the copy.” |
| I1: container runtime | Local Docker, behind `SandboxPort` |
| Assurance level (ASR-2, next section) | It stays in M3. M2 records `not-calculated` |
| F2: control plane as a separate process | No. The same API, in the process of the command |
| F3: signing key of the local token issuer | An Ed25519 key in a file with mode 0600 |
| F5 and G6: role for each command | The table of section 4 in plan-foundation.md |
| F6 and G12: how a person continues a run | `harness run --continue <run>` |
| F7 and G7: does the publication ask the gate | Yes, for `git.push` and `pr.open`, with the token of the person |
| G1: full policy snapshot in the log | Yes, with the event `policy.recorded` |
| G2: more than one policy layer | The most strict value applies. `harness init` writes limits |
| G4: meaning of a pattern for a command | `*` matches each character. It helps the person and is not a control |
| G15: list of repositories in `org.yaml` | Yes. A repository with no entry gets no run |
| I5 and X3: Git hosts for a container | Never, also for `setup`. Remove `github.com` from the example of SPEC.md |
| X6: network in the verification | Only `network.hosts` in `setup`, then only `network.check_hosts` |
| X8 and X16: image, limits, and disk space in the policy | Yes. Only the organization selects the image |
| I7: open-source gateway or own gateway | A small own gateway |
| I14 and X9: false alarm of the scan, and a second scan | An exception for one fingerprint in a protected file, and a scan before the publication |
| X10: criterion with the proof `human-review` | It stays open, and the PR lists it |
| X11: change of a protected path | The run fails, with no repair cycle |
| X17: masked files in the verification | The files of POL-22 are empty, and the PR names them |
| The other texts: G3, G5, G8 to G10, G13, G14, X1, X2, X4, X5, X7, X12, X15 | Accept them as one group. They close a gap and give no new permission |

**Can wait**

| Decision | Recommendation | Latest |
| --- | --- | --- |
| Acceptance of the shared pull request with `harness-accept.yml` | A person examines the changes of CI and the root files | Merge of S1 to S4 |
| F1: SQLite library | `node:sqlite` | S2, because of the dependencies |
| F4: event version 1 stays open during M2 | Yes, and released with the last commit | S3 |
| I16: place of the provider keys and the git token | `~/.harness/credentials/`, with mode 0600 | S3 |
| Driver container for the origin `harness` (VER-13) | Not in M2 | S4 |
| Is the event of the first context manifest in the same append as `config.recorded` and the change to `planning`? Its hash is in the configuration identity | Yes. Then a crash cannot leave a hash with no manifest in the log. The event then says what the runtime will deliver, not that the engine got it. If the answer is yes, S3 adds it to the list of events that need one append | S3 |
| F8: author of a candidate commit | A fixed name with an address that cannot exist | Foundation 5 |
| I12: aliases for a protected repository under Canadian data rules | None, until a qualified person decides. Synthetic data needs no answer | Isolation 12, only for a protected repository |
| I11 and X13: day of the daily budget | The UTC day of the reservation. Its text for SPEC.md goes into S1 if the answer exists | Isolation 13 |
| `harness outcome` (RUN-21) | M3 | Foundation 13 |
| I15: identity that opens the PR | A token for the selected repositories only, and branch protection also for administrators | Isolation 23. Commit 19 uses a local test server |
| I17: supervised test with a real model | One private sample repository, with a limit of 5 USD. It needs its own approval | Isolation 23 |
| Removal of old logs and run folders | Not in M2. The report says so | Isolation 23 |
| G11: policy of a child run | The newest commit of the target branch | M3 |

## Open question for the person: assurance level

**This is not decided. Both plans point here.**

SPEC.md disagrees with itself. The M3 row delivers “the assurance level of each run” and the refusal below the minimum. But ASR-1 to ASR-3 have no milestone, and ASR-2 says that the runtime must refuse a run whose engine has no confirmed level. With the text of today, no run of M2 is possible until this is answered.

| | Contents | Result |
| --- | --- | --- |
| **Recommendation** | The level stays in M3, as in the M3 row. In M2, `RunContext.assurance` is “not calculated”. The status, the replay, and the PR say this. The minimum level of the policy is recorded, but M2 does not apply it, and `harness run` prints this each time. Proposed text for ASR-2: “This requirement applies from M3. In M2, each run must record that its level was not calculated, and must not state a level.” | Less work and no false statement. A repository that needs a minimum level must not use M2 |
| Alternative | Move the calculation into M2. The function `assuranceLevel` exists. The capability tests of the own loop and the status of the five controls of ASR-10 must then be complete in M2 | The policy minimum has an effect immediately, but M2 gets work of M3 before its acceptance test |

**Fields and types, after the answer of the person**

| | Recommendation | Alternative |
| --- | --- | --- |
| Type `RunAssurance` in `contracts` (S3) | `{ status: "not-calculated" }` | `{ status: "confirmed"; level: AssuranceLevel; capabilities: EngineCapabilities }` |
| Record in the log | `config.recorded.assurance` | The same field |
| `RunContext.assurance` | Changes from `AssuranceLevel` to `RunAssurance` (S4). The type of today permits only A0 to A3, so M2 could not give a true value | The same change |
| `PublicationInput.assurance`, status, replay | Show this value | The same |
| Later | M3 adds `confirmed` with a new event version (DAT-4) | – |

In both cases, a setting of the repository on the Git host is not the control “PR checks” of ASR-10. This control depends on the contract suite of its implementation.

## Docker test before the contracts

The table shows the questions as they were before the test.

This test started containers, so it had its own permission of the person. It uses only temporary folders and an image with a locked digest. It is not production code. The limit is 2 hours. **The test is complete, and [docker-test.md](docker-test.md) has the answers.** S3 and S4 waited for it, because an alternative of I3 (a volume in the place of a mount) also changes how stream A reads the worktree.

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

The result goes into the ADR for I3 and I4 in S1. Linux results come from the CI job later, and a different result there needs a new decision.
