# M2 plan, part 2: isolation, verification, gateway, own loop, publication

**Status: proposed. No implementation is approved.** This plan contains no code. It covers the second half of M2. It has the corrections of the cross-model review. The file [plan-foundation.md](plan-foundation.md) covers the first half: private git data, event log, control plane, policy gate, and run control. A person must approve both parts before the work starts. [Part A of the engine experiment](../engine-experiment.md) is complete. Part B, with a real model, comes before M3, and M2 does not wait for it.

Labels: decisions are I1 to I18, gaps are X1 to X17, and needs from the other plan are N1 to N13. "Foundation F6" or "foundation G10" means an ID of the other plan. The file [`plan-shared.md`](plan-shared.md) has the one list of changes for contracts, events, policy, and configuration, and the owner of each work item. If this plan and that file disagree, that file applies.

Marks in this plan:

- **Checked**: read in SPEC.md, in the code, or in official documentation on 2026-12-27.
- **To test**: an assumption. No container was started for this plan. The [Docker test](docker-test.md) answered the questions of the sandbox. No other assumption is tested.

## Goal

A run repairs a known bug in a sample repository and opens a PR with evidence:

- The agent operates in a container that has no credentials, no git data, and no direct network.
- A different, new container examines the candidate commit. The harness records the results from outside this container.
- Each model call has a reservation before it is sent. Parallel calls cannot go above a limit.
- Only the orchestrator, outside the container, pushes the branch and opens the PR.

**Not in this part:** the subjects of the foundation plan (SBX-9, SBX-10, the event log, the gate, the run controller, `harness stop`, `harness inbox`), Claude Code and Codex (M3), child runs (M3), Git host settings (VER-9, M3), the assurance level of a run (M3), containers for drivers with the origin `harness` (VER-13, later), repo map (M4), Postgres and a redaction implementation (M5), context builder (M6), Windows, other model providers, other Git hosts, a Docker replacement, and a container mode for `harness repo verify`.

## Decisions

The approved decisions stay: strict TypeScript, pnpm workspaces, Zod, TypeScript 6.0.3, micro-dollars, RFC 8785, SQLite, and local Docker for the local profile. "User" in the last column means that the person must decide. "Review" means that the technical review can decide.

| ID | Question | Recommendation | Rejected alternative | Who |
| --- | --- | --- | --- | --- |
| I1 | Which container runtime on macOS? | Local Docker, behind `SandboxPort`. All Docker code is in one folder. On a Mac, containers operate in a Linux VM ([Docker][d-mac]). Docker Desktop is free for personal use and for small businesses; a larger company needs a subscription ([license][d-lic]) | **Apple `container`**: one VM for each container, which is a stronger limit, but it needs macOS 26 and Apple silicon, its [command reference][a-ref] shows no process limit (SBX-4), and name lookup between containers is limited. Examine it again after M2. **Docker Sandboxes**: [one microVM for each sandbox][d-sbx], but it brings its own network and credential rules, which would be a second policy system | User confirms |
| I2 | How does the harness control Docker? | The Docker Engine API on the local socket, with `node:http`. The daemon reports the exit code of each command | The `docker` command: some of its own errors use the same exit codes as the command in the container. A client library: a new production dependency | Review |
| I3 | How does the worktree get into the implementation container? | **Changed after the [Docker test](docker-test.md).** A Docker volume with a copy of the files. It respects capital letters. Masked files are not in it, protected paths are read-only mounts of parts of the volume, and the folders above them are mounts too. After the stop, the harness reads an archive and does not unpack it. The diff guard is the second control (M-2) | A bind mount of the worktree: on macOS, `cat .ENV` printed the masked `.env`, and `JENKINSFILE` changed the protected `Jenkinsfile` | Decided by the person ([0018](../adr/0018-decisions-before-m2.md)) |
| I4 | How does the container get network access? | No access by default. A second container, the **sidecar**, has the proxy and the question channel. The agent container is only on an internal network | A proxy on the host: an internal network can still reach host services on its gateway address, unless the network uses the mode `isolated` ([Docker][d-iso]) | Review |
| I5 | Can a container reach a Git host or a package registry? | No container can reach a Git host, also if the policy names it. This includes `setup` of the verification, because it executes code of the candidate. A registry only if the policy names it. A person must know the remaining risk (limit 1) | Permit `github.com`, as in the example of SPEC.md section 5: a list of hosts cannot separate two accounts, so code can push data to an account of an attacker | **User** |
| I6 | Where do the four tools operate? | The loop operates outside the container. All four tools, also read, write, and edit, operate in the container through `SandboxPort.exec` | Read and write on the host: a link that changes between the decision and the operation can lead outside the worktree (T8, T9 of the threat model). The loop in the container: it would need the run key | Review |
| I7 | Open-source gateway or own gateway? | A small own gateway, only for the two formats of GW-4 | **LiteLLM**: its default reservation is [not a hard limit][l-res]. It settles a cancelled request with the input cost and a failed one with zero, but GW-9 needs the full reservation if the cost is not certain. Its [strict mode][l-strict] is better but does not change this rule. It also needs its own database | **User** |
| I8 | What does the gateway receive? | The two native formats on two local HTTP paths. The own loop has the two provider adapters (GW-4). The gateway has the strict request check, the prices, and the usage reader for each format. An M3 engine can then use the same paths | A neutral format in the gateway: M3 engines cannot send it. `docs/architecture.md` places the adapters in the gateway, so that line must change | Review |
| I9 | One process or two for the gateway? | A module in the process of each `harness run`, reached only through HTTP on `127.0.0.1` with a run key. All processes use one ledger file, so the daily limit applies to all runs. This agrees with foundation F2 (no background process) | A separate process now: it needs its own start, stop, and recovery. The agent is in a container in both cases | Review |
| I10 | How is the upper limit of the input calculated (GW-3)? | First call: the bytes of the request plus a fixed addition for each model. Later calls: the input and output tokens that the provider reported for the unchanged start of the conversation, plus the bytes of the new content. Never more than the context window | Only a count endpoint: Anthropic calls its result an [estimate][an-count]. OpenAI describes its [count][oa-count] as exact, but two rules make the gateway more complex | Review |
| I11 | Which day does the daily budget use (POL-7)? | The UTC day of the reservation. The gateway sets it, not the caller | The local time zone: the day changes when the person travels or when the clock changes | **User** |
| I12 | Which aliases can a protected repository use under Canadian data rules? | None, until a qualified person decides. See the next section | Use a US alias with a contract only: this is a legal decision, not a technical one | **User and a qualified person** |
| I13 | Which secret scanner (SEC-6)? | gitleaks, with a locked version and hash, as in CI. If it is absent or different, the run does not start | The 13 patterns of `hideSecrets`: they hide values in output and are not made to find all secrets in files | Review |
| I14 | What can a person do with a false alarm of the scan? | An exception for one fingerprint, in a protected file that comes from the target commit | No exception: RunOtter itself has false secrets in its tests, so it could never use a run. `--force`: it hides a real secret | **User** (new rule) |
| I15 | Which identity opens the PR? | A GitHub fine-grained token for one owner and only the selected repositories, with write access to contents and pull requests ([GitHub][gh-pat]). The person makes it. This token can also push to `main` and merge. Thus the target branch must have protection that also applies to administrators, because by default it [does not][gh-prot]. The person sets this in the sample repository before the supervised test. The harness examines these settings only in M3 (VER-9) | A GitHub App: a better separation of person and agent (GIT-4), but more setup. Examine it for M3, when review comments start child runs | **User** (token and protection) |
| I16 | Where are the provider keys and the git token? | The folder `~/.harness/credentials/` with mode 0700, and files with mode 0600. The rules are the same as for the signing key of foundation F3. The configuration contains only the names | The macOS keychain: a better protection at rest, but a different implementation for Linux. An environment variable: each child process can inherit it | **User** |
| I17 | How is the real acceptance shown? | Two tests. The automatic test uses real containers, a scripted provider, and a local Git host. A supervised test uses one real model and one private sample repository with branch protection (I15), with a limit of 5 USD. The person must examine if their GitHub plan has this protection for a private repository | Only the automatic test: it does not show that a real model can do the task. Only the real test: CI cannot repeat it | **User** (cost, repository) |
| I18 | Where is the reader of `checks.yaml`? `runtime` cannot import `repo-harness` | In `verification`, with its dependency `yaml`. `repo-harness` imports it from there. The change is a part of commit 2 | A second reader in `runtime`: two readers can disagree. A reader in `contracts`: this package must stay without a YAML parser | Review |

