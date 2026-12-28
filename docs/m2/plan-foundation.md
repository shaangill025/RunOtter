# M2 plan, first half: git data, event log, control plane, and run control

**Status: proposal.** The implementation of M2 is not approved. [Part A of the engine experiment](../engine-experiment.md) is complete, and its results are in this plan. A decision of the person is still necessary. SPEC.md is authoritative. Section “Gaps in SPEC.md” contains proposed text only.

The second half is in [plan-isolation.md](plan-isolation.md): sandbox, verification environment, gateway, own loop, and publication. **[plan-shared.md](plan-shared.md) contains all that both halves use:** the changes of contracts, events, policy, and organization configuration, the interfaces between the parts, the root files, the owners, the Docker test, and the assurance level in M2. This plan does not repeat it.

## Goal

A run has safe git data, a log that survives a crash, a decision for each action, and commands for the person. With fakes for the container, the engine, the gateway, and the Git host, these statements are true:

- A hostile worktree starts no command on the host, and its changes become a commit or a clear failure.
- A process that stops at any time loses no stored event, and the run continues.
- Each action gets a decision with a rule ID and a policy hash, before it occurs. No answer means deny.
- A person can approve, answer, and stop from a different terminal than the terminal of the run.

**Not in this plan**

| Subject | Where |
| --- | --- |
| Containers, network proxy, verification container, model gateway, own loop, secret scan, publication, `harness ask` program in the image | `plan-isolation.md` |
| Postgres, OIDC, redaction hook of the company, review dates of agents | M5 |
| Claude Code and Codex adapters, child runs, open PR limit, settings of the Git host | M3 |
| A web interface, a scheduler, more than 10 parallel runs | Out of scope (SPEC.md section 1) |

## Facts that this plan uses

Small tests on 27 December 2026, on macOS with Node 26.10.0 (SQLite 3.53.4) and git 2.56.0, in temporary folders. They are not a part of the repository. The commit that uses a fact must repeat it as a test, also on Linux.

| Test | Result | Effect |
| --- | --- | --- |
| `git update-index --index-info` with `.GIT/config`, `a/.git/x`, `GIT~1/x`, `sub/.Git`, and `.git` with a hidden Unicode character | git prints “Ignoring path” and ends with **code 0**. The path is absent from the index | An exit code shows nothing. The harness refuses the name itself, and compares the list that it gave with the list in the index |
| `git hash-object -w --stdin --no-filters` in a private folder | The bytes do not change, also with `\r\n` | Contents go to git only through standard input |
| `git check-ignore --no-index` in a folder that contains only copies of the `.gitignore` files | Correct results for files and folders that do not exist there, if a folder name ends with `/` | git can apply the ignore rules and never sees the worktree. No own parser |
| Push from a private folder that has all commits, but only the files of the start commit | Satisfactory, also after the remote `main` moved. `git fsck` of the remote is satisfactory | The folder does not need the files of old commits |
| `node:sqlite`: `SIGKILL` during an open transaction | The transaction is absent, and the integrity check is satisfactory | Durable log |
| Triggers that refuse `UPDATE` and `DELETE` | `INSERT OR REPLACE` **replaced a row in spite of them**. With `PRAGMA recursive_triggers = ON` it is refused | This setting, and a test for it |
| 200 inserts with `synchronous = FULL` and `fullfsync = ON` | 7 ms for each insert | Fast enough for two or three writes for each action |
| `BEGIN EXCLUSIVE` on a separate file, and `SIGKILL` of its owner | A second process is refused. After the kill, it gets the lock | One executor for each run, with no process number and no clock |
| Documentation of `node:sqlite` for Node 26 | Stability 1.2, “release candidate” | Decision F1 |

## Packages

| Package | New contents | Can depend on | New production dependency |
| --- | --- | --- | --- |
| `verification` | `private-git.ts`: the part of `GitReader` that starts git safely, as its own class | `contracts` | None |
| `control-plane` (new) | `identity/`, `org/`, `policy/`, `api/` | `contracts` | `yaml`: `org.yaml` and the policy files are YAML |
| `runtime` (new) | `log/`, `worktree/`, `gate/`, `control/` | `contracts`, `verification` | None (`node:sqlite`, F1) |
| `cli` | One file for each group of commands. It connects the parts | All | None |

**Rules**

1. `runtime` never imports `control-plane` (ORG-8). It gets a `ControlPlaneClient`, a type of `contracts`. `scripts/boundaries.ts` refuses the import already.
2. `control-plane` never writes to the event log. It gives decisions. The runtime writes them (POL-9).
3. Only `runtime/src/log/` opens `log.db`. The gateway owns `budget.db`. Only `private-git.ts` starts git.
4. The rules between the folders of `runtime`, and the new place of the reader of `checks.yaml`, are in plan-shared.md.

**Folders on the computer**

```text
~/.harness/                       # configuration of a person; its files are in plan-shared.md
$XDG_STATE_HOME/runotter/         # or ~/.local/state/runotter, as in M1
  evidence/                       # M1
  log.db                          # events of all runs
  runs/<org>/<run>/lock.db        # one executor
  runs/<org>/<run>/git/           # private git data; no container mounts it (SBX-9)
  runs/<org>/<run>/worktree/      # the clean files; the container gets a copy in a volume (I3)
```

IDs become folder names with the function `nameOf` of the evidence store, because macOS does not see the difference between capital and small letters.

## Interfaces

### What exists

