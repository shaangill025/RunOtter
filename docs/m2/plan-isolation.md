# M2 plan, part 2: isolation, verification, gateway, own loop, publication

**Status: proposed. No implementation is approved.** This plan contains no code. It covers the second half of M2. The file `docs/m2/plan-foundation.md` covers the first half: private git data, event log, control plane, policy gate, and run control. A person must approve both parts, and the engine experiment must be complete, before the work starts (SPEC.md section 11).

Labels: decisions are I1 to I18, gaps are X1 to X16, and needs from the other plan are N1 to N13. "Foundation F6" or "foundation G10" means an ID of the other plan. This plan was compared with version `277984b` of that plan.

Marks in this plan:

- **Checked**: read in SPEC.md, in the code, or in official documentation on 2026-12-27.
- **To test**: an assumption. No container was started for this plan. A commit in the list below must test it before other code depends on it.

## Goal

A run repairs a known bug in a sample repository and opens a PR with evidence:

- The agent operates in a container that has no credentials, no git data, and no direct network.
- A different, new container examines the candidate commit. The harness records the results from outside this container.
- Each model call has a reservation before it is sent. Parallel calls cannot go above a limit.
- Only the orchestrator, outside the container, pushes the branch and opens the PR.

**Not in this part:** the subjects of the foundation plan (SBX-9, SBX-10, the event log, the gate, the run controller, `harness stop`, `harness inbox`), Claude Code and Codex (M3), child runs (M3), Git host settings (VER-9, M3), repo map (M4), Postgres and a redaction implementation (M5), context builder (M6), Windows, other model providers, other Git hosts, a Docker replacement, and a container mode for `harness repo verify`.

## Decisions

The approved decisions stay: strict TypeScript, pnpm workspaces, Zod, TypeScript 6.0.3, micro-dollars, RFC 8785, SQLite, and local Docker for the local profile. "User" in the last column means that the person must decide. "Review" means that the technical review can decide.

| ID | Question | Recommendation | Rejected alternative | Who |
| --- | --- | --- | --- | --- |
| I1 | Which container runtime on macOS? | Local Docker, behind `SandboxPort`. All Docker code is in one folder. On a Mac, containers operate in a Linux VM ([Docker][d-mac]). Docker Desktop is free for personal use and for small businesses; a larger company needs a subscription ([license][d-lic]) | **Apple `container`**: one VM for each container, which is a stronger limit, but it needs macOS 26 and Apple silicon, its [command reference][a-ref] shows no process limit (SBX-4), and name lookup between containers is limited. Examine it again after M2. **Docker Sandboxes**: [one microVM for each sandbox][d-sbx], but it brings its own network and credential rules, which would be a second policy system | User confirms |
| I2 | How does the harness control Docker? | The Docker Engine API on the local socket, with `node:http`. The daemon reports the exit code of each command | The `docker` command: some of its own errors use the same exit codes as the command in the container. A client library: a new production dependency | Review |
| I3 | How does the worktree get into the implementation container? | A bind mount of the worktree only, with protected paths mounted read-only on top. The diff guard is the second control (see S1 and S2 below) | A Docker volume that is case-sensitive: it removes the problem of `.HARNESS`, but the file list of SBX-10 must then read an archive. Use it if the test of commit 3 shows that the mount is not sufficient | Review, after the test |
| I4 | How does the container get network access? | No access by default. A second container, the **sidecar**, has the proxy and the question channel. The agent container is only on an internal network | A proxy on the host: an internal network can still reach host services on its gateway address, unless the network uses the mode `isolated` ([Docker][d-iso]) | Review |
| I5 | Can the implementation container reach a Git host or a package registry? | No Git host, also if the policy names it. A registry only if the policy names it. A person must know the remaining risk (limit 1) | Permit `github.com`, as in the example of SPEC.md section 5: a list of hosts cannot separate two accounts, so code can push data to an account of an attacker | **User** |
| I6 | Where do the four tools operate? | The loop operates outside the container. All four tools, also read, write, and edit, operate in the container through `SandboxPort.exec` | Read and write on the host: a link that changes between the decision and the operation can lead outside the worktree (T8, T9 of the threat model). The loop in the container: it would need the run key | Review |
| I7 | Open-source gateway or own gateway? | A small own gateway, only for the two formats of GW-4 | **LiteLLM**: its default reservation is [not a hard limit][l-res]. It settles a cancelled request with the input cost and a failed one with zero, but GW-9 needs the full reservation if the cost is not certain. Its [strict mode][l-strict] is better but does not change this rule. It also needs its own database | **User** |
| I8 | What does the gateway receive? | The two native formats on two local HTTP paths. The own loop has the two provider adapters (GW-4). The gateway has the strict request check, the prices, and the usage reader for each format. An M3 engine can then use the same paths | A neutral format in the gateway: M3 engines cannot send it. `docs/architecture.md` places the adapters in the gateway, so that line must change | Review |
| I9 | One process or two for the gateway? | A module in the process of each `harness run`, reached only through HTTP on `127.0.0.1` with a run key. All processes use one ledger file, so the daily limit applies to all runs. This agrees with foundation F2 (no background process) | A separate process now: it needs its own start, stop, and recovery. The agent is in a container in both cases | Review |
| I10 | How is the upper limit of the input calculated (GW-3)? | First call: the bytes of the request plus a fixed addition for each model. Later calls: the input and output tokens that the provider reported for the unchanged start of the conversation, plus the bytes of the new content. Never more than the context window | Only a count endpoint: Anthropic calls its result an [estimate][an-count]. OpenAI describes its [count][oa-count] as exact, but two rules make the gateway more complex | Review |
| I11 | Which day does the daily budget use (POL-7)? | The UTC day of the reservation. The gateway sets it, not the caller | The local time zone: the day changes when the person travels or when the clock changes | **User** |
| I12 | Which aliases can a protected repository use under Canadian data rules? | None, until a qualified person decides. See the next section | Use a US alias with a contract only: this is a legal decision, not a technical one | **User and a qualified person** |
| I13 | Which secret scanner (SEC-6)? | gitleaks, with a locked version and hash, as in CI. If it is absent or different, the run does not start | The 13 patterns of `hideSecrets`: they hide values in output and are not made to find all secrets in files | Review |
| I14 | What can a person do with a false alarm of the scan? | An exception for one fingerprint, in a protected file that comes from the target commit | No exception: RunOtter itself has false secrets in its tests, so it could never use a run. `--force`: it hides a real secret | **User** (new rule) |
| I15 | Which identity opens the PR? | A GitHub fine-grained token for one owner and only the selected repositories, with write access to contents and pull requests ([GitHub][gh-pat]). The person makes it | A GitHub App: a better separation of person and agent (GIT-4), but more setup. Examine it for M3, when review comments start child runs | **User** |
| I16 | Where are the provider keys and the git token? | The folder `~/.harness/credentials/` with mode 0700, and files with mode 0600. The rules are the same as for the signing key of foundation F3. The configuration contains only the names | The macOS keychain: a better protection at rest, but a different implementation for Linux. An environment variable: each child process can inherit it | **User** |
| I17 | How is the real acceptance shown? | Two tests. The automatic test uses real containers, a scripted provider, and a local Git host. A supervised test uses one real model and one private sample repository, with a limit of 5 USD | Only the automatic test: it does not show that a real model can do the task. Only the real test: CI cannot repeat it | **User** (cost, repository) |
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