### Model aliases and Canadian data rules (I12)

This section gives facts and questions. It is not legal advice. A lawyer or a privacy officer must answer the questions below.

| Provider path | What the documentation says | Data label of the alias |
| --- | --- | --- |
| Anthropic API | Processing location is `global` or `us`. Workspace storage is only `us`. There is [no Canadian option][an-geo] | `global` or `us` |
| OpenAI API, default | Responses are stored for 30 days by default. The request can set `store` to false. Abuse logs can stay up to 30 days ([OpenAI][oa-data]) | `global` |
| OpenAI API, Canada | Storage in Canada is available for permitted customers. [Processing in Canada is not][oa-geo] | `storage-ca`, not `processing-ca` |
| Amazon Bedrock, Canada profile | One profile keeps processing in the two [Canadian Regions for Claude Haiku 5.5][aws-ca]. AWS says that such profiles have a [limited selection of models][aws-lim] | `processing-ca`. **Not in M2**: GW-4 does not schedule other providers |

Rules that this plan proposes:

1. Each alias has one label. The policy of a repository blocks or permits labels through its aliases (GW-6).
2. No direct Anthropic or OpenAI alias gets a label that says "processed in Canada".
3. A repository with protected data has no permitted alias until a qualified person records a decision.
4. The sample repository of M2 contains no personal data and no company data.

Questions for the qualified person:

- **Federal law (PIPEDA).** The guidance of the Privacy Commissioner says that a transfer to a processor in a different country is permitted, but the organization stays responsible and must inform people ([guidance][opc]). Is a source repository with personal data such a transfer, and which contract is necessary?
- **Quebec.** Section 17 of [Act P-39.1][p391] needs a privacy assessment before personal information leaves Quebec ([explanation of the CAI][cai]). Does it apply, and who does the assessment? The site of the Act refuses automatic reading, so that person must read the text.
- **Other rules.** Do health laws, public-sector laws, or customer contracts prohibit a location, a storage time, or a provider?
- Is processing in the United States with storage in Canada sufficient for one of these repositories?

The exact names of model snapshots, prices, and the storage rules must be read again from the documentation on the day of the configuration. This plan does not record prices as facts.

## Packages

The dependency rules of `docs/architecture.md` do not change. The table of `scripts/boundaries.ts` contains these package groups, **but its file search does not support `packages/engines/own-loop`**: it reads `packages/<folder>/package.json` and stops with an error for `packages/engines`. The workspace file, the patterns of vitest and its names for imports, the patterns of eslint, and the root `tsconfig.json` also do not find the nested package. Its tests would not operate, with no message. Commit 2 must correct all of them, and must contain a small test in this package that shows that they are found.

| Package | Can import | Contents of this part | New production dependency |
| --- | --- | --- | --- |
| `contracts` (extended) | None of the other packages | The port changes below, new schemas, contract suites, fakes | None |
| `runtime/src/sandbox/` | `contracts` | Docker control, sidecar control, question channel | None |
| `runtime/src/secret-scan/` | `contracts` | Start of gitleaks, reading of its report, exceptions | None. gitleaks is an external program |
| `runtime/src/publication/` | `contracts`, `verification` | GitHub implementation of `GitHostPort`, PR text, facts of the PR | None (`node:https`, because the CA file applies only to these requests) |
| `runtime/images/` | None | Files of the sandbox image and the sidecar image | None in the packages. The base image has a locked digest |
| `runtime/src/context/` | `contracts`, `verification` | Context manifest and organization repository, for each engine | None |
| `verification/src/checks-file.ts` | `contracts` | Reader of `checks.yaml`, from `repo-harness` (I18) | `yaml`, which `repo-harness` uses now |
| `verification/src/container/` | `contracts` | Verification in a container, red-green proof, repair input. It gets a `SandboxPort` as an argument and does not import `runtime` | None |
| `gateway` | `contracts` | HTTP paths, request check, ledger, prices, usage readers | `node:sqlite` (no package, foundation F1). Only the gateway opens its file `budget.db`. `yaml`, to read `models.yaml` |
| `engines/own-loop` | `contracts` | Loop, two provider adapters, four tools, compaction | None. No SDK of a provider, because its automatic retries can send a call with no reservation |
| `cli` | All | Connects the implementations to the ports | None |

An `engines/own-loop` that needs the gateway gets only `baseUrl` and `runKey`. It gets the sandbox only through a tool port. It must not get a provider key, a git token, or a Docker socket.

## Interfaces that exist, and what must be added

[`plan-shared.md`](plan-shared.md) defines the fields. This section gives only the behavior that this part needs and the reason. All of them are in commit 2, with a contract suite and a fake.

### `SandboxPort`

It has `create`, `exec`, `remove`, and `list`. New: `stop`, `copyIn`, `copyOut`, `setNetwork`, `endProcesses`, and the removal of a volume. `create` refuses a second container for the same run.

| Behavior | Why |
| --- | --- |
| A purpose: implementation or verification. One active container for each run and purpose. A verification container names its candidate commit | VER-1. There is no `driver` purpose in M2: no acceptance condition needs it |
| `create` refuses a protected or masked path with a link in one of its parts | SBX-2, see M-1 |
| `exec` gets standard input as bytes, and gives output as bytes with a size limit and a hash | A file content must not be in an argument. A text can change bytes |
| `exec` gives the start, the duration, and the kind of end from outside. Only a normal end has an exit code | VER-12, X4 |
| `copyIn` operates only before the first start. It stores a link as a link and never follows it | VER-1, SBX-2 |
| `copyOut` operates only after `stop`, and gives an archive as data with limits. The implementation container uses it too (I3). No code unpacks the archive on the host: on macOS, two names can become one file | VER-12, SBX-10 |
| `setNetwork(hosts)`: the new list of permitted hosts. Each name must be in the list of now, so a list can only become smaller. A connection to a removed host closes. An empty list means no network | VER-3, POL-17 |
| `endProcesses` stops all processes of the agent user. If one stays, the container starts again | A process of an earlier command can change the next result |
| Masked paths: the container sees an empty file or folder | POL-22 |
| `remove` stops the full container, not only the first process. It returns after no process can write to the volume. It can be repeated. It does not remove the volume | SBX-10, RUN-13. In part A of the engine experiment, a child process continued after its engine got `SIGKILL` |
| `list` gives only containers of this installation, also after a crash | Recovery |
| An abort signal | RUN-13, RUN-19 |

### `GatewayPort`

It has `openRun`, `reserve`, `close`, `reconcile`, and `openReservations`. The type of `body` in a request is not known, and no operation sends a call.

| Behavior | Why |
| --- | --- |
| Two HTTP paths, and `start` and `stop` of the local server. Only the server calls `reserve` and `close` | GW-1 |
| For each alias: format, address, region, snapshot, context window, addition for the input, maximum output, data label, and prices | GW-3, GW-6, GW-8, GW-11 |
| A journal with `append` **and** a read operation for the budget events of one run | The gateway must not import the event log, but it must compare its ledger with the log after a crash |
| `closeRun`: ends each open reservation of a run. It can be repeated, and a different process can call it with no HTTP server | EVT-10, `harness stop` |
| The gateway sets the day of the daily budget, not the caller | I11 |
| `model.call` contains the counts for each kind of token and the version of the price list | A person must be able to calculate the cost again from the log |

### Other interfaces

