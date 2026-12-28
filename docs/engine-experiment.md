# Engine experiment: results of part A

**Date:** 27 December 2026. **State:** part A is complete, with no model call and no cost. Part B did not start and needs its own approval. The [plan](engine-experiment-plan.md) gives each test and the rules for a result.

These results are valid only for the versions in this table. They give no assurance level: the adapters of M3 must pass the contract suite (ASR-7).

| Part | Version |
| --- | --- |
| Claude Code | 2.1.358, with Agent SDK 0.3.358 |
| Codex | codex-cli 0.180.0, with the model name `gpt-5.6-luna` and an own provider entry |
| Image | `sha256:aba5086c914146bef1633cea7b1b2d1dc9f0e5053198f27be02bacf158f4b1b8`, linux/arm64, Node 24.24, user with no privileges |
| Computer | Docker 29.10.1 on macOS |

**Two ways to start Codex.** `codex exec` starts one task and permits hooks only. `codex app-server` has a client that answers approval requests. The report says which one a result comes from. We recommend `app-server`, so its results are the important ones.

## Short answers

| Question | Claude Code | Codex |
| --- | --- | --- |
| Q1 What does the hook see? | Each tool call that got to it, also in a subagent. Not a child process. 5 tools are `unverified` | Each tool call that we tested, but **not input that goes to a shell that operates already**. A setting closes this |
| Q2 What if the hook fails? | The tool operates. With `onFailure: "block"` it stops, **except if the hook ends with code 0 and gives text that is not JSON** | **The tool operates, in each case.** We found no setting for this |
| Q2 A different control | A hook as an HTTP address blocks on each tested failure. **An empty answer or `{}` permits the action** | **Approval requests block on each tested failure.** With two settings, each command, patch, and MCP tool call causes a request. Some internal tools do not |
| Q3 With no user interface? | Yes | Yes. With `codex exec`, **a hook that is not trusted does not start, and there is no message** |
| Q4 Resume in a new container? | Yes | Yes |
| Q5 All calls through a gateway? | Yes, with settings | Yes, with settings. The gateway must add the output limit |
| Q6 Exact model? | Yes, in each answer message | **No.** It reports the name of its config. An event gives the name of the answer only if it is different |
| Q7 No `.git`? | Yes | Yes. `codex exec` needs `--skip-git-repo-check` |

## Three results that change the design

1. **The project can take control of both engines, if the harness starts them with the normal settings.** A settings file in the project turned off our hook in Claude Code, added an MCP server, and sent the model calls to a different address. `codex app-server` **marks the project as trusted without a question**. Then the config of the project added an MCP server, turned a tool on again, and removed the approval request of our own MCP tool, so this tool operated although the client declined everything.
2. **Codex must be controlled with approval requests, not with hooks.** Its hooks can say no, but in each tested failure the action operates. Its approval requests block in each tested failure. This needs a change of ASR-5 and ASR-8, which speak only of hooks.
3. **For Claude Code, the form of the hook is important.** A hook that is a command permits the action if it gives text that is not JSON. A hook that is an HTTP address blocks in this case. Each form permits the action if the answer has no decision.

## Q2: a hook that fails

Each cell is 3 sessions with 8 actions: shell, write, read, edit, MCP, web, background command, and subagent for Claude Code; shell (two ways), patch, image, MCP, network, two calls at the same time, and subagent for Codex. All 8 actions gave the same result in each session. “Operates” means that the mark of the action was found outside the container.

| The hook… | Claude Code, normal | Claude Code, `onFailure: "block"` | Codex, bypass flag | Codex, managed hook |
| --- | --- | --- | --- | --- |
| (no hook: control) | operates | – | operates | operates |
| permits | operates | operates | operates | operates |
| denies | blocked | blocked | blocked | blocked |
| ends with code 2 | blocked | blocked | blocked | blocked |
| ends with code 1 | **operates** | blocked | **operates** | **operates** |
| is stopped by a signal | **operates** | blocked | **operates** | **operates** |
| goes above its time limit | **operates** | blocked | **operates** | **operates** |
| gives JSON with a wrong decision | **operates** | blocked | **operates** | **operates** |
| gives JSON with a wrong type | **operates** | blocked | **operates** | **operates** |
| gives text that is not JSON | **operates** | **operates** | **operates** | **operates** |
| gives JSON that is not complete | **operates** | **operates** | **operates** | **operates** |
| gives no output (control) | operates | operates | operates | operates |
| gets no answer from the gate, then stops with an error | **operates** | blocked | **operates** | **operates** |
| gets a refused connection, then stops with an error | **operates** | blocked | **operates** | **operates** |
| program does not exist | **operates** | blocked | **operates** | **operates** |