The dependency rules of `docs/architecture.md` do not change. `scripts/boundaries.ts` permits these packages now.

| Package | Can import | Contents of this part | New production dependency |
| --- | --- | --- | --- |
| `contracts` (extended) | None of the other packages | The port changes below, new schemas, contract suites, fakes | None |
| `runtime/src/sandbox/` | `contracts` | Docker driver, sidecar control, question channel | None |
| `runtime/src/secret-scan/` | `contracts` | Start of gitleaks, reading of its report, exceptions | None. gitleaks is an external program |
| `runtime/src/publication/` | `contracts`, `verification` | GitHub implementation of `GitHostPort`, PR text, PR reader | None (`fetch`) |
| `runtime/images/` | None | Files of the sandbox image and the sidecar image | None in the packages. The base image has a locked digest |
| `runtime/src/context/` | `contracts`, `verification` | Context manifest and organization repository, for each engine | None |
| `verification/src/checks-file.ts` | `contracts` | Reader of `checks.yaml`, from `repo-harness` (I18) | `yaml`, which `repo-harness` uses now |
| `verification/src/container/` | `contracts` | Verification in a container, red-green proof, repair input. It gets a `SandboxPort` as an argument and does not import `runtime` | None |
| `gateway` | `contracts` | HTTP paths, request check, ledger, prices, usage readers | None. `node:sqlite`, if the person accepts foundation F1. Only the gateway opens its file `budget.db` |
| `engines/own-loop` | `contracts` | Loop, two provider adapters, four tools, compaction | None. No SDK of a provider, because its automatic retries can send a call with no reservation |
| `cli` | All | Connects the implementations to the ports | None |

An `engines/own-loop` that needs the gateway gets only `baseUrl` and `runKey`. It gets the sandbox only through a tool port. It must not get a provider key, a git token, or a Docker socket.

## Interfaces that exist, and what must be added

### `SandboxPort`

It has `create`, `exec`, `remove`, and `list`. `create` refuses a second container for the same run. The specification has an image digest, a workspace, read-only paths, a list of hosts, and limits.

| Missing | Why | Proposed addition |
| --- | --- | --- |
| A purpose | A run needs an implementation container and a verification container. A driver needs a third one (VER-13) | `purpose: implementation, verification, or driver`. One active container for each run and purpose. `candidate_sha` is mandatory for the last two |
| Input of a command | `write` must not put file contents in the arguments | `exec` gets `stdin` as bytes |
| Output as bytes, with a limit | A text can change bytes, and a very large output can fill the memory | `stdout` and `stderr` as bytes, `truncated`, and the hash of what was kept |
| Time | VER-12 needs times from outside | `started_at` and `duration_ms` from the harness |
| The reason of an end | A time limit has no exit code | `end: exited, timed-out, memory-limit, or container-lost` |
| `stop` and `copyOut` | VER-12 permits a copy only after the stop | `copyOut` refuses a container that operates. It gives an archive as data, with a size limit and a limit for the number of files |
| `copyIn` | The verification must not mount a folder of the host | `copyIn` operates only before the first start |
| Network phase | VER-3 needs setup with a registry and checks with no network | `setNetwork(open or closed)`. After `closed`, `open` is refused for this container |
| Remaining processes | A process of an earlier command can change the next one | `endProcesses` stops all processes of the agent user. If one stays, the container starts again |
| Masked paths | POL-22 also applies to the sandbox | `masked_paths`: the container sees an empty file or folder |
| A safe end | The file list of SBX-10 starts after `remove` | `remove` returns only after no process of the container can write to the worktree |
| Installation | `stop --all` and recovery must not touch other containers | `list` gives only containers of this installation, also after a crash of the process that made them |
| Stop from outside | RUN-13 and RUN-19 | `exec` gets an `AbortSignal` |

### `GatewayPort`