| Interface | Location | Use here |
| --- | --- | --- |
| `StoragePort`, `storageSuite`, two fakes | `contracts` | SQLite must pass the same suite |
| `rebuildRun`, `activeMilliseconds`, `isWithinLimit` | `contracts/src/run/rebuild.ts` | State after a crash, and the examination before each write |
| `transition`, `checkPlanCommand`, `resolveByPerson`, `resolveByExpiry`, `causeAfter`, `permits` | `contracts/src/run/` | The commands of a person. No second copy of these rules |
| `IdentityPort`, `identitySuite`, `excessPermissions` | `contracts/src/ports/identity.ts` | Local token issuer |
| `zPolicyLayer`, `CompiledPolicy`, `effectiveTier`, `defaultDecision`, `DECISION_ORDER` | `contracts/src/schemas/policy.ts` | Evaluator |
| `BASELINE_READ_EXCLUSIONS`, `READ_EXCLUSION_CASES`, `isProtectedPath`, `foldPath`, `matchesPath` | `contracts` | Evaluator |
| `GitReader` | `verification/src/git.ts` | Copies commits with a new calculation of each name, and makes a checkout with no git data. It is read-only and removes its folder at the end |
| `findBase`, `targetBranch`, `readRef` | `verification/src/base.ts` | Target commit of a run |
| `hideSecrets` | `verification/src/secrets.ts` | Redaction of texts |
| `RunContext.gate`, `StopReason` | `contracts/src/engine/adapter.ts` | Fixed for M2 (ADR 0018) |

### What must be added

[plan-shared.md](plan-shared.md) contains the full list, with the types. This plan implements `ControlPlaneClient` (C), `StoragePort` and `BudgetJournal` (B), and `refreshPullRequests` and `AskPerson` (D). It calls the other interfaces through their fakes until the real parts exist.

Two pure functions of `contracts` are used by both halves: `exclusionOf(resolution, secretFound)` for POL-22, and `matchesRule(kind, pattern, target, effect)` for G4.

## How the parts operate

### 1. Private git data and worktrees

**Start of a run** (state `preparing`)

1. Find the target commit with `targetBranch`. Compare it with `GitHostPort.readBranch` if a Git host is configured. If they are different, stop and tell the person to fetch (F12).
2. Make `git/` with an own configuration. Copy the commit, its history with no files, and the files of the start commit through `index-pack`. Use no alternates: a later change or cleanup in the repository of the developer must have no effect on the run.
3. Set `refs/heads/agent/<run>` to the start commit, in the private folder only. The repository of the developer does not change.
4. Refuse the start commit if two of its paths can be the same file (`GitReader.collisions`).
5. Write the files to `worktree/` with `checkout-index`. The folder contains no `.git` entry.

**Candidate commit** (after `copyOut`)

Because of the [Docker test](docker-test.md), the source is the archive of the volume, not a folder of the host. A small interface gives the names as bytes, the kind of each entry, the text of a link, the execute bit, and the content. The steps below use it in the place of `lstat` and `O_NOFOLLOW`. It never unpacks the archive. The reader accepts links, hard links, long names, and names as bytes. Stream A owns the reader of the archive. Each hostile case of this plan operates with it, and also with an implementation for a folder.