| Interface | State | Addition |
| --- | --- | --- |
| `EngineAdapter`, `EngineSession`, `Delivery`, `RunContext` | Fixed for M2 (SPEC.md section 11) | A narrow tool port for the four tools, connected to the sandbox by the CLI |
| Ports for verification, publication, PR facts, and secret scan | Absent | Types and fakes, so that the run controller and these parts can be built separately |
| `Feedback` | Has `failed-check` and `verification-denied` | None for VER-10 |
| `EvidencePort`, `FileEvidenceStore` | Complete for M2 | None. A test must show that no container has a path to the store |
| `GitHostPort` | Complete for GIT-1 and GIT-2 | None. The first real implementation must pass the same suite as the fake |
| `runCommand` (host) | M1 only | Not used for a run |
| `redGreenProves`, `TestEnd` | Exist | The reader of a test report that gives a `TestEnd` |
| `checks.yaml` | Version 1 | Version 2 with `proofs` (X5) |
| `check.result` | Needs an integer exit code, and has no source for a proof | X4, and the source `proof` |
| Event for the secret scan | Absent in EVT-7 and in `events.ts` | `secret.scan` |

**Events with a transition.** The list in `plan-shared.md` shows which events and changes of the state are in one append. This part gives facts and results. The run control writes these pairs.

## Work package 1: sandbox

Requirements: SBX-1 to SBX-8, POL-16, RUN-5.

### Container

1. The image name must contain a digest. The driver refuses a tag. It compares the digest of the local image and records it (SBX-7). It never downloads an image during a run.
2. The container has a read-only root file system, a small temporary folder with a size limit, no capabilities, `no-new-privileges`, the default seccomp profile, a user that is not root, an init process of a different user, and limits for CPU, memory, processes, and time ([options][d-run]). The swap limit is the same as the memory limit.
3. It mounts only the volume with the copy of the worktree (I3). It has no Docker socket, no home folder, and no variable of the host environment (SBX-2).
4. In `planning`, the full volume is mounted read-only (RUN-3). In `running` and `repairing`, a new container gets write access.
5. Each container, network, and volume has labels with the installation ID, the run ID, and the purpose. After a crash, the runtime finds them by label. It removes only objects with its own installation ID.

**M-1, protected paths.** The [Docker test](docker-test.md) changed this part. The driver makes one volume for each run and gives it the files as an archive before the first start. Rules:

- **Names.** The volume respects capital letters, so `.HARNESS` is a different folder and has no effect on `.harness`. If the repository has `.harness` and the agent makes `.HARNESS`, the candidate commit has a name collision, and the run fails. If a new name differs from a protected path only by capital letters, the diff guard fails the run (POL-5).
- **Read-only parts.** Each protected path is a read-only mount of the same part of the volume. Each folder above a protected or masked path that is not itself protected is also a mount, with write access: for example `.github`, or `config` for `config/.env`. If not, the agent can rename this folder and make a new one. The agent cannot rename or delete such a folder. A program that moves a file between two such folders must copy it, as `mv` does.
- **A path that does not exist,** for example `Jenkinsfile`. The driver puts an empty file or folder in the volume and mounts it read-only. It keeps the list of these places in a label of the volume. The agent cannot change them, so the file list of SBX-10 leaves out exactly the paths of this list. If the driver also made a folder above such a place, only this place is left out, and a file that the agent adds to the folder stays in the list.
- **Links.** Docker refuses a part of the volume that is a link to the outside, but it follows a link inside the volume. Thus the driver examines links itself and refuses to start if a protected path, a masked path, or a folder above them is a link in the archive or in the last file list.
- **No folder of the host** is mounted in the container.
- **Life of the volume.** It stays for a repair and for a recovery, with the labels of the run. The runtime removes it after `publication.completed` is in the log, or in an end state. It looks for it again before `run.finalized`, because a crash can come between the two. `harness stop` does the same. A verification never uses this volume.

**M-2, second control.** The diff guard fails each candidate commit that changes a protected path (RUN-8). The checks come from the target commit. Thus a write that goes around the mount cannot change the checks of the run.

**M-3, excluded files.** `bash cat .env` goes around the gate. The driver does not put the content of a path that `BASELINE_READ_EXCLUSIONS` excludes into the volume. It puts an empty file or folder there, as a read-only mount. For these paths, the next candidate commit keeps the entry of the current candidate commit, or of the start commit while the run has no candidate commit. A test must show that a mask never becomes a change or a deletion in the candidate commit.

### Proxy

1. Each run has its own internal network with the gateway mode `isolated`. Only the agent container and the sidecar are on it. The sidecar has a second network only if the list of hosts is not empty.
2. The proxy accepts only `CONNECT` to port 443 for an exact host name. It refuses an IP address, a name with a wildcard, a different port, and plain HTTP.
3. The proxy resolves the name itself. It refuses the request if one of the addresses is private, local, link-local, multicast, or a metadata address, for example `169.254.169.254` or `fd00:ec2::254`. It connects to the address that it examined, so a second DNS answer has no effect.
4. The TLS server name must be the same as the `CONNECT` host. A connection with no server name, or with an encrypted name that hides it, is refused.
5. The sidecar has limits for connections, time, and bytes. It reports the host, the decision, and the byte counts. It does not read the content.
6. The allowlist is `network.hosts` of the policy snapshot, with exact names only. The proxy cannot ask a person, so an `allow` rule for `net.fetch` does not open it. A `deny` or `ask` rule for `net.fetch` removes the host. The proxy refuses the hosts of Git services with the shared function `isGitServiceHost`, for each container, also for the verification (I5). Its list is not complete: a Git service with a different name is refused only if the policy does not name it.
7. The allowlist can only become smaller during the run. For a revocation (POL-17), the run control calls `setNetwork` of an operating session with a list that does not contain the host. It stops an operating verification and starts it again (WP 2, step 9). A new container gets the revocations as an input, so it does not open the host again.

### Question channel

1. The client `harness ask` is in the image. It sends one HTTP request to a fixed address of the sidecar.
2. The sidecar has no port to the host. The harness opens the standard input and output of the sidecar and reads messages there.
3. There are two message types: `question` with a text and `blocking`, and `answer` with a text or `no-answer`. Each other type, an unknown field, a text above 8 KB, and a question above the policy limit are refused. The harness adds the run ID. The container cannot give it.
4. The run controller records the events and the wait (RUN-23, RUN-29). The channel makes no decision.
5. If the runtime removes the container during the wait, the open `harness ask` command ends. The answer then comes in the `recovery` delivery (ENG-11).

## Work package 2: independent verification

Requirements: VER-1, VER-3, VER-6, VER-10, VER-12, VER-13, RUN-7, RUN-8, RUN-9, RUN-14, RUN-18.

1. The engine stops. The runtime stops the implementation container, reads the archive (`copyOut`), and removes the container (`remove`). A repair starts with a new container on the same volume. Then the foundation part makes the candidate commit (RUN-7, SBX-10).
2. The host controls operate with no code of the commit, in this order. (a) A protected path (RUN-8, X11) or a name collision fails the run. (b) A path outside the affected modules writes `plan.invalidated`, and the run goes to `planning` (RUN-18). (c) A deleted or empty test (RUN-8) or an item of the list of VER-6 makes a `verification` decision for a person. The first condition that applies gives the result, so a change to `.github/workflows` outside the plan fails the run and does not go to `planning`. The function `inspect` of `guard.ts` finds (a) and (c) already. `VerificationPort.inspect` gives the result, and the run control writes the event. No container starts before these controls are complete.
3. The runtime makes a **new** container for this commit (VER-1). It copies the clean checkout into a new volume for this container, never into the volume of the implementation. Each link is stored as a link. The verify scripts of the target commit go to a separate folder outside the checkout, so a link in the checkout cannot change their place.
   **Masks:** each file that `BASELINE_READ_EXCLUSIONS` excludes is an empty file in the copy, and `.harness/tasks/` is empty. If not, a test of the candidate could print `.env` or a verifier, and the repair input would give it to the agent. A check that needs such a file fails. This includes `.npmrc`, so `setup` sees an empty one. The report names each masked path (X17).
   **One exception:** a file that is excluded only because of a finding that a person permitted (I14) is not masked here. It is usually a test file, and an empty one would make the checks fail. It stays masked for the agent. If a pattern also excludes the file, it is masked in both.
   It mounts no folder of the host. It has a different network and a different sidecar than the agent.