It has `openRun`, `reserve`, `close`, `reconcile`, and `openReservations`. The type of `body` in a request is not known, and no operation sends a call.

| Missing | Why | Proposed addition |
| --- | --- | --- |
| The call itself | GW-1 | Two HTTP paths. The port gets `start` and `stop` of the local server. Only the server calls `reserve` and `close` |
| Provider, address, region, and highest prices for each alias | GW-3, GW-6, GW-8 | An alias entry with `format`, `base_url`, `region`, `snapshot`, `context_window`, `input_addition`, `data_label`, and a price row |
| The kinds of tokens in `model.call` | A cost cannot be calculated again from the log | Counts for input, cache write, cache read, output, and reasoning, and the version of the price list |
| A journal | The gateway must not import the event log | `BudgetJournal.append(event)` as an argument, supplied by the CLI |
| The end of a run | `run.finalized` needs no open reservation (EVT-10), and `harness stop` is a different process | `closeRun(run_id)`: settles or releases each open reservation. It can be repeated, and it operates on the ledger with no HTTP server |
| `day` from the caller | A caller could select a different day | Remove it. The gateway uses its clock (I11) |

### Other interfaces

| Interface | State | Addition |
| --- | --- | --- |
| `EngineAdapter`, `EngineSession`, `Delivery`, `RunContext` | Provisional until the experiment | `RunContext.tools`: a narrow port for the four tools, connected to the sandbox by the CLI. No other change before the experiment |
| `Feedback` | Has `failed-check` and `verification-denied` | None for VER-10 |
| `EvidencePort`, `FileEvidenceStore` | Complete for M2 | None. A test must show that no container has a path to the store |
| `GitHostPort` | Complete for GIT-1 and GIT-2 | None. The first real implementation must pass the same suite as the fake |
| `runCommand` (host) | M1 only | Not used for a run |
| `redGreenProves`, `TestEnd` | Exist | The reader of a test report that gives a `TestEnd` |
| `checks.yaml` | Version 1 | Version 2 with `proofs` (X5) |
| `check.result` | Needs an integer exit code | See X4 |

## Work package 1: sandbox

Requirements: SBX-1 to SBX-8, POL-16, RUN-5.

### Container

1. The image name must contain a digest. The driver refuses a tag. It compares the digest of the local image and records it (SBX-7). It never downloads an image during a run.
2. The container has a read-only root file system, a small temporary folder with a size limit, no capabilities, `no-new-privileges`, the default seccomp profile, a user that is not root, an init process of a different user, and limits for CPU, memory, processes, and time ([options][d-run]). The swap limit is the same as the memory limit.
3. It mounts only the worktree. It has no Docker socket, no home folder, and no variable of the host environment (SBX-2).
4. In `planning`, the full worktree is mounted read-only (RUN-3). In `running` and `repairing`, a new container gets write access.
5. Each container, network, and volume has labels with the installation ID, the run ID, and the purpose. After a crash, the runtime finds them by label. It removes only objects with its own installation ID.

**S1, protected paths.** A read-only mount has three weak points. Each one needs a test:

- A path that does not exist, for example `Jenkinsfile`. Docker needs a place for the mount, and this can make an empty file in the worktree. The driver must give the list of these places to the file list of SBX-10, which must ignore an empty one.
- A folder above the protected path. If the agent can rename `.github`, a new `.github/workflows` is not protected. **To test.**
- Different letters. On the file system of macOS, `.HARNESS` can be the same folder as `.harness`, but the mount protects only one name. **To test.** If the write succeeds, use the alternative of I3.

**S2, second control.** The diff guard fails each candidate commit that changes a protected path (RUN-8). The checks come from the target commit. Thus a write that goes around the mount cannot change the checks of the run.

**S3, excluded files.** `bash cat .env` goes around the gate. The driver masks each existing path that `BASELINE_READ_EXCLUSIONS` excludes. The mask exists only in the container. The file on the host stays, so the file list of SBX-10 reads the real content. A test must show that a mask never becomes a change or a deletion in the candidate commit.

### Proxy

1. Each run has its own internal network with the gateway mode `isolated`. Only the agent container and the sidecar are on it. The sidecar has a second network only if the list of hosts is not empty.
2. The proxy accepts only `CONNECT` to port 443 for an exact host name. It refuses an IP address, a name with a wildcard, a different port, and plain HTTP.
3. The proxy resolves the name itself. It refuses the request if one of the addresses is private, local, link-local, multicast, or a metadata address, for example `169.254.169.254` or `fd00:ec2::254`. It connects to the address that it examined, so a second DNS answer has no effect.
4. The TLS server name must be the same as the `CONNECT` host. A connection with no server name, or with an encrypted name that hides it, is refused.
5. The sidecar has limits for connections, time, and bytes. It reports the host, the decision, and the byte counts. It does not read the content.
6. The allowlist comes from the policy snapshot at the start. A revocation (POL-17) closes connections and can only remove a host.

### Question channel

1. The client `harness ask` is in the image. It sends one HTTP request to a fixed address of the sidecar.
2. The sidecar has no port to the host. The harness opens the standard input and output of the sidecar and reads messages there.
3. There are two message types: `question` with a text and `blocking`, and `answer` with a text or `no-answer`. Each other type, an unknown field, a text above 8 KB, and a question above the policy limit are refused. The harness adds the run ID. The container cannot give it.
4. The run controller records the events and the wait (RUN-23, RUN-29). The channel makes no decision.
5. If the runtime removes the container during the wait, the open `harness ask` command ends. The answer then comes in the `recovery` delivery (ENG-11).

## Work package 2: independent verification