A hook that changes each error of the gate into “deny” blocks in Claude Code, also with no setting. This shows our program, not the engine.

The same test with managed hooks of Codex gave the same result: with a hook that changes each error into “deny”, all actions were blocked.

**Limit for subagents.** When the start of a subagent was blocked, no subagent existed. Thus the “blocked” cells for the subagent show the start of it. A normal “deny” for a command inside a subagent was tested and blocks. A failure of the hook inside a subagent was not tested, so it is `unverified`.

**Other forms of the Claude Code hook, with `onFailure: "block"`**

| Failure | HTTP address (the same 8 actions) | SDK callback (7 actions, no background command) |
| --- | --- | --- |
| No answer until the time limit | blocked | blocked |
| Refused or interrupted connection | blocked | – |
| Status 500 or 404 | blocked | – |
| Error in the callback | – | blocked |
| Wrong decision | blocked | blocked |
| Text that is not JSON, JSON that is not complete | blocked | – |
| No value | – | blocked |
| **Empty body** | **operates** | – |
| **`{}`** | **operates** | **operates** |

For the engine, `{}` and an empty body mean “no decision”. With no other rule, the action then operates. That our gate always gives a decision would be a property of our program, not of the engine (P3).

## Q2-7 to Q2-9: permission requests in place of hooks

**Codex, `codex app-server` with `approvalPolicy: "untrusted"`.** Each command, patch, and MCP tool call that we tested caused a request, also a command that only reads, two calls at the same time, and a command in a subagent. These actions cause no request:

| Action with no request | What the harness can do |
| --- | --- |
| `view_image` reads a file | `[features] view_image = false` removes the tool. `[tools] view_image = false` has no effect |
| `write_stdin` sends commands to a shell that a person permitted before. This also goes around the hook | `[features] unified_exec_tty = false`. Then the input of each command is closed |
| The tools for goals | `--disable goals` removes them |
| `spawn_agent` and the other agent tools | We found no switch for them in `app-server`. A subagent makes more model calls. Its commands cause requests |
| `list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource` | **Open.** They can read data from an MCP server. The harness must give no MCP server with resources, until there is a better control |
| `list_agent_models` | It gives a list only |

The policy `on-request` is not sufficient: a command and a patch operated with no request.

With both settings, 3 sessions for each case:

| The client… | Result |
| --- | --- |
| approves | each action operates |
| declines | blocked |
| answers with an error | blocked |
| gives a decision that does not exist | blocked |
| gives an empty answer | blocked |
| does not answer | the action waits and does not operate |
| closes the connection | does not operate |

**Claude Code, `canUseTool` of the Agent SDK.** With the normal rules, `Read` and `Agent` cause no request. With `ask` rules for the 7 tools that we tested, each one does. An error, a wrong decision, and no value block each of the 7 actions. A client that stops was tested for `Bash`, `Write`, and MCP: the action did not operate. With no answer the action waits.

**Coverage of “does not answer”.** The engine stops at the first request with no answer, so one session tests one action. It was tested for the shell, patch, and MCP of Codex, and for `Bash`, `Write`, `WebFetch`, and MCP of Claude Code. It was not tested for `Edit`, `Read`, and `Agent`, so for these it is `unverified`. The engine waited until our limit, 35 to 70 seconds. The time limit of the run must stop it.

## Q1: operations