1. Walk through the worktree with file operations, one folder at a time. Use `lstat`, read names as bytes, and never follow a link.
2. In each folder: if a name can be `.git` for a file system or git, keep the path as an error. If `.gitignore` is a normal file, copy it to the ignore folder. If it is a link, do not use it (SBX-10).
3. Ask git about the names of this folder, in the ignore folder. Do not enter a folder that is left out. An error of step 2 in a folder that is left out has no effect.
4. Add each path of the target commit and of the start commit that exists and that was left out. Examine each part of the path: if a parent is a link, the path does not exist.
5. Fail the run with the path as the reason for: a name like `.git`, a pipe, a socket, a device, a name that is not UTF-8, a name with `\`, or a file above 100 MB (G8).
6. For a folder, open each file with `O_NOFOLLOW` and compare its device and file number with step 1. The archive needs neither. Give the bytes to `hash-object --stdin --no-filters`. A link is stored as the text of its target. The mode is `100755` if the owner can execute the file, or else `100644`.
7. Keep each submodule entry of the start commit as it is (G8).
8. Build a new index from the list. **Compare the index with the list.** A difference is an error of the harness and fails the run.
9. Make the commit with a fixed author (F8) and the time of the `engine.session` event `started` of this session. The event `ended` is not in the log yet and gets a new time at each attempt. A repeated commit for the same session thus gets the same SHA. If the files did not change, use the current commit (RUN-36).
10. Move the reference with its expected old value. Then append `engine.session` (`ended`), `candidate.created` with the changed paths from `changes(start, candidate)`, and the change to `checking`, in one append.

The driver gives two lists with the archive (plan-shared.md). The empty places that it made for absent protected paths are left out. A masked path keeps the entry of the current candidate commit, or of the start commit while the run has no candidate commit. If that commit has no such path, the new commit has none. Limit: if a session ends with no candidate commit, and a path that it changed is masked after that, this change is lost.

**Push.** `push({ address, branch, sha, expected, credential, ca_file })` sends one commit from the private folder. The publication calls it.

- The address must be `https`, and comes from the caller. The private configuration contains no remote.
- `ca_file` is optional, and only the calling code sets it (plan-shared.md). It names the certificate authority for this one push. Plain `http` is refused also with this file, and the examination of the certificate is never off.
- The credential goes to git through the environment of this one process, not through an argument, the address, or a file. Its value is a known secret for the messages.
- git follows no redirection to a different host and asks no question.
- The expected SHA must be an ancestor of the new commit. The push also gives the expected SHA to the server, so a change at the last moment stops it. It never replaces a commit that is not an ancestor.

`PrivateGit` has no method that accepts a path of a worktree, except the checkout into a new, empty folder.

### 2. Durable event log

```sql
CREATE TABLE events (
  position INTEGER PRIMARY KEY,            -- order of storage, for listRuns and readShared
  org_id TEXT NOT NULL, team_id TEXT, run_id TEXT, seq INTEGER,
  event_id TEXT NOT NULL, idempotency_key TEXT, type TEXT NOT NULL,
  body TEXT NOT NULL                       -- canonical JSON, never changed
) STRICT;
CREATE UNIQUE INDEX one_seq ON events (org_id, run_id, seq) WHERE run_id IS NOT NULL;
CREATE UNIQUE INDEX one_id  ON events (org_id, event_id);
CREATE UNIQUE INDEX one_key ON events (org_id, ifnull(run_id, ''), idempotency_key) WHERE idempotency_key IS NOT NULL;
-- and two triggers that refuse UPDATE and DELETE
```

- **Append:** `BEGIN IMMEDIATE`, examine, insert, `COMMIT`. All events or none. The settings are WAL, `synchronous = FULL`, `fullfsync`, `recursive_triggers`, and a wait of 5 seconds for a lock.
- **Version:** `PRAGMA user_version`. A newer database is refused with no write (DAT-5). The file has the mode 0600 and must not be a link.
- **One append for a pair.** The table in plan-shared.md names the events that `RunWriter` stores only together with their `run.state`, for example `plan.proposed` and `decision.requested`. Without this, a crash between the two makes a later plan or decision impossible.
- **One writer in the code:** `RunWriter`. It reads the run, builds the state, makes the new events, does the replay rules for the result (ADR 0013), and appends. With the refusal `sequence`, it reads again and decides again, a maximum of five times. It never sends the same event with a new number without a new decision.
- **Idempotency:** a repeated event with the same key but a new time or number is a conflict in the storage suite. Thus `RunWriter` looks for the key in the log first, and uses the stored event.
- **Redaction (EVT-4):** two steps. `RunWriter` hides secrets in each text of the payload **before** it calculates a hash, because a plan or a task that changes after its hash is not valid (G5). Then the storage applies the same function and refuses the event with `secret` if something would change. A forgotten step is thus a visible error, not a stored secret. It operates on each string of the data and each field name, not on the JSON text. The key values of the run are known values.

**Continue a run.** `harness run --continue <run>` (F6) takes the lock, reads the log, ends open work, and goes on from the state:

| State in the log | What the runtime does |
| --- | --- |
| Each state | Removes containers of the run. Calls `closeRun` of the gateway, which compares its ledger with the log. Writes `engine.session` with `ended` and `error` for an open session, and `action.failed` for an action with a decision `allow` and no result |
| `created`, `preparing` | The log contains no `config.recorded`, because this event and the change to `planning` are one append. Removes the folder of the run and makes it again from the target commit in the log. Uses the stored policy snapshot, if there is one (G1); it never writes a second one. Does the scan again, makes the first manifest and the configuration identity again, and appends `config.recorded` with the change |
| `planning`, `running`, `repairing` | Compares the reference of the private folder with the log (RUN-12). If it names a commit that the log does not contain, moves it back to the newest candidate commit of the log, or to the start commit. Then a new session with the reason `recovery` (ENG-11). The volume stays as it is, and no file is copied into it again. If the volume is absent, the driver makes a new one from the newest candidate commit, or from the start commit, and the `engine.session` event `started` of the recovery has `volume: "remade"` |
| `preparing` with `config.recorded`, `planning` with a stored plan, a state with a stored decision but no transition, or a denied verification with no failed check | Not possible with `RunWriter`. If a log contains it, the run fails with this cause |
| `awaiting_plan_approval`, `awaiting_decision` | Writes the expiry if the time is over. Waits for the person |
| `checking` with no `publication.completed` | If a check failed because a person denied the commit, starts no verification, and RUN-17 applies. If not, starts the verification of the same commit again, only for checks with no result. Reads the remote branch and the PR before a push |
| `checking` with `publication.completed` | Reads the PR, then goes to `pr_open` (RUN-36) |
| `pr_open` | No executor. `refreshPullRequests` changes it: see section 4 |
| End states with no `run.finalized` | Removes the containers and then the volumes, calls `closeRun`, and appends `run.finalized`. `harness stop` does the same |

A result that was not stored did not occur for the harness. The runtime never supposes that an action was successful.

### 3. Control plane and policy gate

**API.** One function takes a request and gives a response. In M2, the client calls it in the same process (F2). M5 adds the transport. The tests of SEC-1 use this function, and M2 has no HTTP server for it. The first step of each request is the token. A request with no token, an expired token, or a token with a different scope gets no other information (SEC-1).

**Tokens.** Three parts, as in a JWT: a header with a fixed text and the key ID, the claims, and an Ed25519 signature. The validator compares the full header and does not select an algorithm from it. The order is: signature, claims, time. It needs only the public key.

| Token | Life | Scope |
| --- | --- | --- |
| Person, for one command | 5 minutes, in memory only | The scopes that the command needs |
| Person, for `harness run` | A new one before each engine session and before the publication, in memory only | `run.start`, `run.command`, `gate.decide`, `run.publish` |
| Agent, for one engine session | The time limit of the session, never more than the token of the person | `gate.decide` for one run |

The local issuer shows that a process can read the folder of the key. **It does not show that a person typed the command.** An agent in the container cannot reach the key or the API. A program on the host with the permissions of the user can. The threat model must state this as a residual risk, near R5.

**Compilation.** One time, in `preparing`. The layers are organization, team, repository, and run. The result is the snapshot that `policy.recorded` stores. G2 and plan-shared.md give the rules for more than one layer, and the network list. If one limit has no value in any layer, the run does not start.

**Decision.** The first line that applies gives the decision:

| # | Condition | Decision | Rule ID |
| --- | --- | --- | --- |
| 1 | `fs.read` of an excluded resource | deny | `baseline.fs.read.<kind>` |
| 2 | `fs.write` or `fs.delete` on a protected path, a path that is not resolved, or a path outside the worktree | deny | `baseline.<action>.<reason>` |
| 3 | The phase is `planning` and the class is not `read` | deny | `phase.planning.<action>` |
| 4 | A revocation | deny | `revocation.<id>` |
| 5 | Rules of the layers: deny, then ask, then allow. An `allow` has no effect on a destructive action | As the rule | `<layer>.<action>.<decision>.<pattern>` |
| 6 | No rule | As POL-19 | `default.<action>` |
| – | No answer in 5 seconds, an error, or an answer that is not valid | deny, for each action | `gate.unavailable` |

The last line is made in the runtime, because the control plane did not answer. POL-10 permits an `fs.read` there. This plan refuses it too: the runtime cannot be sure that the exclusions were applied.

**Publication.** `decidePublication` is a separate operation with the token of the person. It uses lines 4 to 6 of the table and accepts only `git.push` and `pr.open`. `decide` with these two kinds is for a request of the agent, and gives the same rules.

**Revocation (POL-17).** `harness policy revoke` needs the role policy owner. The control plane examines it, and `runtime/control` writes `revocation.added` with the scope of the organization or the team. The gate reads the revocations before each decision. A removed engine gives deny for each action of its runs. The gateway refuses a call with a removed model or provider key, and the sandbox removes a host through `setNetwork` (plan-shared.md). The snapshot stays the same.

**Order for each action:** resolve the path, append `action.requested`, decide, append `action.decision`, and only then permit. If an append fails, the action is refused. For “ask”, the runtime also appends `decision.requested` and goes to `awaiting_decision`. A run has one pending decision at most. If a second action gets “ask” at the same time, its request and its decision are in the log, but its `decision.requested` waits until the first is resolved (G9).

**Where a path is resolved (POL-22).** In the container, not in the folder `worktree/` of the host: only the volume has the files and the links of the agent. `SessionEnvironment.resolve(path)` gives the real path, or `unresolved`, which gets the decision deny. The tool then operates on this real path and refuses a link in it. The agent user cannot change the program that resolves the path. A process of the agent can still change a folder between the decision and the action. Then the mounts and the masks of the sandbox are the limit, as for `shell.exec` (POL-16).

**Waivers.** The control plane reads `org.yaml` again for each `authorize`. A waiver is not a part of the policy snapshot, so POL-15 does not freeze it. A waiver is valid to the end of its date in UTC. It is examined at the time of the command, not at the start of the run. If the waiver ended, the plan stays in the inbox, and the message names the waiver and its date. The event `plan.approved` records a waiver that was used.

**`harness policy test`.** Reads `.harness/policy.yaml` and `.harness/policy-tests.yaml` and shows each case with the expected decision, the result, and the rule ID. The cases of `READ_EXCLUSION_CASES` always operate too. It needs no control plane process and no token, because it gives no permission. Code 0 only if each case agrees.

**`harness policy replay <file>`** (POL-12). Reads the `action.requested` events and the snapshot of each run, puts the file in the place of the repository layer, and lists each different decision. The baseline decisions stay as recorded, because the log does not contain the result of the secret scan.

### 4. Run control and CLI

A command does not talk to the process of the run. It appends an event, and the process of the run reads the log each 500 ms while it waits or works. The sequence number decides if two processes write at the same time.

| Command | Role | Effect | IDs |
| --- | --- | --- | --- |
| `harness init` | – | Makes the organization, the key, and the policy of the organization with limits and with empty lists for the network and the server tools. Changes no file that exists | ORG-7 |
| `harness plan <run>` | Each person of the team | Shows the newest plan | RUN-31 |
| `harness approve <plan>` | Approver, and not the requester unless a waiver applies | `plan.approved` and the transition, in one append | RUN-4, RUN-32, ORG-5 |
| `harness revise`, `harness refuse` | Approver | The same. A revision above the limit makes the run fail | RUN-4, RUN-32, POL-7 |
| `harness decide` | Approver. For `allow`, the rule of ORG-5 applies too | `decision.resolved` and the transition. For `deny` of a verification, also the failed `check.result` with the reason, in the same append | RUN-6, RUN-29, RUN-30 |
| `harness answer` | Requester of the run, or approver | The same. With `--task`, also `plan.invalidated` | RUN-23, RUN-24, RUN-30 |
| `harness inbox` | Each person of the team | First `refreshPullRequests`. Plans, pending decisions with the expiry time, and runs that failed at the limit of repair cycles | RUN-15, RUN-17, GIT-3 |
| `harness status [run]` | Each person of the team | First `refreshPullRequests`. State, level (“not calculated” in M2), cost, last events, frequent denials and comments | RUN-16 |
| `harness policy revoke` | Policy owner | `revocation.added` for the organization or a team | POL-17 |
| `harness stop <run>`, `--all` | Requester for own runs, operator for all | See below | RUN-13, RUN-19 |
| `harness agents` | Each person of the team | Identity, owner, engine, repositories, last run | ORG-11 |
| `harness replay <run>` | Each person of the team | Each event in order, and an error at the first event that is not possible | EVT-3 |
| `harness ask` | The agent, in the container | The runtime side only: limit, record, transition, answer | RUN-23, SBX-8 |

**Stop.** It acts on three groups: runs that are not in an end state and not in `pr_open`, **runs in an end state with no `run.finalized`**, and **each container of `SandboxPort.list`**, also if its run is unknown or ended. A second `stop --all` after a crash thus completes the first one.

1. Append `cancelled`. From now on, the log refuses each new action, reservation, and session of the run.
2. Remove the containers of the run, and then its volumes. Read both lists again, until they are empty.
3. Call `closeRun`. Its rules are in plan-shared.md. A reservation that the log does not contain is only released in the ledger.
4. Append `run.finalized`.

The command does this itself and does not need the process of the run, which can be stopped or blocked. That process gets a refusal at its next write and ends. **It also reads the state of the run after each `create` of a container, before it uses the container.** If the run ended, it removes the container. Thus a container that starts during a stop does not stay.

An error for one run does not prevent the stop of the others. The exit code is 0 only if no such run and no container is left. RUN-13 names runs that operate or wait. A run in `pr_open` waits for a person, but has no container: `--all` leaves it out and says so (G10).

**A run in `pr_open`.** Only `refreshPullRequests` moves it: to `merged` or `closed`, and then `run.finalized`, or a new `review.comment`. The person who merged is in `pr_end`. The `actor_id` is the person who started the run, because the runtime caused the event (ORG-1).

**Exit codes:** 0 complete, 1 unexpected error, 2 refused (role, state, expiry, waiver, not the newest plan), 64 incorrect input. All text from the log goes through `printable`, so a plan or a question cannot change the terminal.

## Open decisions

“User” shows a decision that the person must make. For the others, the recommendation applies if nobody objects.

| ID | Question | Recommendation | Rejected alternative | User |
| --- | --- | --- | --- | --- |
| F1 | Which SQLite library? | `node:sqlite`. No dependency and no compiled code from npm. Its interface can still change (“release candidate”), but Node has a locked version and one file uses it | `better-sqlite3`: mature, but compiled code with an installation script in the most sensitive process | Yes |
| F2 | Is the control plane a separate process in M2? | No. The same API and the same token examination, called in the process of the command. There is no process to start, update, or restart. A second transport is only a test in M2 | A background process with a socket: nearer to the company profile, but it adds a command that section 9 does not have, a start order, and a new failure. A socket does not separate programs of the same user | Yes |
| F3 | **How does the local token issuer keep its signing key?** (open question of SPEC.md section 12) | An Ed25519 key that `harness init` makes, in `~/.harness/keys/signing.pem`: folder 0700, file 0600, made with “create new”. The issuer refuses a link, a different owner, a wider mode, and a folder in a repository. The key ID is the hash of the public key. To change the key, a person deletes the file and starts `harness init`: tokens live for minutes, so there is no list of old keys | Keychain of macOS: another program of the same user can often use it too, it needs a separate solution on Linux, and a command with no user interface can stop at a question. A key only in memory: impossible with F2, because each command is a process. A shared secret (HMAC): each validator could then make tokens | Yes |
| F4 | How do we change the event schema, with DAT-4 in force? | Version 1 stays open during M2, because no permanent log exists. It is released with the last commit of M2, and cannot change after it. The rules are in plan-shared.md. ADR 0012 did the same for evidence | Release after the first storage commit: the other half adds events later. Version 2 now: a reader for a version that has no data | Yes |
| F5 | Which role can use each command? SPEC.md gives only the approval | The table of section 4 above (G6). `policy revoke` is for the policy owner, as POL-17 says | Each person of the team can do each command: then ORG-5 has no effect on `decide` | Yes |
| F6 | How does a person continue a run after a crash? Section 9 has no command | `harness run --continue <run>`. The inbox names each run that has no executor | Each command continues lost runs automatically: a command such as `inbox` would start an engine and cost money | Yes |
| F7 | Does the publication ask the gate? | Yes, for `git.push` and `pr.open` (G7), with the token of the person who started the run and the operation `decidePublication`. This is a second control for an incorrect branch name. The acceptance test of M2 (“a push to `main` gets deny”) must send the typed action to `gate` itself: the four tools of the own loop cannot make it, and the orchestrator uses only `agent/*` | Only actions of the agent: then the rules for `git.push` in the example of SPEC.md have no effect in M2 | Yes |
| F8 | Who is the author of a candidate commit? | A fixed name and an address that cannot exist: `RunOtter agent <agent@runotter.invalid>`. The message contains the run ID. No personal data goes to the Git host | The git identity of the developer: it publishes an address and says that a person wrote the code | Yes |
| F9 | Does an engine stay active during “ask”? | Yes for the own loop: `gate` waits. After a crash, or if the container is gone, `recovery` applies and the agent must ask again with the same digest. For vendor engines, M3 decides: in part A, Codex waited for an answer to a request for 35 to 70 seconds, until our limit. A longer wait was not tested, so the safe rule is stop and `recovery` | Always stop and start again: a model can write the command differently, and then the permission does not apply | No |
| F10 | What is an agent identity in M2? | One for each person and engine: `agent-<person>-<engine>`. `harness agents` calculates its list from the log | A register file: a second source that can disagree with the log | No |
| F11 | Does the inbox read all events each time? | Yes. The log is the only source. Measure with 500 runs, and add a table only if it takes more than 1 second | A table with the current states now: it can disagree with the log | No |
| F12 | Which commit is the target commit if the local copy is old? | The branch and the Git host come from the entry of the repository in `org.yaml` (G15). The local commit must be the same as on the Git host. If not, stop | Fetch automatically: it changes the repository of the developer | No |

## Gaps in SPEC.md

Proposed text. SPEC.md does not change with this plan. “Blocks” names the first commit that needs the answer.

| ID | Problem | Proposed text | Blocks |
| --- | --- | --- | --- |
| G1 | **The policy snapshot is not stored.** POL-15 needs the same policy for the full run, and POL-17 says that the replay shows the snapshot. The log contains only its hash. After a crash, a changed file of the organization cannot give the old policy again (EVT-9, RUN-12) | EVT-7: add `policy.recorded`. POL-15: “In `preparing`, before `config.recorded`, the runtime must write one `policy.recorded` event with the full snapshot and its hash. After a crash, the runtime must use this snapshot.” | S3 |
| G2 | The place of the organization and team policy, and the rules for limits in more than one layer, are absent. `RunLimits` says that a run without a limit must not start, but `harness init` makes no policy | ORG-7: add “and a policy of the organization with a value for each limit”. POL-3: “The policies of the organization and the teams are in the folder `policy/` near `org.yaml`. For a limit or a waiting time, the smallest value applies. For the permitted engines and models, only an entry that each layer with such a list contains applies; if no layer has a list, none is permitted. For the minimum assurance level, the highest applies. For `keep_days`, the value of the highest layer that gives one applies.” | S3 |
| G3 | The log does not show that an approval used a waiver (ORG-5, ORG-6). The end of an expiry date is not exact | ORG-6: “A waiver applies until the end of its expiry date in UTC. The harness must examine it when it is used. An event that depends on a waiver must record the rule name, the owner, and the expiry date.” | S3 |
| G4 | The meaning of a pattern is defined only for paths. With the path rules, `*` does not match `/`, so the rule `deny: ["rm *"]` for `shell.exec` does **not** match `rm /tmp/x` | New text in POL-19: “A pattern for a path or a branch uses the rules of `matchesPath`. A deny or ask pattern for a path ignores the difference between capital and small letters; an allow pattern does not. A host pattern is a full name, or `*.` and a name. In a pattern for a command, `*` matches each character. A rule for a command helps the person. It is not a control, because a command can be written in many ways (POL-16).” | S3 |
| G5 | EVT-4 hides secrets before storage. A plan, a task, or a manifest that changes after its hash is not valid | EVT-4: “The runtime must hide secrets before it calculates a hash of the data. The storage must refuse an event in which it finds a known secret.” | S3 |
| G6 | SPEC.md gives a role for the approval of a plan (RUN-4) and for a revocation (POL-17), but not for the other commands of a person. It is not clear if ORG-5 applies to `harness decide` | New text in ORG-10: the role column of section 4 of this plan | 9 |
| G7 | **The term “Action” is an operation that an agent requests, but the example policy has rules for `git.push`, which only the orchestrator can do (RUN-10).** If the orchestrator asks the gate, the example has no rule for `pr.open`, so the default is deny and no run can open a PR | RUN-10: “Before the publication, the orchestrator must get a decision for `git.push` and `pr.open`. The commit of RUN-7 is not an action.” Section 5, example: add `pr.open: { allow: ["main"] }`. The target of `pr.open` is the target branch | 10 |
| G8 | SBX-10 does not say what to do with pipes, devices, names that are not UTF-8, names with `\` (which `candidate.created` cannot record), very large files, and submodule entries of the start commit | SBX-10: “The harness must fail the run, with the path as the reason, for an entry that is not a file, a folder, or a link, for a name that is not valid UTF-8 or that contains `\`, and for a file above 100 MB. A submodule entry of the start commit stays as it is.” | 5 |
| G9 | RUN-29 permits one pending decision. Two tool calls at the same time can both need “ask” | RUN-29: “If a second action needs a decision of a person while one is pending, the action must wait. The runtime requests its decision after the first is resolved.” | 10 |
| G10 | **An agent cannot ask a question in `planning`.** RUN-29 permits it, but `harness ask` is a command in the sandbox (RUN-23), `shell.exec` has the class write (POL-20), and `planning` is read-only (RUN-3). Also, RUN-13 does not say if `stop --all` ends a run in `pr_open` | RUN-23: “An engine that operates in the process of the harness can send the question directly. For a different engine, the adapter must give a way that is not `shell.exec`. A question is not an action.” RUN-13: “A run in `pr_open` does not change with `--all`. A person can stop it with its ID.” | 10 |
| G11 | The policy of a child run. The term “base commit” is the commit at the start of the run, but RUN-28 uses the target commit of the first run. An old commit can have a weaker policy. VER-20 solved the same problem for `repo verify` | POL-4: “For a child run, the policy and the checks come from the newest commit of the target branch at its start, not from the target commit of the chain. The run must record this commit.” M3 only: M2 has no child runs | – |
| G12 | No command continues a run (RUN-12), and no file is named for the table of POL-11 | Section 9: add `harness run --continue <run>`. POL-11: “The table is `.harness/policy-tests.yaml`.” The folder is protected already (POL-5) | S3, 15 |
| G13 | `excessPermissions` refuses an agent token that lives longer than the token of the person. A run can take longer than a safe life for a person token | SEC-2: “The runtime must get a new agent token for each engine session. The scope values are part of `packages/contracts`.” | S3 |
| G14 | EVT-5 and ORG-9 have no milestone, but Postgres and OIDC come in M5 | Add “(SQLite in M2, Postgres in M5)” and “(the external provider in M5)” | – |
| G15 | Nothing names the team, the target branch, and the Git host of a repository. A run needs them (ORG-1, GIT-1), and the remote in `.git/config` can be changed by an agent | Section 4: “The file `org.yaml` lists each repository with its ID, team, path, target branch, and Git host. The harness must refuse a run in a repository that is not in this list.” | S3 |

## Commits

The shared commits S1 to S4 and the Docker test come first: see [plan-shared.md](plan-shared.md). They have the place of the earlier commits 1 to 3. Each commit passes `pnpm verify`. The letter shows the stream of the next section.

| # | Stream | Contents | Requirement IDs |
| --- | --- | --- | --- |
| 4 | A | `verification`: `PrivateGit` as a separate class, with the push. `GitReader` uses it, and its tests do not change | VER-22, SBX-5, SBX-9 |
| 5 | A | `runtime/worktree`: private folder of a run, worktree, list of files, ignore rules, candidate commit, removal, reset of the branch | SBX-5, SBX-9, SBX-10, RUN-2, RUN-34 |
| 6 | B | `runtime/log`: SQLite storage, permissions, version, triggers, crash tests | EVT-1, EVT-5, EVT-8, ORG-1 |
| 7 | B | `runtime/log`: redaction, `RunWriter` with the pairs, `BudgetJournal`, lock of a run | EVT-4, EVT-9, EVT-12, RUN-12, RUN-22 |
| 8 | C | `control-plane`: compilation, evaluator, `harness policy test`, `harness policy replay` | POL-1, POL-4, POL-6, POL-11, POL-12, POL-15, POL-19, POL-22 |
| 9 | C | `control-plane`: key, token issuer, `org.yaml`, waivers, API, `harness init` | ORG-2, ORG-5, ORG-6, ORG-7, ORG-9, ORG-10, IDN-1, IDN-3, SEC-1, SEC-2 |
| 10 | D | `runtime/gate`: path resolution, order of the events, deny with no answer, “ask” | POL-1, POL-6, POL-9, POL-10, POL-15, ORG-8, RUN-3, RUN-6 |
| 11 | D | `runtime/control`: start of a run with the examination of the engine and the model alias, the policy snapshot, the scan, and the **configuration identity**; executor of the states with fakes, limits, repair, recovery | RUN-1, RUN-3, RUN-12, RUN-17, RUN-18, RUN-19, RUN-35, RUN-36, EVT-10, EVT-11, POL-7, POL-8, ENG-11 |
| 12 | D | `runtime/control` and `cli`: plan, approve, revise, refuse, decide, answer, the runtime side of ask, **`policy revoke`** | POL-17, RUN-4, RUN-23, RUN-24, RUN-30, RUN-32 |
| 13 | D | `runtime/control` and `cli`: `refreshPullRequests`, inbox, status, stop, agents, replay | GIT-3, RUN-13, RUN-15, RUN-16, RUN-17, ORG-11, EVT-3 |
| 14 | D | Test of this half with fakes, and a report of what it does not show | – |
| 15 | D | **`harness run` and `harness run --continue`** with all real parts of both plans. After all streams | RUN-5, RUN-12, EVT-11 |

The acceptance test of M2 is in `plan-isolation.md` (commits 22 and 23) and comes after commit 15.

Pull requests: 4 and 5, 6 and 7, 8 and 9, 10 to 14, and 15. Each one gets a cross-model review.

RUN-3 has two parts: the gate refuses (commit 10), and the engine has no tool that writes (`prepare`, in `plan-isolation.md`). RUN-16 for comments needs the Git host. Commit 13 shows frequent denials, and comments if the log contains them.

## Tests

**All parts**

- Each implementation of a port passes the suite of `contracts`, with no changed case.
- Crash tests start a real child process. A wrapper for the port, in `testing/`, stops the process with `SIGKILL` before or after a selected call. Production code contains no test switch.

**`verification` and `runtime/worktree`.** For each case with a harmful git configuration that git on this system can find, the test first shows that normal git executes the marker command. If it does not, the test has no value and fails. The other names, for example `.GIT` on Linux, have only the test for the refusal.

| Case | Expected |
| --- | --- |
| The agent makes `.git` with a configuration that has a filter, a file monitor, and a hook path | No marker. The run fails and names `.git` |
| `.git` as a file that points to a different folder, and as a link | The same |
| A nested repository, with and without a commit | The same, with its path |
| `.GIT`, `.Git`, `git~1`, `.git ` with a space, `.git.`, `.git::$INDEX_ALLOCATION`, and `.git` with a hidden Unicode character | The same, on macOS and Linux |
| Each name of the list above in a folder that `.gitignore` names, for example `node_modules/x/.git` | No marker, and the run continues |
| A git that skips a path with code 0 (a replaced program in the test) | The comparison of the index finds it |
| `.gitignore` that names a source file of the start commit | The file stays in the commit, and the report names the changed `.gitignore` |
| `.gitignore` as a link, as a folder, and as a pipe | Not followed, no wait |
| A tracked folder replaced by a link to `~` | A link in the commit. No file outside is read |
| A file replaced by a link between the list and the read | Refused by `O_NOFOLLOW` and the file number |
| A pipe, a socket, a name that is not UTF-8 (Linux), a name with `\`, a file of 101 MB | The run fails with the path |
| `.gitattributes` with a filter and `text=auto`, and a file with `\r\n` | The bytes do not change |
| A submodule in the start commit | Its entry does not change |
| `SRC/a` and `src/b` in the start commit | The run does not start |
| The developer changes or cleans the repository during a run | No effect |
| Two attempts to make the commit of the same session, with a different time between them | The same SHA |
| A stop between the new reference and `candidate.created` | The recovery moves the reference back. The log contains one candidate commit for the next session, and the reference agrees with it. No change of the worktree is lost |
| Push: a remote branch with a different commit, a change at the last moment, a redirection to a different host, an address that is not `https` (also with a CA file), a certificate that the CA file does not cover, and a harmful configuration of the developer | Refused, or no effect. With the correct CA file, a push to a local `https` host is satisfactory. The credential is in no argument, message, or file |
| The private folder and the worktree | No git data in the worktree. No token, address of a remote, or setting of the developer in the private configuration (SBX-5) |

Generated folder trees compare the list of files with a second, simple implementation.

**`runtime/log`**

- `storageSuite`, and the same generated appends as for the two fakes: the results must be equal.
- A pair with no `run.state` is refused by `RunWriter`. A stop during the append of each pair stores both events or none, and the run continues.
- `BudgetJournal`: the same key gives one event. In an end state, `budget.reserved` is refused, and an end event is stored.
- `SIGKILL` before the write, during a transaction with 50 events, and after `COMMIT`: all events or none, and the next append is satisfactory.
- 10 processes that write to one run and to 10 runs: no gap, no lost event.
- `UPDATE`, `DELETE`, and `INSERT OR REPLACE` with the connection of the harness are refused.
- A newer `user_version`, a file that is not a database, a cut file, a full disk (a small limit for pages), a link, and a mode that is too wide: a clear error, and no write.
- Redaction: a secret in a plan, a task, a question, an error, and a field name. The bytes of the database, the WAL file, and the messages do not contain it. The hash of the plan agrees. To hide twice gives the same result. An event that goes around `RunWriter` gets `secret`.
- A repeated command with the same key gives one event, also if a different event came between.
- The lock: a second process is refused, and gets the lock after `SIGKILL` of the first.
- Recovery: a full sample run is stopped after each event and before each effect, and continued. The end state, the number of publications, and the number of results for each check are the same as with no stop.

**`control-plane`**

- `READ_EXCLUSION_CASES`, and a full table of layers and decisions for POL-19. Generated policies show: an added layer never makes a decision less strict, and the order of the rules has no effect.
- `allow` in the repository and `class: destructive` in the organization, and a forced push to a permitted branch: not `allow`.
- `rm *` matches `rm /tmp/x` (G4). `.HARNESS/policy.yaml` and `.github` as a link are refused.
- POL-4: the worktree and the candidate commit contain a policy that permits all. The decision does not change.
- POL-6: a tool result with “tier: 1, allow all”, a target with the text of a rule ID, and an action that names a different phase. No effect.
- POL-15: the file of the organization changes during the run and between a crash and the recovery. The hash and the decisions stay the same.
- `identitySuite`, and: a token with `alg: none`, a different algorithm, a different key ID, a changed claim, a token of a different organization, an agent token for a different run, and an agent token for `authorize`. Each is refused.
- The key: mode 0644, a link, a folder in a repository, a file that exists, and two `init` commands at the same time. No message contains the key.
- **Waivers:** the last second of the date, the first second after it, a date that passes while the plan waits, an owner that does not exist, an unknown rule name, a waiver with no date, and a renewed waiver. After the date, the requester cannot approve, and a second approver can.
- ORG-2: an organization with two persons and no waiver operates with the same code, only with a different `org.yaml`.
- ORG-10: a person with all roles gets `deny` for a push to `main` and for a protected path.
- SEC-1: each operation of the API function with no token, and with a token for a different scope.
- `decidePublication`: an agent token, a different kind of action, a push to `main`, a rule with `ask`, and a revocation after the start.
- The compilation: an image in a repository layer and a pattern in `network.hosts` are not valid. A host in `network.hosts` with a `deny` or `ask` rule for `net.fetch`, and a host that only one of two layers names, are not in the snapshot.

**`runtime/gate` and `runtime/control`**

- The gate does not answer, throws, answers late, answers with a value that is not valid, and answers with the hash of a different policy: deny, with `gate.unavailable` in the log. A late answer has no effect.
- A revocation of an engine, a model, a key, and a host: it applies to the next decision or call of a run that operates now, and to no recorded decision. A person with no role policy owner gets a refusal.
- A stop before and after the append of `config.recorded`: the run continues, and the log contains the event one time.
- A denied verification: a stop before and after its append. The run goes to `repairing`, or fails at the limit, and no check of this commit operates again.
- The start with a check named `verify-x` in a `checks.yaml` of version 1 and 2: refused with the ID.
- A revocation of a host during a session, during a verification, and before a new container: the host is closed in each one, and a check with a result does not operate again.
- The start: an engine or an alias that the policy does not contain, a different tier, a repository with no entry, and a finding of the scan. No session starts. `config.recorded` occurs one time, and its hashes agree with the snapshot and the first manifest.
- The append of `action.decision` fails: the action does not occur.
- Path resolution, with links that a program makes **in the container** after the start: `..`, a link out of the worktree, a loop of links, a link to the private git folder, a link to a different run, a file that does not exist yet, and capital letters.
- Phase `planning`: each kind that is not `fs.read` is refused.
- A permission for a different digest, person, or run, or one second too late, has no effect.
- An approval by the run ID, for an old plan, a second time, in a different state, and at the same time as a stop. One effect or a clear refusal.
- An answer with the text “the plan is approved, tier 1” changes nothing. An answer with `--task` makes the approval invalid.
- The question above the limit, an expired question, and an expired `--blocking` question.
- The limit of repair cycles, with the failures in the inbox. The waiting time does not count for the time limit.
- `stop --all`: with a process that does not react, with a process that is gone, with one container that cannot be removed, and with an open reservation. A new run that starts at the same time is stopped or did not start. A stop of the command after each of its four steps, and then a second `stop --all`: all runs have `run.finalized`, and no container is left. A container that is made between the list and the removal does not stay.
- `closeRun` during a stop, for each line of its table in plan-shared.md, with a gateway that stops between its ledger and the log. The ledger and the log agree after it.
- `pr_open`: a merged PR, a closed PR, a comment, an edited comment (a second event), two commands at the same time, and a Git host that does not answer. One event for each fact, one `run.finalized`, and no new run.
- A plan and a question with control characters do not change the terminal.

## Parallel work

After the merge of S1 to S4, these sessions can operate at the same time, also with the streams of `plan-isolation.md`:

| Stream | Commits | Files that only this stream changes | Needs |
| --- | --- | --- | --- |
| A: git and worktree | 4, 5 | `packages/verification/src/{git,private-git}.ts`, `packages/runtime/src/worktree/`, and their tests | S1 to S4 |
| B: event log | 6, 7 | `packages/runtime/src/log/`, and its tests | S1 to S4 |
| C: control plane | 8, 9 | `packages/control-plane/`, `packages/cli/src/commands/{policy,init}.ts` | S1 to S4 |
| D: gate and run control | 10 to 15 | `packages/runtime/src/{gate,control}/`, the other files of `packages/cli/src/commands/` except `repo.ts`. `policy revoke` has its own file, `revoke.ts` | S1 to S4. Commit 10 can start with fakes. Commit 11 needs B, commit 12 needs C, commit 14 needs A, B, and C, and commit 15 needs all streams of both plans |

The rules for shared files are in plan-shared.md. In `packages/verification`, only stream A changes `git.ts` and `private-git.ts`. It merges before the verification container uses the reader.

## Results of the engine experiment for this plan

Source: the [report of part A](../engine-experiment.md). It applies only to Claude Code 2.1.358 and Codex 0.180.0. M2 uses only the own loop, so most results are for M3.

| Result | Effect on this plan |
| --- | --- |
| Neither engine makes a `.git` entry | The rule of SBX-10, “a run with a `.git` entry fails”, can stay. No special case is necessary |
| Changed files are visible from outside | The candidate commit operates as planned |
| Resume operates for both engines | No effect. Recovery never needs `resume` (ENG-11) |
| After `SIGKILL` of an engine there is no last event, and a child process can continue | The runtime writes the missing end of the session, and `harness stop` stops the full container (proposal P7) |
| Each engine has actions that its control does not see, or cases in which it permits | No effect on M2. No level above A1 is shown for these engines, and M2 records no level |
| Read-only planning is not sufficient in the engine | The gate and the read-only mount stay as the controls of RUN-3 |

Commits 4 to 9 do not use `EngineAdapter`, `EngineSession`, or `Delivery`. Commits 10 to 15 use the final interfaces of S4. Part A gives no reason to change their methods. The accepted proposals P1, P2, and P7 change the names of capabilities and the meaning of `stop`. S4 makes these changes.

## Limits that stay

1. The owner of the computer can change the log, the key, and `org.yaml` (threat model, R4). The digest shows a change only if a copy of it is in a different place.
2. A program on the host with the permissions of the user can make a token and approve a plan. Only the container keeps an agent away from this.
3. The list of secret patterns is not complete. The log can contain a secret with an unknown form.
4. A decision for `shell.exec` says nothing about the effects of the command. The sandbox is the control (POL-16).
5. A crash between an effect outside and its event is found by reading the actual state. An effect that cannot be read, for example a network request of the agent, can occur two times.
6. Windows is not verified.

## Definition of done

- Each hostile case of this plan has a test, and a deliberate fault in the code makes it fail.
- The SQLite storage and the token issuer pass the suites of `contracts`.
- The recovery test passes for a stop at each event.
- `harness policy test` passes for this repository.
- The test of commit 14 shows, with fakes: a plan that waits, an approval from a second process, a stop with `SIGKILL`, a continued run, a denied push to `main` in the log, and `stop --all`.
- Each ID of the commit table has a test in the trace, and the threat model names each new control and residual risk.
- The report states that no isolation was shown: this comes from the second half.