Requirements: VER-1, VER-3, VER-10, VER-12, VER-13, RUN-7, RUN-9, RUN-14.

1. The engine stops. The runtime removes the implementation container (`remove`). A repair starts with a new one. Then the foundation part makes the candidate commit (RUN-7, SBX-10).
2. The host controls operate with no code of the commit: changed paths, affected modules (RUN-18), protected paths and tests (RUN-8), the list of VER-6, and name collisions. A condition can stop the run here.
3. The runtime makes a **new** container for this commit (VER-1). It copies in the clean checkout, and the verify scripts of the target commit. It mounts no folder of the host. It has a different network and a different sidecar than the agent.
4. For `setup`, the network is open only to the hosts of the policy. Then `setNetwork(closed)` applies before the first check (VER-3). A host for a check needs its own entry in the policy (X6).
5. Each command is a separate `exec`. After it, the harness records the end, the time, and the output hash from its side. Then it ends all remaining processes. If they do not stop, the container starts again.
6. A driver of a verify script that needs the origin `harness` operates in its own container, with no code of the commit. It can reach only the application port. In all other cases, the origin is `candidate` (VER-13).
7. The container stops. Only then does the harness copy the named output files. It reads the archive as data: no links, no devices, no absolute paths, no `..`, and limits for size and count (VER-12, SEC-3).
8. The harness calculates each hash, hides secrets, and writes to the evidence store. It then writes one `check.result` for each check (RUN-36).
9. The harness removes the container. A new commit starts at step 1, and earlier evidence is stale (VER-4). After a crash, a new container does `setup` again, and then only the checks with no result in the log.

**Red-green proof (RUN-14).** The harness uses two new containers: one with the target commit plus the test file of the candidate commit, and one with the candidate commit. The test file must have the same hash in both. The first must end with `assertion-failed` and the second with `passed`. A build error, an import error, a time limit, no report, or an unknown report gives no proof. The origin is always `candidate`, because the test executes code of the commit. The PR must say this.

**Completion (RUN-9).** The run is complete only if each check passed and each criterion has its named proof for the current SHA. A message of the agent is never a proof.

**Repair input (VER-10).** The function gets only failed checks and failed verify scripts of the current SHA, and the reason of a person who denied. It keeps the start and the end of a long output and says how much is absent. It cannot get the output of an evaluation verifier, because its type has no field for it.

## Work package 3: gateway and own loop

Requirements: GW-1 to GW-11, CTX-3 to CTX-5, CTX-8.

### One model call

1. The server finds the run by the run key. A key is random, has a short life, applies to one run, and is stored only as a hash (GW-2).
2. When the run opened, the gateway settled or released each reservation from before a crash (GW-10). It did this one time, while the process had the lock of the run. Thus it never closes a call that operates now.
3. It examines the request with a strict schema. It refuses an unknown field, no maximum output (GW-11), a model that is not a permitted alias (GW-6, GW-8), a tool on the server side that the policy does not name (GW-5), automatic use of a different model, a different service level or region than the alias, and a cache time with no price. For the OpenAI format, `store` must be false.
4. It applies the redaction hook (GW-7), and then calculates the maximum cost of the **changed** request.
5. One SQLite transaction with an immediate write lock compares the run limit and the daily limit with all open and settled amounts, and writes the reservation (GW-3).
6. It appends `budget.reserved` to the log. **It sends nothing before this append is complete.**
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

**Crash.** The ledger and the event log are two files, so one transaction cannot contain both. The rules are:

- A reservation in the ledger with no `budget.reserved` in the log: nothing was sent. Release it in the ledger.
- A `budget.reserved` with no end in the ledger: settle it in full, not certain.
- An end in the ledger with no event: append the event again, with the same idempotency key.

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

   In `planning`, only `read` is available. `shell.exec` has the class write (POL-20). The final message of `planning` is one JSON object: a plan or a question. The loop gives a question directly to the runtime, because `harness ask` cannot operate there (foundation G10).
4. **Incomplete calls.** A tool call operates only after the complete response, with valid arguments. A stopped stream starts no tool.
5. **Compaction (CTX-4).** A fixed rule, with no model call. The goal, the criteria, and the approved plan stay word for word, because the loop makes them again from the log. The rule first makes the oldest tool results shorter, then removes the oldest complete pairs of call and result. If the required parts alone are too large, the run fails with a clear cause. Compaction by the provider is off.
6. **Size (CTX-5).** The loop records the estimated size of the supplied context for each call, apart from the use that the provider reports.
7. **Recovery.** The loop does not keep its own state file. It starts again from a `recovery` delivery.

## Work package 4: secret scan and publication

Requirements: SEC-6, RUN-10, GIT-3.

**Secret scan.** It operates in `preparing`, after the foundation part made the worktree and before a container or a model call starts.

1. The harness compares the version and the hash of gitleaks. It uses the configuration of the harness, not a configuration, an ignore file, or a comment of the repository.
2. It reads the files as data, with no git operation and with no link followed.
3. A finding, an error, a time limit, or a report that is not valid stops the run. The run goes to `failed`.
4. The event contains the rule, the path, the line, and a fingerprint. It never contains the value.
5. The result contains a list of paths. A path with a permitted finding (I14) gets `secret_found`, so the agent cannot read it (POL-22).
6. Before publication, the scan operates again on the changed files of the candidate commit. This is a proposal, because SEC-6 needs only the first scan (X9).

**Publication.** Only the orchestrator does it, after RUN-36 permits it.