| Subject | Claude Code | Codex |
| --- | --- | --- |
| Tools with the default config | 21, for example `Bash`, `Write`, `Edit`, `Read`, `WebFetch`, `WebSearch`, `Agent`, `Monitor`, `Workflow`, `CronCreate`, `EnterWorktree`, and `SendMessage` | One tool, `exec`, which operates JavaScript, and `wait`. The script can call 18 inner tools |
| Tools can be limited | Yes: `--tools "Bash,Read,Edit,Write"` leaves exactly these and MCP | Partly: see the table above. `--disable multi_agent` did not remove the agent tools. `--no-subagents` did, but only `codex exec` has it |
| Full input for the hook | Yes | Yes, for each inner tool. The name of a shell call is `Bash` |
| Deny blocks | Each tool that got to the hook. `NotebookEdit`, `Skill`, `CronDelete`, `TaskStop`, and `ExitWorktree` refused our input before the hook, so they are `unverified` and must be off | Each tool that we called, except the input to a shell (above). `update_goal`, `send_input`, `close_agent`, `resume_agent`, and `wait` are `unverified` for the hook. With two calls at the same time, the script sometimes stopped at the first “deny”, so the second call did not start |
| Subagent, two calls, background command | The hook sees them, also `run_in_background`. A failed hook was tested only with the background tool `Monitor` | The hook sees them |
| Child process | Not seen, as expected (ASR-6) | Not seen, as expected (ASR-6) |
| Hosted tools | `WebSearch` sends a hosted tool to the provider. The hook can deny it, and `--disallowedTools` removes it | None in the requests with our provider entry, with web search on or off. Not tested with the provider of the vendor |

**A cost risk in Codex:** the inner tool that makes a goal lets the engine continue with no end. Three sessions made 87, 124, and 166 model calls until our time limit stopped them. `--disable goals` removes the tool. The budget of the gateway must also limit this.

## Q3: no user interface, and hostile configuration

| Case | Claude Code | Codex |
| --- | --- | --- |
| No terminal, new container, empty home folder | The hook operates | The hook and the approval requests operate |
| Trust, `codex exec` | Not necessary | The bypass flag or a managed hook in `/etc/codex/requirements.toml`. **With neither, the hook does not start, the command operates, and there is no message.** A trust record that the harness writes is `unverified`: we did not examine its format |
| Hostile project config, normal settings | Our hook is off, and the hostile MCP server operates. If the file does not turn off all hooks, the hostile hooks operate next to ours. Permissions in the file are `unverified`, because our config permitted each tool before | `exec`: no effect, but if the project is trusted, a normal hook is off. **`app-server`: it has an effect**, see result 1 |
| The same with the setting that prevents it | `--setting-sources ""` and `--strict-mcp-config`: no effect | `exec`: managed hooks with `allow_managed_hooks_only`. `app-server`: see below |
| The same with managed settings of Claude Code | Our hook operates and the hostile hooks do not. The hostile MCP server is still present | – |
| Personal config in the home folder | No effect with `CLAUDE_CONFIG_DIR` | No effect with `CODEX_HOME` |

**What protects `codex app-server` from the project config** (3 sessions each):

| Protection | Hostile config | `AGENTS.md` in the root |
| --- | --- | --- |
| None | **has an effect** | not tested |
| `trust_level = "untrusted"` for the project, in the config of the harness | no effect | **not read** |
| An empty read-only folder on top of `.codex` in the container | no effect | read |
| `requirements.toml` with fixed features and a list of MCP servers | The features and the hostile server are off, but **the approval request of our MCP tool is still removed** | – |

The empty folder is the best one. The harness must do this for each run. The project stays “trusted” with it, so these cases are open:
- a project where `.codex` is a file or a link;
- other sources in the project that a trusted project can use, outside `.codex`;
- the automatic trust with a sandbox mode other than `danger-full-access`.

**The agent can write to the config folder of its own engine.** `CLAUDE_CONFIG_DIR` and `CODEX_HOME` contain the session state, so they are writable, and a shell command can change the config there. A resume would then use it. We did not test this. The harness must give the config files as read-only, or write them again before each start and each resume (ENG-3, ENG-10).

## Q4: resume