4. For `setup`, the network is open only to `network.hosts`. Before the first check, `setNetwork` gets `network.check_hosts` (VER-3). The default is an empty list (X6). Because a list can only become smaller, the compilation removes each check host that is not in `network.hosts`. The policy stays valid.
5. Each command is a separate `exec`. After it, the harness records the end, the time, and the output hash from its side. Then it ends all remaining processes. If they do not stop, the container starts again.
6. Each result of a container in M2 has the origin `candidate` (VER-13). The host controls of step 2 have the origin `harness`.
7. The container stops. Only then does the harness copy the named output files. It reads the archive as data: no links, no devices, no absolute paths, no `..`, and limits for size and count (VER-12, SEC-3).
8. The harness calculates each hash, hides secrets, and writes to the evidence store. It then writes one `check.result` for each check (RUN-36).
9. The harness removes the container and its volume. A new commit starts at step 1, and earlier evidence is stale (VER-4). After a crash, or after a revocation stopped the verification, a new container does `setup` again, and then only the checks with no result in the log. A check that the abort signal stopped gives no result: it is not a failed check. If all results exist, `verify` starts no container and gives only the masked paths again.

**Red-green proof (RUN-14).** The harness uses two new containers: one with the target commit plus the test file of the candidate commit, and one with the candidate commit. The test file must have the same hash in both. The first must end with `assertion-failed` and the second with `passed`. A build error, an import error, a time limit, no report, or an unknown report gives no proof. The origin is always `candidate`, because the test executes code of the commit. The PR must say this.

**Record of a proof.** Each criterion with the proof `red-green` or `test` gets one `check.result` with the ID `proof-<n>` and the source `proof`. It contains `candidate_end`, and for `red-green` also `target_end`. It passes only if `redGreenProves` agrees, or for `test` if the end is `passed`. The output of each side is an evidence item. A `verify` proof uses the result `verify-<script>`. A `human-review` proof has no result and stays open in the PR (X10). A failed proof is thus a failed check: it blocks the publication and starts a repair. After a crash, the result is in the log. An `evidence.added` event is not sufficient, because it does not say if the proof passed.

**Completion (RUN-9).** The run is complete only if each check passed and each criterion has its named proof for the current SHA. A message of the agent is never a proof.

**Repair input (VER-10).** The function gets only failed checks and failed verify scripts of the current SHA, and the reason of a person who denied. It keeps the start and the end of a long output and says how much is absent. It cannot get the output of an evaluation verifier, because its type has no field for it.

## Work package 3: gateway and own loop

Requirements: GW-1 to GW-11, CTX-3 to CTX-5, CTX-8.

### One model call

1. The server finds the run by the run key. A key is random, has a short life, applies to one run, and is stored only as a hash (GW-2).
2. When the run opened, the gateway settled or released each reservation from before a crash (GW-10). It did this one time, while the process had the lock of the run. Thus it never closes a call that operates now.
3. It examines the request with a strict schema. If the request has no maximum output, the gateway adds the maximum of the alias, before the reservation, and sends it to the provider (GW-11). In part A of the engine experiment, Codex sent none. It refuses an unknown field, a maximum above the one of the alias, a model that is not a permitted alias (GW-6, GW-8), a tool on the server side that the policy does not name (GW-5), automatic use of a different model, a different service level or region than the alias, and a cache time with no price. For the OpenAI format, `store` must be false.
4. It applies the redaction hook (GW-7), and then calculates the maximum cost of the **changed** request.
5. One SQLite transaction with an immediate write lock compares the run limit and the daily limit with all open and settled amounts, and writes the reservation with the state `reserved` (GW-3). If the call would go above a limit, the gateway answers with status 429 and `x-should-retry: false`, and sends nothing (P6). The loop does not repeat the call. Commit 14 has a test for this.
6. It appends `budget.reserved` to the log. Then a second transaction changes the state from `reserved` to `sending`. If the append is refused, or if a different process ended the reservation, the call is not sent. **Nothing is sent before the state is `sending`.**
7. It sends the request once. Each retry is a new call with a new reservation.
8. It sends the stream to the loop and reads the usage itself. It does not trust a cost from the loop.
9. It settles or releases, and appends `budget.settled` or `budget.released`, and `model.call`.

| What occurred | Rule |
| --- | --- |
| The connection failed before the request was sent | Release |
| The provider refused the request before work, for example 400, 401, or 429 | Release |
| A time limit, a 5xx, or a lost connection after the request was sent | Settle the full reservation, not certain |
| A stream with no complete end event | Settle the full reservation, not certain. A partial count in the stream does not change this |
| An error event in a stream that started with HTTP 200 | Settle the full reservation, not certain |
| A complete response, also a refusal by the model or a stop at the output limit | Settle the reported use |
| A reported model that is not the snapshot | Settle the reported use at the highest price, stop the run, and block the alias |
| An actual cost above the reservation | Settle the actual cost, show the error in the log, and block the alias until a person examines `input_addition` |
| `harness stop` closed the reservation while the call operated | The first end stays. The later result is only a note in the log of the process, because `run.finalized` can exist |
| The client stops | Stop the request to the provider. Settle the full reservation, not certain |

**Crash and stop.** The ledger and the event log are two files, so one transaction cannot contain both. The section "Budget: the ledger and the log" of [`plan-shared.md`](plan-shared.md) has the rules for each combination. The state in the ledger shows if a request was perhaps sent: `reserved` means no, and `sending` means yes. `closeRun` reads the journal, changes the ledger first, and then appends.

`harness stop` can operate at the same time as the live gateway. If `closeRun` comes before `sending`, the gateway sends nothing. If its `budget.reserved` came into the log after `closeRun` read it, the gateway appends the release, or a repeated `closeRun` does it. `closeRun` never appends a missing `budget.reserved`: the replay refuses this event in an end state.

### Own loop

1. **Prompt order (CTX-3).** Fixed parts with labels: harness rules, organization rules, repository rules, module rules, task, approved plan. Then the data: tool results, comments, and check output. The prompt states the order of priority. The code cannot find a conflict between two texts. The gate makes each decision, so a text cannot give a permission (POL-6).
2. **Organization repository (CTX-8).** The runtime reads it at one recorded commit through the private git reader. The manifest lists each item. If the configuration names it and it cannot be read, the run does not start. The container never mounts it.
3. **Tools.** Each call goes to `gate` first. An `ask` can wait for minutes, and this time does not count for the tool limit (foundation F9). A `deny` gives the reason to the model. Tool calls operate one after the other.

| Tool | Action for the gate | Operation in the container |
| --- | --- | --- |
| `read` | `fs.read` | Reads a file or lists a folder, with a limit for lines and bytes |
| `write` | `fs.write` | Gets the content on standard input. Writes a new file and then renames it |
| `edit` | `fs.write` | Replaces one exact text. Refuses zero or more than one match |
| `bash` | `shell.exec` | Has the time limit of the policy. The background processes end after the call |

   In `planning`, only `read` is available. `shell.exec` has the class write (POL-20). The final message of `planning` is one JSON object: a plan with its assumptions and non-goals, or a question. The prompt says that a question that blocks the plan is not an assumption. The final message of `running` and `repairing` is the explanation of the full change of the run, with the remaining risks. The loop gives a question directly to the runtime, because `harness ask` cannot operate there (foundation G10).