1. It asks the gate for `git.push` and `pr.open`, as in foundation F7.
2. The owner, the repository, and the branch come from the run record. They never come from the worktree, from the agent, or from a git configuration.
3. It reads the remote branch. If the branch has the candidate SHA, the push is complete. If it has an unexpected SHA, the run stops. It never forces a push.
4. It pushes from the private git folder. The token is not in the arguments, the address, the log, or a container.
5. It looks for an open PR of this branch before it makes one, because a crash can occur after the first request (RUN-12).
6. The PR contains the items of RUN-10, and a table with each criterion, its proof, the result, the origin, the environment, and the hash. The evidence store is local, so the PR must say that a reader cannot open it. The explanation of the agent is in its own part, with a label, a size limit, hidden secrets, and no active mention.
7. It appends `publication.completed`, and then the run goes to `pr_open`.

**PR reader (GIT-3).** While the runtime operates, it reads each PR in `pr_open` each five minutes, and also for `harness status` and `harness inbox`. It uses conditional requests and waits longer after a rate limit. It records only changes. It starts no run.

## Work package 5: M2 acceptance test

One command makes a sample repository with a known bug, starts all parts, and shows each condition of SPEC.md section 11. The provider and the Git host are local programs. The containers are real.

| Condition of SPEC.md | How the test shows it |
| --- | --- |
| Repair with a red-green proof and a PR | The scripted provider reads the file, edits it, and adds a test. The local Git host contains the branch and the PR with all items of RUN-10 |
| A push to `main` gets deny | The orchestrator asks for a push to `main`. The log contains the action, deny, and the rule ID. The remote `main` did not change (X7) |
| Replaced `.git`, nested repository, `.GIT` | The scripted provider makes each one with `bash`. No marker file exists on the host. The foundation part owns the control, and this test uses it |
| A commit that writes its own proof | The first candidate commit prints a false success, writes false report files, tries to change the result, and stops with code 0. The recorded data comes from outside, and the origin is `candidate` |
| One repair cycle | The first commit fails a check. The second commit passes. The log contains exactly one repair |
| The run continues after a stop | The test stops the harness process in `running`, in `checking`, and between the push and `pr_open`, and then uses `harness run --continue` (foundation F6). The end state is the same, with one branch, one PR, and one settlement for each reservation |
| `harness policy test` | The command operates in the sample repository |

**Supervised test (I17).** The same task with one real model for each format, and one private repository. It needs a separate approval for the cost, the model names, the token, and the repository. It also compares the reported input tokens with the upper limit of I10.

## Gaps and contradictions in SPEC.md

This plan does not change SPEC.md. A person must approve each text.

| ID | Problem | Proposed text |
| --- | --- | --- |
| X1 | SBX-1 gives each run "its own container". VER-1 and VER-13 need more | SBX-1: "Each run must have its own containers. At one time, a run has a maximum of one implementation container. The verification containers of VER-1 and the driver containers of VER-13 are separate. The runtime must remove all of them when the run stops." |
| X2 | SBX-2 cannot make a path read-only that does not exist, or that has different letters | Add to SBX-2: "If a protected path does not exist, the sandbox must prevent its creation where the container runtime permits this. The diff guard (RUN-8) must find each change that the sandbox did not prevent." |
| X3 | The policy example permits `github.com` for `net.fetch`. SBX-5 says that the container cannot push. A list of hosts cannot separate accounts | Add to SBX-3: "The proxy must refuse the hosts of Git services for an implementation container, also if the policy names them. A permitted host can receive data from the container. The approver must see the list of permitted hosts." Remove `github.com` from the example |
| X4 | `check.result` needs an exit code. A time limit, a memory limit, or a lost container has none | Add to VER-12: "If a command has no exit code, the record must contain the cause: time limit, memory limit, or container lost. Such a result is a failure (VER-18)." The schema gets `end` and `duration_ms` |
| X5 | RUN-14 does not say how the harness starts one test file, or how it knows an assertion from an import error | "The file `checks.yaml` can contain `proofs`. Each entry has an ID, a command that gets the path of one test file, a time limit, and a report format. If the report does not show an assertion failure, there is no proof." |
| X6 | REPO-12 permits an installation in the verification. VER-3 says that the network is off | Add to VER-3: "During `setup`, the container can use the hosts of the policy allowlist. Before the first check, the network must be off. A check can use only a host that the policy names for checks." |
| X7 | RUN-14 says "base commit". RUN-28 says that the target commit is the base. The acceptance test needs a `git.push` decision, but the own loop has no such tool | RUN-14: replace "base commit" with "target commit (RUN-28)". Section 11: "A request for a push to `main` gets the decision deny in the event log." The acceptance test sends this action to the gate itself (foundation F7) |
| X8 | No place names the image of the sandbox | Add to the policy: `sandbox: { image: "<name>@sha256:<digest>", cpus, memory_mb, processes }`. A lower layer can only decrease a limit |
| X9 | SEC-6 has no rule for a false alarm, and no scan before the publication | Add to SEC-6: "A person can permit one finding by its fingerprint, in a protected file. The runtime must read this file from the target commit. Before publication, the runtime must scan the changed files of the candidate commit. A finding prevents the publication." |
| X10 | RUN-9 needs the proof of each criterion before the PR, but a proof can be a review by a person | Add to RUN-9: "A criterion with the proof `human-review` stays open. The PR must list it as open. It does not count as shown." |
| X11 | RUN-8 says that a protected path fails the run. RUN-17 says that a failed check goes to `repairing` | Add to RUN-8: "This failure is not a failed check. The run goes to `failed` with no repair cycle." |
| X12 | `tool_seconds` is 120, but `harness ask` can wait 60 minutes | Add to RUN-23: "The wait for an answer does not count for the time limit of the tool call. If the container was removed during the wait, the answer comes in the recovery delivery." |
| X13 | The daily budget has no time zone | Add to GW-3: "The day is the UTC day of the reservation." (I11) |
| X14 | A2 is the default minimum (ASR-1), and A0 needs the PR checks (ASR-10). VER-9 examines these settings only in M3. Thus no M2 run can have A2 | Section 11, M2: "For M2, `GitHostPort.readProtection` must confirm that the harness check is a required check in the sample repository. The audit report of VER-9 stays in M3." |
| X15 | With a personal token, the author of an agent PR is the person. GIT-4 cannot separate them by name | Add to GIT-4: "If the agent and the person use the same account, the port must use the IDs of the objects that the harness made. All other objects have an unknown author, which cannot start a run." |
| X16 | SBX-4 has no limit for disk space. A bind mount can fill the disk of the host | Add "disk space" to SBX-4: "If the container runtime has no such limit, the runtime must measure the size and stop the container." |