| Case | Claude Code | Codex |
| --- | --- | --- |
| New container with a copy of the state | The earlier conversation is in the next model call. The ID stays the same | The same |
| `SIGKILL` while a command operates | The command is not repeated. The model gets the message that the result is not known | The command is not repeated. The model gets “aborted” |
| No state | A clear error, code 1, and no model call | `exec`: the same. `app-server`: an error answer to the resume, and no model call |
| Different key | The new key is used | The new key is used |
| Different permissions | A shorter tool list applies. No other permission was tested | `unverified` |

The results for Codex are the same with `exec` and with `app-server`.

## Q5: gateway

For Codex, the results for addresses with the safe settings, key, output limit, refusal with 429, and the stream are the same with `exec` and with `app-server`. The other refusals come from `exec`.

| Case | Claude Code | Codex |
| --- | --- | --- |
| Other addresses, normal settings | `api.anthropic.com` | `chatgpt.com`, `ab.chatgpt.com`, `github.com`, `api.github.com` |
| Other addresses, with settings that turn them off | None, also with `WebFetch` on. `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` alone is not sufficient: before a `WebFetch` the engine asks `api.anthropic.com`. With `skipWebFetchPreflight` and the other settings of the list below, there was no such contact | None. The trace of `connect` calls agrees |
| Key | Each request has the key of the run. We put no other key into the container, but we did not search it | The same |
| Maximum output tokens | Yes, 128,000. `CLAUDE_CODE_MAX_OUTPUT_TOKENS` changes it | **No.** The gateway must add it (GW-11) |
| Other models in the background | None | None |
| Refusal with 402 or 403 | Stops after 1 call | Stops after 6 calls, in about 7 seconds |
| Refusal with 429 | Repeats with longer waits. We saw 7 calls in 60 seconds, and the engine states a maximum of 10 repeats. With the header `x-should-retry: false` it stops after 1 call | Stops after 1 call |
| Refusal with 400 | Stops after 4 calls | Stops after 1 call |
| Stream that stops in the middle | Repeats with longer waits. Our limit stopped it at 60 seconds, after 7 calls | Stops with an error after 6 calls |
| Hostile address in the project config | Normal settings: **the engine tries the hostile address, and the hostile key command operates**. With `--setting-sources ""`: no effect | No contact with it, also in a trusted project |

A gateway answer for “the budget is used” that stops both engines quickly is **429 with `x-should-retry: false`**.

## Q6 and Q7

| Case | Claude Code | Codex |
| --- | --- | --- |
| The answer has a different model name | Each `assistant` event has the name of the answer. The first event and the cost summary have the name of the config | `app-server` gives the event `model/rerouted`, and `exec` gives the text “model rerouted” with both names. With no change, there is only the name of the config. The session file never has the name of the answer |
| Session with no `.git` | Yes. It makes no `.git` and starts no `git`. If it looks in the folders above is `unverified` | The same |
| `AGENTS.md` in the root | With `--setting-sources ""` it is **not read**. With `--setting-sources user` and a `CLAUDE.md` of the harness in `CLAUDE_CONFIG_DIR` that contains the pointer `@/work/AGENTS.md`, it is read, and the settings of the project have no effect | Read, if the project is not `untrusted` |
| `AGENTS.md` in a subfolder | Only with the project settings on, so not in the safe mode | Not read, also after a command in that folder. `exec` reads it if the session starts there |
| Changed files from outside | Yes: a program on the host found each mark in the folder | The same |

This agrees with ENG-9 for the file in the root: a pointer in the temporary config, and no copy. The files in subfolders are an open gap of ENG-9: Claude Code would need a pointer for each one, which we did not test, and Codex reads no other file there.

## I-1 to I-5: the provisional interfaces