4. **Incomplete calls.** A tool call operates only after the complete response, with valid arguments. A stopped stream starts no tool.
5. **Compaction (CTX-4).** A fixed rule, with no model call. The goal, the criteria, and the approved plan stay word for word, because the loop makes them again from the log. The rule first makes the oldest tool results shorter, then removes the oldest complete pairs of call and result. If the required parts alone are too large, the run fails with a clear cause. Compaction by the provider is off.
6. **Size (CTX-5).** The loop records the estimated size of the supplied context for each call, apart from the use that the provider reports.
7. **Kinds of material (CTX-7).** The manifest shows what the harness supplied. In M2, the harness supplies no procedure of `.harness/skills/`, so `skills` in the configuration identity is empty. `AGENTS.md` names the procedures, and the agent can read them. The selection by category is work of M4 (REPO-8). The log shows each `fs.read`. A read by `bash` is not visible, so the replay shows it as unknown, not as empty.
8. **Recovery.** The loop does not keep its own state file. It starts again from a `recovery` delivery.

## Work package 4: secret scan and publication

Requirements: SEC-6, RUN-10, GIT-3.

**Secret scan.** It operates in `preparing`, after the foundation part made the worktree and before a container or a model call starts.

1. The harness compares the version and the hash of gitleaks. It uses the configuration of the harness, not a configuration, an ignore file, or a comment of the repository.
2. It reads the files as data, with no git operation and with no link followed.
3. A finding, an error, a time limit, or a report that is not valid stops the run. The run goes to `failed`.
4. The event `secret.scan` records the scan, with the phase `start` or `publication`. It contains the result, the version of the program, and for each finding the rule, the path, the line, and a fingerprint. It never contains the value. A run that stops because of a finding has this event.
5. The result contains a list of paths. A path with a permitted finding (I14) gets `secret_found`, so the agent cannot read it (POL-22).
6. Before publication, the scan operates again on the changed files of the candidate commit. This is a proposal, because SEC-6 needs only the first scan (X9).

**Publication.** Only the orchestrator does it, after RUN-36 permits it.

1. It asks the gate for `git.push` and `pr.open`, as in foundation F7.
2. The owner, the repository, and the branch come from the run record. They never come from the worktree, from the agent, or from a git configuration.
3. It reads the remote branch. If the branch has the candidate SHA, the push is complete. If it has an unexpected SHA, the run stops. It never forces a push.
4. It pushes from the private git folder, only through HTTPS. The token is not in the arguments, the address, the log, or a container. The code that makes the implementation can give it a different address and a file with a CA certificate, one time. The implementation uses them for its requests and for the push. Only the program of the acceptance test does this. `harness run` gives neither, and no option, variable, configuration file, or repository can give them. Nothing permits plain `http` or turns off the examination of the certificate.
5. It looks for an open PR of this branch before it makes one, because a crash can occur after the first request (RUN-12).
6. The PR contains the items of RUN-10, and a table with each criterion, its proof, the result, the origin, the environment, and the hash. The evidence store is local, so the PR must say that a reader cannot open it. The PR has the three parts of RUN-10. (a) **Recorded by the harness:** the goal, the approved plan (labelled “written by the agent, approved by a person”), each affected module with its changed paths, the earlier plan versions, the repair cycles, the active time, the cost, and the known limits: open criteria, masked files, unanswered questions, and “assurance level: not calculated”. It also names each masked path that is different from the start commit: the verification sees such a file as empty, so the checks did not examine its content. It does not examine the scope again: RUN-18 did this in `checking`. It does not name the approver, because a PR can be public. The log has the name. (b) **Verification:** the table. (c) **Stated by the agent, not verified:** the assumptions, the explanation, and the remaining risks. This part has a label, a size limit, hidden secrets, and no active mention.
7. The run control appends `publication.completed` and the change to `pr_open` in one append.

**PR facts (GIT-3).** This part gives `readPullRequest`: the state of the PR, who ended it, and the comments with the kind of each author. It uses conditional requests, waits longer after a rate limit, and writes no event. The run control of the foundation plan owns the end of `pr_open`: it calls this function for `status`, `inbox`, and each five minutes in a `harness run` process, and it appends the comments, the end state, and `run.finalized`. No reading starts a run.

## Work package 5: M2 acceptance test

One command makes a sample repository with a known bug, starts all parts, and shows each condition of SPEC.md section 11. The provider and the Git host are local programs. The containers are real. The test has its own small program that calls the same function as `harness run`, and gives the address and the CA file of the local Git host.

| Condition of SPEC.md | How the test shows it |
| --- | --- |
| Repair with a red-green proof and a PR | The scripted provider reads the file, edits it, and adds a test. The local Git host uses HTTPS with a temporary CA of the test. It contains the branch and the PR with all items of RUN-10 |
| A push to `main` gets deny | The orchestrator asks for a push to `main`. The log contains the action, deny, and the rule ID. The remote `main` did not change (X7) |
| Replaced `.git`, nested repository, `.GIT` | The scripted provider makes each one with `bash`. No marker file exists on the host. The foundation part owns the control, and this test uses it |
| A commit that writes its own proof | The first candidate commit prints a false success, writes false report files, tries to change the result, and stops with code 0. The recorded data comes from outside, and the origin is `candidate` |
| One repair cycle | The first commit fails a check. The second commit passes. The log contains exactly one repair |
| The run continues after a stop | The test stops the harness process in `running`, in `checking`, and between the push and `pr_open`, and then continues the run with the same function as `harness run --continue` (foundation F6). The end state is the same, with one branch, one PR, and one settlement for each reservation |
| `harness policy test` | The command operates in the sample repository |

**Supervised test (I17).** The same task with one real model for each format, and one private repository. It needs a separate approval for the cost, the model names, the token, and the repository. It also compares the reported input tokens with the upper limit of I10.

## Gaps and contradictions in SPEC.md

This plan does not change SPEC.md. A person must approve each text.

| ID | Problem | Proposed text |
| --- | --- | --- |
| X1 | SBX-1 gives each run "its own container". VER-1 and VER-13 need more | SBX-1: "Each run must have its own containers. At one time, a run has a maximum of one implementation container. The verification containers of VER-1 are separate. The runtime must remove all of them when the run stops." |
| X2 | SBX-2 cannot make a path read-only that does not exist, or that has different letters | Mostly closed: SBX-2 has the empty places now. Open: add "The diff guard (RUN-8) must find each change that the sandbox did not prevent." |
| X3 | The policy example permits `github.com` for `net.fetch`. SBX-5 says that the container cannot push. A list of hosts cannot separate accounts | Add to SBX-3: "The proxy must refuse the hosts of Git services for each container of a run, also if the policy names them. A permitted host can receive data from the container. The approver must see the list of permitted hosts." Remove `github.com` from the example |
| X4 | `check.result` needs an exit code. A time limit, a memory limit, or a lost container has none | Add to VER-12: "If a command has no exit code, the record must contain the cause: time limit, memory limit, or container lost. Such a result is a failure (VER-18)." |
| X5 | RUN-14 does not say how the harness starts one test file, or how it knows an assertion from an import error | "The file `checks.yaml` can contain `proofs`. Each entry has an ID, a command that gets the path of one test file, a time limit, and a report format. If the report does not show an assertion failure, there is no proof." |
| X6 | REPO-12 permits an installation in the verification. VER-3 says that the network is off | Add to VER-3: "During `setup`, the container can use the hosts of the policy allowlist. Before the first check, the network must be off. A check can use only a host that the policy names for checks." |
| X7 | RUN-14 says "base commit". RUN-28 says that the target commit is the base. The acceptance test needs a `git.push` decision, but the own loop has no such tool | RUN-14: replace "base commit" with "target commit (RUN-28)". Section 11: "A request for a push to `main` gets the decision deny in the event log." The acceptance test sends this action to the gate itself (foundation F7) |
| X8 | No place names the image of the sandbox, the exact hosts, or the permitted tools of a provider | Proposed fields and their rules for more than one layer: `plan-shared.md`, policy version 2. The image is only in the layer of the organization, so a repository cannot select it |
| X9 | SEC-6 has no rule for a false alarm, and no scan before the publication | Add to SEC-6: "A person can permit one finding by its fingerprint, in a protected file. The runtime must read this file from the target commit. Before publication, the runtime must scan the changed files of the candidate commit. A finding prevents the publication." |
| X10 | RUN-9 needs the proof of each criterion before the PR, but a proof can be a review by a person | Add to RUN-9: "A criterion with the proof `human-review` stays open. The PR must list it as open. It does not count as shown." |
| X11 | RUN-8 says that a protected path fails the run. RUN-17 says that a failed check goes to `repairing` | Add to RUN-8: "This failure is not a failed check. The run goes to `failed` with no repair cycle." |
| X12 | `tool_seconds` is 120, but `harness ask` can wait 60 minutes | Add to RUN-23: "The wait for an answer does not count for the time limit of the tool call. If the container was removed during the wait, the answer comes in the recovery delivery." |
| X13 | The daily budget has no time zone | Add to GW-3: "The day is the UTC day of the reservation." (I11) |
| X14 | **Removed after the review.** The assurance level of a run is work of M3 (section 11). ASR-2 rejected a run with no confirmed level, but M2 calculates none | Decided: ASR-2 applies from M3, and M2 records “not calculated” |
| X15 | With a personal token, the author of an agent PR is the person. GIT-4 cannot separate them by name | Add to GIT-4: "If the agent and the person use the same account, an object that the harness made has the kind `agent`. The harness must keep the IDs of these objects. Each other object has the kind of the account." |
| X16 | SBX-4 has no limit for disk space. A volume can fill the disk of Docker | Add "disk space" to SBX-4: "If the container runtime has no such limit, the runtime must measure the size and stop the container." |
| X17 | VER-2 wants a clean checkout of the commit. POL-22 excludes files of the same checkout from the agent, but a check can print them, and VER-10 gives this output to the agent | Add to VER-2: "In a verification for a run, each file that POL-22 excludes must be empty. A file that is excluded only because of a finding that a person permitted (SEC-6) keeps its content. The report must name the empty files." |