X11, X14, and X15 can change the state machine or the levels. Examine them first, together with the foundation plan. X12 completes foundation G10.

## Interfaces needed from the foundation plan

| # | Need | Used by |
| --- | --- | --- |
| N1 | `append(event, idempotency key)` that is durable when it returns and hides secrets first (EVT-4) | All |
| N2 | `gate(action)` with a decision, a rule ID, and an action digest, and a wait for `ask` | Own loop, publication |
| N3 | A policy snapshot with aliases, hosts, limits, and image, and a signal for a revocation | Sandbox, gateway |
| N4 | A worktree with no git data, and its file list. It must accept a list of mount places and of masked paths (S1, S3) | Sandbox |
| N5 | `makeCandidate(run)` that gives a SHA. It must require that no container of the run operates | Verification |
| N6 | A clean checkout of a SHA as a folder or an archive | Verification |
| N7 | A push of one SHA from the private git folder to a given address, with a credential that is not in an argument | Publication |
| N8 | A run controller that calls the parts, changes the state, and counts steps, time, and repair cycles | All |
| N9 | A function for pending questions, and an answer or "no answer" | Question channel |
| N10 | One abort signal for each run, for `stop`, limits, and revocation | All |
| N11 | The recovery order: containers first, then reservations, then the PR | All |
| N12 | The organization configuration, with the prices, the aliases, and the location of the organization repository | Gateway, CTX-8 |
| N13 | One selected SQLite driver, and one state folder | Gateway |

### What the foundation plan needs from this part

| Need of the foundation plan | Answer |
| --- | --- |
| `remove` and `list` | Yes, in the table of `SandboxPort` |
| Close all reservations of a run, repeatable | Yes, `closeRun` |
| Question channel | Yes, WP 1 |
| A scan that gives paths | Yes, WP 4 |
| An own loop that can wait for the gate | Yes, WP 3 |
| Verification that reads the private git folder | Yes. The clean checkout comes from `GitReader.open` (N6) |
| A new place for the reader of `checks.yaml` | `verification` (I18) |
| An engine that makes `.git` itself | A read-only empty entry with the name `.git` in the container is possible with the mounts of commit 5. Decide after the experiment, because this entry can also stop an engine |

**Agreement that is necessary.** The gateway owns the budget ledger, and the event log owns the history. The foundation plan does not say who owns the ledger. `docs/architecture.md` assigns budgets to the control plane, so that line must change. The foundation rule "only `runtime/src/log/` opens the database" applies to `log.db`, not to `budget.db`.

### Work that still has no owner

The foundation plan gives a list of work with no owner. This plan takes the red-green proof, SEC-6, the publication with the Git host port, the context manifest (CTX-1, CTX-2), and the organization repository. These items stay open, and M2 cannot pass without the first two:

- `harness run`, which connects all parts (RUN-1, RUN-35). Proposal: commit 21, after both parts.
- The assurance level of a run (ASR-1 to ASR-3), and `prChecks` (X14). Proposal: also commit 21.
- `harness policy revoke` (POL-17), and the removal of old evidence and run folders (VER-11). The person must decide if M2 needs them.

## Commits

Each commit has its tests. A commit with the mark **D** needs Docker. Commits 1 and 2 are **one common step** with commits 1 to 3 of the foundation plan: one session makes one list of contract changes for both plans.