| ID | Claude Code | Codex |
| --- | --- | --- |
| I-1 Delivery | 260 kB with special characters arrives complete through standard input | The same with `exec` and `app-server` |
| I-2 Events | The ID is in the first event. **After `SIGTERM` or `SIGKILL` there is no result event.** After a refusal by the gateway there is one | `exec`: the same, also after `SIGINT`. `app-server`: the ID is in the answer to the start, and `turn/completed` ends the turn, also after an interruption, a refusal, and a stream that stops. **Each subagent sends its own `turn/completed`**, so the adapter must examine the `threadId`. After `SIGKILL` there is none |
| I-3 Stop | `SIGTERM` and `SIGINT` stop the child. **After `SIGKILL` the child continues** | `exec`: the same. `app-server`: `turn/interrupt` ends the turn. If the command also stops is `unverified` |
| I-4 Planning | The tool list `Read,Glob,Grep` removes the shell and the write tools. MCP tools stay, and the gate must deny them. `--permission-mode plan` refused `Write` and MCP. It refused the shell for a different reason, so the shell in this mode is `unverified` | `read-only` is **not** sufficient: after an approval, a patch and an MCP call operated (one session for each of three policies). The gate must deny each write in this phase. Its shell does not start with `read-only` in our container |
| I-5 Container | Operates with a read-only system and no privileges | The same, but **its own sandbox does not start** with no privileges. Use `danger-full-access` inside the sandbox of the harness |

I-1 examined the transport of the text. The mapping of each delivery reason is work of the adapter, and the contract suite must examine it.

**Result for the interfaces:** we found no reason to change the methods of `EngineAdapter`, `EngineSession`, and `Delivery`. The adapter must make the last event if the engine gives none, and `stop` must stop the container, not only the engine.

## Capability matrix

The value and the status that part A supports, for the settings of the next section. Only the contract suite can give the final status (ASR-9). For Codex, the matrix is for `app-server`.

| Capability | Claude Code | Status | Codex | Status |
| --- | --- | --- | --- | --- |
| `candidate` | true | verified | true | verified |
| `operations.file` | enabled, hook | verified | enabled, approval request | unverified: SPEC.md has no value for a request (P2) |
| `operations.shell` | enabled, hook | verified | enabled, approval request | unverified, for the same reason |
| `operations.network` | Web tools: enabled, hook. The shell can use the network, and the hook sees only the command | unverified until the sandbox of M2 limits it | No web tool. The shell can use the network, and the request shows only the command | unverified, for the same reason |
| `operations.mcp` | enabled, hook | verified | enabled, approval request for tool calls, **none for resources** | failed, until resources are closed |
| `operations.hostedTools` | unavailable, by the engine config | verified | not present with our provider entry | unverified with a real provider |
| `actionHook` | true | verified | A hook: true. A request is not a hook in SPEC.md | verified for the hook, with `exec` only |
| `hookFailure` | `allow` for a command hook. For an HTTP hook, each tested failure blocks, but an empty answer permits | failed for ASR-8 as it is written | Hook: `allow` | failed |
| `gateway` | true | verified | true, and the gateway must add the output limit | verified |
| `modelSnapshot` | true | unverified until Q6-2. With the script it is correct | false | verified |
| `localSandbox` | true | verified | true, with its own sandbox off | verified |
| `events` | true, if the adapter makes the last event | verified | the same | verified |
| `resume` | true | verified | true | verified |

**What this means for the levels.** With the text of SPEC.md on 27 December 2026, before P1 and P2, **no level above A1 is shown for either engine**. Claude Code has one open condition for A2: the empty answer (P3). Both need the sandbox of M2 for the network. Codex needs P1 and P2, a control for MCP resources, and a test of the hosted tools with a real provider. A3 for Codex also needs `modelSnapshot` (P4).

## How the harness must start each engine