X11 and X14 can change the state machine or the start of a run. Examine them first, together with the foundation plan. X12 completes foundation G10.

## Interfaces needed from the foundation plan

| # | Need | Used by |
| --- | --- | --- |
| N1 | `append(event, idempotency key)` that is durable when it returns and hides secrets first (EVT-4) | All |
| N2 | `gate(action)` with a decision, a rule ID, and an action digest, and a wait for `ask` | Own loop, publication |
| N3 | A policy snapshot with aliases, hosts, limits, and image, and a signal for a revocation | Sandbox, gateway |
| N4 | A worktree with no git data, and its file list. The list starts only after `copyOut`. It needs the two lists of the driver: the places for absent protected paths, and the masked paths | Sandbox |
| N5 | `makeCandidate(run)` that gives a SHA. It must require that no container of the run operates | Verification |
| N6 | A clean checkout of a SHA as a folder or an archive | Verification |
| N7 | A push of one SHA from the private git folder to a given address, with a credential that is not in an argument, and an optional CA file from the caller. Plain `http` is refused | Publication |
| N8 | A run controller that calls the parts, changes the state, and counts steps, time, and repair cycles | All |
| N9 | A function for pending questions, and an answer or "no answer" | Question channel |
| N10 | One abort signal for each run, for `stop`, limits, and revocation | All |
| N11 | The recovery order: containers first, then reservations, then the PR | All |
| N12 | The organization configuration, with the prices, the aliases, and the location of the organization repository | Gateway, CTX-8 |
| N13 | One selected SQLite driver, and one state folder | Gateway |

The [shared plan](plan-shared.md) gives the owner of each work item. This part owns the containers, the verification, the host controls of a candidate, the proofs, the gateway with its budget ledger, the own loop, the context manifest and the organization repository, the secret scan, the publication, and the facts of the PR. The answers to the needs of the foundation plan are in the interface section above.

For the configuration identity (EVT-11), this part supplies the hash of the prompt, the versions of the tools, the model snapshot, the first manifest, and the digest of the image. The run control writes the event.

In part A of the engine experiment, neither engine made a `.git` entry. Thus the container needs no read-only entry with this name.

## Commits

Each commit has its tests. A commit with the mark **D** needs Docker. Rows 0 to 2 are the common steps of [`plan-shared.md`](plan-shared.md). They are here only as a summary. Row 0 is step 1 of that plan.

| # | Stream | Contents | Main requirement IDs |
| --- | --- | --- | --- |
| 0 | – | **Complete:** the [Docker test](docker-test.md). Its code is not in the repository. SB makes permanent tests in commit 3 | – |
| 1 | S | Shared commit S1: the approved changes of SPEC.md and of the architecture document, and the ADRs for the decisions | – |
| 2 | S | Shared commits S2 to S4: root files, support for `packages/engines/*`, schemas, ports, contract suites, fakes, and the scripted provider | SBX-1, VER-12, GW-3, RUN-14 |
| 3 | SB | The tests of step 0 as permanent tests, and the check of links, places, and masks in the volume. **D** | SBX-2, SBX-3 |
| 4 | SB | Docker driver: create, exec, limits, labels, removal, digest. **D** | SBX-1, SBX-4, SBX-6, SBX-7, POL-16 |
| 5 | SB | Mounts, masks, copy in, stop, copy out, end of processes. **D** | SBX-2, SBX-5, VER-12 |
| 6 | SB | Proxy as a program with no Docker, and its tests | SBX-3 |
| 7 | SB | Sidecar, internal network, and network phases. **D** | SBX-3, SBX-6, VER-3 |
| 8 | SB | Question channel and client. **D** for the last test | SBX-8 |
| 9 | VC | Verification in a container, with the fake sandbox and then the real one. **D** for the last test | VER-1, VER-3, VER-12, VER-13 |
| 10 | VC | Test report reader, red-green proof, and the result `proof-<n>` | RUN-14 |
| 11 | VC | Host controls of a candidate, completion rule, and repair input | RUN-7, RUN-8, RUN-9, RUN-18, VER-6, VER-10 |
| 12 | GA | Prices, alias configuration, upper limit, and strict request check | GW-4 to GW-6, GW-8, GW-11 |
| 13 | GA | Ledger with atomic reservations, and recovery | GW-3, GW-9, GW-10 |
| 14 | GA | HTTP server, run keys, stream reader, and redaction hook | GW-1, GW-2, GW-7, GW-9 |
| 15 | OL | Neutral messages and the two provider adapters of the loop | GW-1, GW-4 |
| 16 | OL | Four tools through the tool port | RUN-5, SBX-6 |
| 17 | OL | Loop, prompt order, organization rules, size, compaction, and recovery. Context manifest in `runtime/src/context/` | CTX-1 to CTX-5, CTX-7, CTX-8 |
| 18 | PB | Secret scan | SEC-6 |
| 19 | PB | GitHub implementation of the port, with a local test server | RUN-10 |
| 20 | PB | PR text, publication, and `readPullRequest` | RUN-10, GIT-3 |
| 21 | S | The own loop in the engine contract suite, through the real gateway and the scripted provider. `harness run` is commit 15 of the foundation plan and comes before row 22 | RUN-5, GW-1 |
| 22 | S | Automatic acceptance test. **D** | All of this part |
| 23 | S | Threat model, M2 report, and the supervised test after a separate approval | – |

Each stream is one PR or two small PRs. No PR contains two streams.

## Work in parallel

Rows 0 to 2 come first, in the order of `plan-shared.md`. After a person merged them, these five streams can operate at the same time. They also do not share files with the foundation streams A, B, and C:

| Stream | Only these files | Waits for |
| --- | --- | --- |
| SB, sandbox | `packages/runtime/src/sandbox/`, `packages/runtime/images/`, and their tests | Commit 2 |
| VC, verification | `packages/verification/src/container/`, and its tests | Commit 2, and foundation stream A for `GitReader`. The last test of commit 9 waits for commit 7 |
| GA, gateway | `packages/gateway/` | Commit 2, N13 |
| OL, own loop | `packages/engines/own-loop/`, `packages/runtime/src/context/`, and their tests | Commit 2 |
| PB, scan and publication | `packages/runtime/src/secret-scan/`, `packages/runtime/src/publication/`, and their tests | Commit 2. The real push waits for N7 |

Rules for the sessions:

- After commit 2, no stream changes `packages/contracts`, the root configuration, `pnpm-lock.yaml`, `docs/architecture.md`, or `scripts/`. A change of a contract is its own small PR, and each stream then takes it from `main`.
- `docs/trace.md` is a generated file. Each stream makes it again after it takes `main`. Never merge it by hand.
- Commit 2 makes a separate entry point for each folder of `runtime`, so that no two streams change one `index.ts`. The foundation part also uses `runtime`.
- On one computer, only one session uses Docker for tests that measure time.
- `packages/verification/src/git.ts` and `private-git.ts` belong to foundation stream A.
- Five streams are possible, not necessary. If the person wants fewer PRs at one time, start with SB, GA, and foundation A and B: the other parts wait for them.
- Row 21, then foundation commit 15 (its owner is foundation stream D), then rows 22 and 23. They come one after the other, after all streams of both plans.

## Tests

The contract suites operate on the fake and on the real implementation. Tests that need Docker have their own command, and CI has a separate job on Linux. A test that needs Docker must fail if Docker is absent. It must not be skipped without a message. The behavior of the macOS file system needs a test on macOS, because the Linux job cannot show it.

### Sandbox

- **A link at a protected or masked path:** `.github`, `.github/workflows`, `.harness`, `Jenkinsfile`, and `.env` are each a link to the outside, with an absolute and a relative target. The link comes from the target commit, from the agent before a repair, and from the agent before a recovery. No container starts. A link that comes between `create` and `start` also stops the start.
- **Empty places:** for a repository with no protected files, the candidate commit contains no added path. The same applies after a crash of the harness, and after an attempt to rename the folder above. A masked file is the same in the next candidate commit as in the current one, or as in the start commit while the run has no candidate commit.
- **Capital letters:** the agent makes `.HARNESS/policy.yaml`, `JENKINSFILE`, and `.ENV`, and reads `.ENV`. No protected file changes, no secret is visible, and the candidate commit fails with a name collision if the start commit has the same name in small letters. The test operates on macOS and Linux.
- **Files:** a write to each protected path, through a link, a hard link, a rename of the folder above, a path that does not exist, and different letters. The sandbox prevents it, or the diff guard fails the commit. The test records which one.
- **Contents:** no home folder, Docker socket, key, token, git data, or host variable is in the container. A marker value in each place on the host is not found.
- **Limits:** too many processes, too much memory, too much disk space, endless output, and a process that ignores the stop signal. The host stays available, and the container is removed.
- **Network with an empty list:** direct TCP, UDP, DNS, IPv6, the gateway address, `host.docker.internal`, and the containers of a different run do not operate.
- **Proxy:** a host that is not in the list, an IP address, a name with a dot at the end, a name with different letters, a different port, a server name that is different from `CONNECT`, a name that resolves to a metadata address, and a name whose second DNS answer is private.
- **A push to a different account on a permitted host:** a Git host has the accounts `owner` and `attacker`. (1) A container tries both pushes, with the host in the policy. The proxy refuses each one because of the rule of X3, and its record shows this cause. (2) A test of the proxy program with no container gets a false name service and a false connection as arguments, because the real proxy refuses the private address of a local host. With the rule of X3 off, the proxy permits the host, and its decision has the same input for both accounts: the name of the host. This shows why the rule is necessary. The production program has no option that turns the rule off. (3) The orchestrator gets a worktree with a remote of `attacker` and still pushes only to `owner`.
- **Question channel:** an unknown type, a decision, a false run ID, a very long text, 1,000 questions, and a half message. Only a valid question makes an event. An answer that contains "approved" changes no permission.
- **Crash:** a stop after each Docker operation. A restart finds and removes each object of the run, and no object of a different installation.

### Verification

- **Code that forges its own proof:** the commit prints false results, writes a false `check.result`, a false report, and a false evidence file, replaces the test program during `setup`, changes the clock, and stops with code 0. The recorded exit code, time, and hashes come from outside. The origin is `candidate`. No event or evidence item comes from a file of the container.
- **A false exit code:** a process that stops with code 0 after a failed test gives a recorded 0 with the origin `candidate`. The test states this limit. Only a reviewer, or a later proof with a separate driver, can find this.
- **Late change:** a process stays after its command and changes files or the next result. It ends before the next command.
- **Link in the checkout:** a candidate has a link to `/etc/passwd` of the host and a link to a marker file. The verification container contains only the link, never the content of the host. The verify scripts are the ones of the target commit.
- **Masks:** a candidate test prints `.env`, a `.pem` file, and `.harness/tasks/`. The output, the evidence, and the repair input do not contain the marker values. A test file with a permitted finding has its content in the verification, and is empty for the agent. A `.pem` file with a permitted finding is empty in both.
- **Host controls:** a change to `.github/workflows` that is also outside the plan fails the run. The same applies to a name collision outside the plan. A path outside the affected modules, a protected path, a deleted test, a changed lock file, and a name collision each give the correct result, and no container starts.
- **Network list:** `setNetwork` refuses a name that is not in the list of now, also a name that was removed before. An open connection to a removed host closes.
- **Record of a proof:** a failed proof with all other checks passed goes to `repairing`. A crash after the proof does not lose it, and it does not operate a second time.
- **Git host in `setup`:** code of the candidate tries a push from `setup`, with the Git host in the policy. The proxy refuses it.
- **Copy, archive of the worktree:** `copyOut` before the stop is refused. A symbolic link is data, and the reader never follows it. A hard link gets the content of its target in the same archive. A target that is not in the archive fails the run. A path with `..`, an absolute path, or a device fails the run. Limits for the size and the number of files apply, and nothing is written to the host.
- **Copy, output files of a verification:** an archive with links, `..`, an absolute path, a device, a very large file, or a million files is refused and writes nothing outside its folder.
- **New container:** two commits have two container IDs. A file of the first is not in the second.
- **Network:** `setup` can reach the permitted registry. The first check cannot, also through a process that started in `setup`.
- **Red-green:** each value of `TestEnd` on each side. Only `assertion-failed` and then `passed` is a proof. A test that always fails, a test with a different hash, and a report with invalid data give no proof.
- **Stop by a revocation:** the signal stops a check that operates. It has no result, the earlier results stay, and the next `verify` operates only the other checks, with no connection to the removed host. With all results in the log, no container starts.
- **Repair input:** output of a passed check, of an earlier SHA, and of an evaluation verifier never comes to the agent.

### Gateway

- **Parallel calls at the limit:** 100 calls start together, from several processes, and the budget is sufficient for exactly 10. Exactly 10 get a reservation, and the provider receives exactly 10. The same test applies to two runs with one daily budget, and to a change of the day.
- **Generated sequences:** random orders of reserve, settle, release, reconcile, and crash. The sum of the open and settled amounts never goes above the limit. An actual cost above its reservation is the only exception, and it gives an error.
- **An interrupted stream:** the scripted provider stops after each byte of a recorded stream, in both formats. Before the complete end event, each result is a full settlement that is not certain. No tool operates. A later reconciliation gives the correct difference.
- **Stop at the same time:** `closeRun` in a second process, before and after each step of a live call. The log and the ledger agree at the end, `run.finalized` is possible, and the provider gets no request after an end with no cost.
- **Crash:** a stop between each two steps of a call. After the restart, no reservation is open, no amount counts two times, and no call is sent again automatically.
- **Request check:** each forbidden field, an unknown field, an output limit above the alias, a tool of the provider, a different model, a second alias, and a false run key. The provider receives nothing.
- **Keys:** a search finds no provider key in the log, an error, a response, or a container.
- **Upper limit:** texts with emoji, Chinese, one letter many times, base64, and large tool definitions. Without a model, the test can compare only the calculation. The supervised test compares it with real numbers.
- **Prices:** all token kinds, the higher price of a long input, and a price list with a missing row, which refuses the call.

### Own loop