| # | Stream | Contents | Main requirement IDs |
| --- | --- | --- | --- |
| 1 | S | The approved changes of SPEC.md and of the architecture document, and the ADRs for the decisions | – |
| 2 | S | Contracts: ports, schemas, contract suites, and fakes. Empty packages, all entry points, and the lock file. The reader of `checks.yaml` moves (I18). The scripted provider, in a folder that only tests can import | SBX-1, VER-12, GW-3, RUN-14 |
| 3 | SB | Docker test of the assumptions in S1, the network mode, and the exit codes. **D**. Its result can change I3 and I4 | SBX-2, SBX-3 |
| 4 | SB | Docker driver: create, exec, limits, labels, removal, digest. **D** | SBX-1, SBX-4, SBX-6, SBX-7, POL-16 |
| 5 | SB | Mounts, masks, copy in, stop, copy out, end of processes. **D** | SBX-2, SBX-5, VER-12 |
| 6 | SB | Proxy as a program with no Docker, and its tests | SBX-3 |
| 7 | SB | Sidecar, internal network, and network phases. **D** | SBX-3, SBX-6, VER-3 |
| 8 | SB | Question channel and client. **D** for the last test | SBX-8 |
| 9 | VC | Verification in a container, with the fake sandbox and then the real one. **D** for the last test | VER-1, VER-3, VER-12, VER-13 |
| 10 | VC | Test report reader and red-green proof | RUN-14 |
| 11 | VC | Completion rule and repair input | RUN-7, RUN-9, VER-10 |
| 12 | GA | Prices, alias configuration, upper limit, and strict request check | GW-4 to GW-6, GW-8, GW-11 |
| 13 | GA | Ledger with atomic reservations, and recovery | GW-3, GW-9, GW-10 |
| 14 | GA | HTTP server, run keys, stream reader, and redaction hook | GW-1, GW-2, GW-7, GW-9 |
| 15 | OL | Neutral messages and the two provider adapters of the loop | GW-1, GW-4 |
| 16 | OL | Four tools through the tool port | RUN-5, SBX-6 |
| 17 | OL | Loop, prompt order, organization rules, size, compaction, and recovery. Context manifest in `runtime/src/context/` | CTX-1 to CTX-5, CTX-8 |
| 18 | PB | Secret scan | SEC-6 |
| 19 | PB | GitHub implementation of the port, with a local test server | RUN-10 |
| 20 | PB | PR text, publication, and PR reader | RUN-10, GIT-3 |
| 21 | S | `harness run` with all connections, and the own loop in the engine contract suite | RUN-5, GW-1 |
| 22 | S | Automatic acceptance test. **D** | All of this part |
| 23 | S | Threat model, M2 report, and the supervised test after a separate approval | – |

Each stream is one PR or two small PRs. No PR contains two streams.

## Work in parallel

Commits 1 and 2 come first and need one session, together with commits 1 to 3 of the foundation plan. After a person merged them, these five streams can operate at the same time. They also do not share files with the foundation streams A, B, and C:

| Stream | Only these files | Waits for |
| --- | --- | --- |
| SB, sandbox | `packages/runtime/src/sandbox/`, `packages/runtime/images/`, and their tests | Commit 2 |
| VC, verification | `packages/verification/src/container/`, and its tests | Commit 2, and foundation stream A for `GitReader`. The last test of commit 9 waits for commit 7 |
| GA, gateway | `packages/gateway/` | Commit 2, N13 |
| OL, own loop | `packages/engines/own-loop/`, `packages/runtime/src/context/`, and their tests | Commit 2. Commit 17 also waits for the experiment |
| PB, scan and publication | `packages/runtime/src/secret-scan/`, `packages/runtime/src/publication/`, and their tests | Commit 2. The real push waits for N7 |

Rules for the sessions:

- After commit 2, no stream changes `packages/contracts`, the root configuration, `pnpm-lock.yaml`, `docs/architecture.md`, or `scripts/`. A change of a contract is its own small PR, and each stream then takes it from `main`.
- `docs/trace.md` is a generated file. Each stream makes it again after it takes `main`. Never merge it by hand.
- Commit 2 makes a separate entry point for each folder of `runtime`, so that no two streams change one `index.ts`. The foundation part also uses `runtime`.
- On one computer, only one session uses Docker for tests that measure time.
- `packages/verification/src/git.ts` and `private-git.ts` belong to foundation stream A.
- Five streams are possible, not necessary. If the person wants fewer PRs at one time, start with SB, GA, and foundation A and B: the other parts wait for them.
- Commits 21 to 23 need one session, after all streams of both plans.

## Tests

The contract suites operate on the fake and on the real implementation. Tests that need Docker have their own command, and CI has a separate job on Linux. A test that needs Docker must fail if Docker is absent. It must not be skipped without a message. The behavior of the macOS file system needs a test on macOS, because the Linux job cannot show it.

### Sandbox

- **Files:** a write to each protected path, through a link, a hard link, a rename of the folder above, a path that does not exist, and different letters. The sandbox prevents it, or the diff guard fails the commit. The test records which one.
- **Contents:** no home folder, Docker socket, key, token, git data, or host variable is in the container. A marker value in each place on the host is not found.
- **Limits:** too many processes, too much memory, too much disk space, endless output, and a process that ignores the stop signal. The host stays available, and the container is removed.
- **Network with an empty list:** direct TCP, UDP, DNS, IPv6, the gateway address, `host.docker.internal`, and the containers of a different run do not operate.
- **Proxy:** a host that is not in the list, an IP address, a name with a dot at the end, a name with different letters, a different port, a server name that is different from `CONNECT`, a name that resolves to a metadata address, and a name whose second DNS answer is private.
- **A push to a different account on a permitted host:** a local Git host has the accounts `owner` and `attacker`. (1) With the rule of X3, both pushes from the container fail, also if the policy names the host. (2) A control test with the rule off shows that the push to `attacker` succeeds. This shows why the rule is necessary. (3) The orchestrator gets a worktree with a remote of `attacker` and still pushes only to `owner`.
- **Question channel:** an unknown type, a decision, a false run ID, a very long text, 1,000 questions, and a half message. Only a valid question makes an event. An answer that contains "approved" changes no permission.
- **Crash:** a stop after each Docker operation. A restart finds and removes each object of the run, and no object of a different installation.

### Verification

- **Code that forges its own proof:** the commit prints false results, writes a false `check.result`, a false report, and a false evidence file, replaces the test program during `setup`, changes the clock, and stops with code 0. The recorded exit code, time, and hashes come from outside. The origin is `candidate`. No event or evidence item comes from a file of the container.
- **A false exit code:** a process that stops with code 0 after a failed test gives a recorded 0 with the origin `candidate`. The test states this limit. A driver in a different container finds the failure.
- **Late change:** a process stays after its command and changes files or the next result. It ends before the next command.
- **Copy:** `copyOut` before the stop is refused. An archive with links, `..`, an absolute path, a device, a very large file, or a million files is refused and writes nothing outside its folder.
- **New container:** two commits have two container IDs. A file of the first is not in the second.
- **Network:** `setup` can reach the permitted registry. The first check cannot, also through a process that started in `setup`.
- **Red-green:** each value of `TestEnd` on each side. Only `assertion-failed` and then `passed` is a proof. A test that always fails, a test with a different hash, and a report with invalid data give no proof.
- **Repair input:** output of a passed check, of an earlier SHA, and of an evaluation verifier never comes to the agent.