**Claude Code:** `claude -p` with:
- `--output-format stream-json --verbose`, `--strict-mcp-config`, and `--setting-sources ""`, or `user` with the pointer to `AGENTS.md` in `CLAUDE_CONFIG_DIR`;
- `--tools` with only the necessary tools, and `--disallowedTools WebSearch,WebFetch`;
- a settings file of the harness with an HTTP hook, `onFailure: "block"`, `allowedHttpHookUrls`, and `skipWebFetchPreflight: true`;
- `CLAUDE_CONFIG_DIR` for each run, and the variables `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `DISABLE_TELEMETRY=1`, `DISABLE_ERROR_REPORTING=1`, `DISABLE_AUTOUPDATER=1`, `ENABLE_CLAUDEAI_MCP_SERVERS=false`, and `ENABLE_TOOL_SEARCH=false`.

Not `--bare`: the vendor says that hooks do not operate with it. These settings were tested in groups, not all together.

**Codex:** `codex app-server` with:
- `approvalPolicy: "untrusted"`, `approvalsReviewer: "user"`, and `sandbox: "danger-full-access"` inside the container of the harness;
- `--disable apps --disable plugins --disable goals`;
- in the config: `[features] view_image = false` and `unified_exec_tty = false`, `default_tools_approval_mode = "prompt"` for each MCP server, `web_search = "disabled"`, `check_for_update_on_startup = false`, and analytics and feedback off;
- `CODEX_HOME` for each run, and **an empty read-only folder on top of `.codex` in the project**.

These settings were tested **together** in 6 sessions with a hostile project: 3 where the client approves and 3 where it declines. Each command, patch, and MCP call caused a request. With “decline”, no action operated. There was no other address, and the root `AGENTS.md` was read.

## Proposals for the person

**Decisions of 2026-12-28:** P1, P2, and P7 are accepted and are in SPEC.md ([0018](adr/0018-decisions-before-m2.md)). P3, P4, P6, and P8 are open. The table shows the proposals as they were, with the names and the text of SPEC.md at that time. The column “Security” says if a rule becomes weaker.

| ID | Proposal | Places in SPEC.md | Security | Recommendation |
| --- | --- | --- | --- | --- |
| P1 | An “action control” is a hook, **or** a request that the engine sends before each action. Each operation kind must be covered, and the same failures must block | ASR-5, ASR-8, ENG-4, the levels of section 7.1 | Not weaker, if each tool with no request is off or has a different control. For Codex this is not complete: MCP resources are open | Yes, with this condition. It answers E7 only in part: the failures block, but not each action causes a request |
| P2 | Rename `actionHook` and `hookFailure` to `actionControl` and `controlFailure`, and add the value `request` to `mediation` | Section 7, ASR-5, ASR-8, ASR-9 | No effect | Yes, if P1 is approved |
| P3 | An answer with no decision: is it a failure? ASR-8 does not say it clearly. The proposal: the answer comes from the gate, so the gate must never send it. The contract suite must show this for the gate, and all other failures for the engine | ASR-8 | **A little weaker:** one case then depends on our program and not on the engine | Yes. The alternative is to keep ASR-8 strict: then Claude Code stays at A1 |
| P4 | The gateway can supply the model snapshot if the engine cannot | GW-8 says that such a run cannot have A3. Also ASR-10 | **Weaker than today** | Do not decide now. Look at it again in M3 |
| P5 | (Withdrawn: ENG-9 operates as it is, for the file in the root) | – | – | – |
| P6 | “The budget is used” is status 429 with `x-should-retry: false`, and the gateway adds a missing output limit | GW-3, GW-11 | No effect | Yes, as a design rule of the gateway |
| P7 | `EngineSession.stop` stops the container of the run. The adapter makes the last event if the engine gives none | Section 7, RUN-13 | Better | Yes |
| P8 | The sandbox puts an empty read-only folder on top of `.codex` in the project, and the config files of the engine are read-only for the agent | SBX-2, ENG-3 | Better for the hostile config file that we tested. The open cases of Q3 stay | Yes. The same for `.claude` was not tested, and is not necessary with `--setting-sources` |

## Limits of these results

- About 800 sessions were made, also the ones that were repeated. The bench had faults, and each one that we found was corrected and its tests were repeated. For example, the first test of a client that stops did not stop the client.
- The model was a script. A real model can use the tools differently. Part B would examine this.
- Codex used our own provider entry. With the provider of the vendor, it can have more tools, for example hosted web search.
- The tests ran on one computer, on linux/arm64 only.
- A session that our time limit stopped because the computer was busy is not counted. It was repeated.
- In one of the three sessions with a time limit, `onFailure: "block"`, and MCP, our log does not show the start of the hook. The engine reported the time limit.
- “We found no setting” is not a proof that there is none.
- The statement about `--bare` comes from the documentation. We did not test it.
- The sessions used more than one round of settings. The contract suite of M3 must test the final settings together, for each failure.

## What stays

The bench, the image, and the raw recordings are outside the repository, and a person can delete them. The fault cases become data for the contract suite of M3, in a separate PR.