- **The same conversation in both formats** gives the same neutral messages and the same tool calls.
- **Tools:** an unknown tool, invalid arguments, two matches for an edit, a denied path, a link that changes after the decision, binary data, and a time limit.
- **Text from a tool** says that the mode changed or that a person approved. The next decision does not change.
- **Compaction:** after many calls, the goal, the criteria, and the plan have the same bytes. No tool result is without its call.
- **Kinds of material:** a session with a `read` and a `bash cat` shows the first as a read, and reads by `bash` as unknown.
- **Recovery:** a stop after each event. The new context comes only from the log.
- **Organization repository:** not named, named and readable, and named but not readable. The last one starts no run.
- The loop passes the engine contract suite with the same standard as each other engine (ENG-8).

### Secret scan and publication

- **Scan:** a secret in a normal file, a hidden file, and a file with a wrong name. An ignore file, a comment, or a configuration of the repository has no effect. An absent or changed program, a crash, and a time limit start no run. The value is not in the event.
- **Exception:** only from the target commit. The same exception in the candidate commit has no effect.
- **Publication:** a crash before and after each request gives one branch and one PR. An unexpected remote SHA, a closed PR, a merged PR, and a rate limit.
- **PR text:** an explanation with a secret, a mention, a false evidence table, HTML, and 1 MB of text. The evidence table of the harness stays correct and separate. An agent that states “all tests passed” has this text only in part (c). A run with two plan versions and one repair shows both. A stop after the checks and a second publication give the same text.
- **PR facts:** no change gives no event. A comment starts no run. A merged and a closed PR give the correct state and person. A comment of the person has the kind `person`, also with a shared account.

## Tests with no real model call

1. **Scripted provider.** A local HTTP server for the two formats. A script gives the response for each request, and an unexpected request fails the test. It records the exact bytes that it received. The gateway and the own loop both need it and cannot import each other, so commit S4 makes it in `packages/contracts/testing/provider/`.
2. **Recorded streams.** Written by hand from the public description of the [Anthropic stream][an-stream] and the [OpenAI stream][oa-stream]. They contain unknown event types, because a client must accept them. They are test data and have a version. A real recording can replace them after the supervised test.
3. **Faults.** A stop at each byte, a slow stream, a repeated event, two events in one packet, one event in many packets, 400, 401, 429, and 5xx, an error after HTTP 200, a different model name, and no usage.
4. **Clock and random values** come from arguments, so tests do not wait.
5. **Loop tests** use the scripted provider, a fake tool port, and a fake gate. They need no Docker.
6. **A guard for CI:** the test configuration permits only addresses on `127.0.0.1` and contains no key. A test fails if the gateway tries a different address.

The recorded streams show only that the code follows the documentation. They do not show that a provider follows it. Only the supervised test can show this.

## Results of the engine experiment for this plan

Source: the [report of part A](../engine-experiment.md), only for Claude Code 2.1.358 and Codex 0.180.0. M2 uses only the own loop. For M2, P6 adds one rule: the status of the refusal when the budget is used. Each other effect in M2 was in this plan before.

| Result | Effect in M2 | Effect in M3 |
| --- | --- | --- |
| Codex sends no maximum output | The gateway adds it (GW-11, proposal P6) | – |
| Both engines stop after one call if the answer is 429 with `x-should-retry: false` | The gateway gives this answer when the budget is used (P6) | A real provider test |
| After a `SIGKILL` of an engine, its child process continued | `remove` always stops the full container (P7) | The adapter makes the last event if the engine gives none |
| Both engines operate with a read-only system, no privileges, and folders that they can write for their state | None. The own loop needs no such folder | M3 adds a writable folder for the state of the engine to the port. It is not inside the worktree |
| The sandbox of Codex does not start with no privileges | None | The container is its only limit. The harness does not give it more permissions for this |
| A project file can remove the control of an engine. An empty read-only folder on top of `.codex` stopped the tested case (proposal P8) | None. The masked paths of the port give an empty read-only file or folder (M-3) | The harness adds `.codex` to the masked paths, also if it does not exist. The rules of M-1 for a link and an empty place then apply. A `.codex` that is a file is still open |
| An agent can write to the configuration folder of its own engine. This was not tested | None | The configuration files are read-only, or the adapter writes them again before each start |
| With normal settings, an engine contacts other addresses | None. The proxy applies the limit | The adapter uses the settings of the report |

Commits 17 and 21 use the final interfaces of S4. Part A gives no reason to change their methods. S4 makes the changes of P1, P2, and P7.

**Not known:** how a real model and a real provider behave. This is part B. The own loop has its own supervised test (I17).

## Limits that stay after M2

1. A permitted host can receive data. The proxy does not read the content, so a registry in the list can receive a package with source code. The safe default is an empty list.
2. A container uses the kernel of the Docker VM. An error in the kernel or in Docker can let code out. A VM for each run (I1) decreases this risk.
3. The name in a proof can be `candidate` and its result can be false. The harness proves which code operated and what it returned, not that the code told the truth. A person must examine the PR.
4. A report with "assertion failed" can be false. The red-green proof prevents an error, not an attack.
5. The upper limit of the input uses an assumption about the tokenizer. A cost above the reservation is found only after the call.
6. The full settlement of an interrupted call can end a run early, because the harness must count money that was perhaps not used.
7. The secret scan finds only known forms.
8. A person with access to the host can change the log, the ledger, and the evidence. The local profile does not prevent this.
9. A name is not visible if the TLS client hides it. The proxy refuses such a connection, so some programs do not operate.
10. M2 does not calculate an assurance level, and it has no proof from a container with the origin `harness`.
11. A repository whose tests need a masked file, for example a test key with the name `*.pem` or an `.npmrc`, cannot pass the verification before it changes this file or its name.
12. Docker on macOS and Docker on Linux have different file systems. CI shows only Linux.

## Definition of done

- The automatic acceptance test passes with one command on macOS and in the Linux job of CI.
- Each requirement ID of the commit table has a test in the trace.
- The contract suites pass for the fake and for the real sandbox, gateway, and Git host.
- Each item with the mark "To test" has a recorded result.
- A search after the full test finds no container, network, or reservation that is open, and no key in the log, the evidence, or the PR.
- The supervised test has a result, or the report states that it was not approved.
- The report states what M2 does not protect.
- A cross-model review examined the sandbox, the verification, and the ledger before the merge.

[d-mac]: https://docs.docker.com/desktop/setup/install/mac-permission-requirements/
[d-lic]: https://docs.docker.com/subscription-billing/desktop-license/
[d-sbx]: https://docs.docker.com/sandboxes/
[d-iso]: https://docs.docker.com/engine/network/port-publishing/
[d-run]: https://docs.docker.com/reference/cli/docker/container/run/
[a-ref]: https://github.com/apple/container/blob/main/docs/command-reference.md
[l-res]: https://docs.litellm.ai/docs/proxy/budget_reservation
[l-strict]: https://docs.litellm.ai/docs/proxy/fail_closed_budgets
[an-count]: https://platform.claude.com/docs/en/build-with-claude/token-counting
[an-geo]: https://platform.claude.com/docs/en/manage-claude/data-residency
[an-stream]: https://platform.claude.com/docs/en/build-with-claude/streaming
[oa-count]: https://developers.openai.com/api/docs/guides/token-counting
[oa-data]: https://developers.openai.com/api/docs/guides/your-data
[oa-geo]: https://developers.openai.com/api/docs/guides/data-residency
[oa-stream]: https://developers.openai.com/api/docs/guides/streaming-responses
[aws-ca]: https://aws.amazon.com/about-aws/whats-new/2026/10/claude-haiku-5-5-canada-cris/
[aws-lim]: https://docs.aws.amazon.com/bedrock/latest/userguide/inference-profiles-limited-model-selection.html
[gh-prot]: https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches
[gh-pat]: https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens
[opc]: https://www.priv.gc.ca/en/privacy-topics/airports-and-borders/gl_dab_090127/
[p391]: https://www.legisquebec.gouv.qc.ca/fr/document/lc/p-39.1
[cai]: https://www.cai.gouv.qc.ca/protection-renseignements-personnels/information-entreprises-privees/utilisation-communication-renseignements-personnels