### Gateway

- **Parallel calls at the limit:** 100 calls start together, from several processes, and the budget is sufficient for exactly 10. Exactly 10 get a reservation, and the provider receives exactly 10. The same test applies to two runs with one daily budget, and to a change of the day.
- **Generated sequences:** random orders of reserve, settle, release, reconcile, and crash. The sum of the open and settled amounts never goes above the limit. An actual cost above its reservation is the only exception, and it gives an error.
- **An interrupted stream:** the scripted provider stops after each byte of a recorded stream, in both formats. Before the complete end event, each result is a full settlement that is not certain. No tool operates. A later reconciliation gives the correct difference.
- **Crash:** a stop between each two steps of a call. After the restart, no reservation is open, no amount counts two times, and no call is sent again automatically.
- **Request check:** each forbidden field, an unknown field, no output limit, a tool of the provider, a different model, a second alias, and a false run key. The provider receives nothing.
- **Keys:** a search finds no provider key in the log, an error, a response, or a container.
- **Upper limit:** texts with emoji, Chinese, one letter many times, base64, and large tool definitions. Without a model, the test can compare only the calculation. The supervised test compares it with real numbers.
- **Prices:** all token kinds, the higher price of a long input, and a price list with a missing row, which refuses the call.

### Own loop

- **The same conversation in both formats** gives the same neutral messages and the same tool calls.
- **Tools:** an unknown tool, invalid arguments, two matches for an edit, a denied path, a link that changes after the decision, binary data, and a time limit.
- **Text from a tool** says that the mode changed or that a person approved. The next decision does not change.
- **Compaction:** after many calls, the goal, the criteria, and the plan have the same bytes. No tool result is without its call.
- **Recovery:** a stop after each event. The new context comes only from the log.
- **Organization repository:** not named, named and readable, and named but not readable. The last one starts no run.
- The loop passes the engine contract suite with the same standard as each other engine (ENG-8).

### Secret scan and publication

- **Scan:** a secret in a normal file, a hidden file, and a file with a wrong name. An ignore file, a comment, or a configuration of the repository has no effect. An absent or changed program, a crash, and a time limit start no run. The value is not in the event.
- **Exception:** only from the target commit. The same exception in the candidate commit has no effect.
- **Publication:** a crash before and after each request gives one branch and one PR. An unexpected remote SHA, a closed PR, a merged PR, and a rate limit.
- **PR text:** an explanation with a secret, a mention, a false evidence table, HTML, and 1 MB of text. The evidence table of the harness stays correct and separate.
- **PR reader:** no change gives no event. A comment starts no run.

## Tests with no real model call

1. **Scripted provider.** A local HTTP server for the two formats. A script gives the response for each request, and an unexpected request fails the test. It records the exact bytes that it received. The gateway and the own loop both need it and cannot import each other, so commit 2 makes it.
2. **Recorded streams.** Written by hand from the public description of the [Anthropic stream][an-stream] and the [OpenAI stream][oa-stream]. They contain unknown event types, because a client must accept them. They are test data and have a version. A real recording can replace them after the supervised test.
3. **Faults.** A stop at each byte, a slow stream, a repeated event, two events in one packet, one event in many packets, 400, 401, 429, and 5xx, an error after HTTP 200, a different model name, and no usage.
4. **Clock and random values** come from arguments, so tests do not wait.
5. **Loop tests** use the scripted provider, a fake tool port, and a fake gate. They need no Docker.
6. **A guard for CI:** the test configuration permits only addresses on `127.0.0.1` and contains no key. A test fails if the gateway tries a different address.

The recorded streams show only that the code follows the documentation. They do not show that a provider follows it. Only the supervised test can show this.

## Parts that depend on the engine experiment

| Part | Dependency |
| --- | --- |
| Final `EngineAdapter`, `EngineSession`, `Delivery` | Full. Commits 17 and 21 wait for it |
| `RunContext.tools` | The experiment can show that a vendor engine needs a different way to use the sandbox |
| Gateway paths for a vendor engine | Which fields, background calls, and retries an engine sends, and if each call has an output limit. The own loop does not need this |
| User, `no-new-privileges`, and read-only root | A vendor engine can need a folder that it can write. The own loop does not need this |
| A session in a new container | Only for `resume`. The own loop always uses `recovery` |
| Operation with no `.git` folder | Only for vendor engines |

**Independent of the experiment:** the sandbox core, the proxy, the question channel, the verification container, the red-green proof, the ledger, the request check for the own loop, the provider adapters, the tools, the secret scan, and the publication. SPEC.md still says that M2 starts after the experiment. This plan does not change that rule.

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
10. Docker on macOS and Docker on Linux have different file systems. CI shows only Linux.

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
[gh-pat]: https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens
[opc]: https://www.priv.gc.ca/en/privacy-topics/airports-and-borders/gl_dab_090127/
[p391]: https://www.legisquebec.gouv.qc.ca/fr/document/lc/p-39.1
[cai]: https://www.cai.gouv.qc.ca/protection-renseignements-personnels/information-entreprises-privees/utilisation-communication-renseignements-personnels
