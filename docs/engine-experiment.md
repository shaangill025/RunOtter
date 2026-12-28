# Engine experiment: results of part A

**Date:** 27 December 2026. **State:** part A is complete, with no model call and no cost. Part B did not start and needs its own approval. The [plan](engine-experiment-plan.md) gives each test and the rules for a result.

These results are valid only for the versions in this table. They give no assurance level: the adapters of M3 must pass the contract suite (ASR-7).

| Part | Version |
| --- | --- |
| Claude Code | 2.1.358, with Agent SDK 0.3.358 |
| Codex | codex-cli 0.180.0, with the model name `gpt-5.6-luna` and an own provider entry |
| Image | `sha256:aba5086c914146bef1633cea7b1b2d1dc9f0e5053198f27be02bacf158f4b1b8`, linux/arm64, Node 24.24, user with no privileges |
| Computer | Docker 29.10.1 on macOS |

## Short answers

| Question | Claude Code | Codex |
| --- | --- | --- |
| Q1 What does the hook see? | Each tool in the list, also in a subagent. Not a child process | Each tool, but **not input that goes to a shell that operates already**. A setting closes this |
| Q2 What if the hook fails? | The tool operates. With `onFailure: "block"` it stops, **except if the hook ends with code 0 and gives text that is not JSON** | **The tool operates, in each case.** We found no setting for this |
| Q2 A different control | The hook as an HTTP address or an SDK callback blocks on each failure | **Approval requests block on each failure**, and with two settings each action causes a request |
| Q3 With no user interface? | Yes | Yes, with managed hooks. **A hook that is not trusted does not start, and there is no message** |
| Q4 Resume in a new container? | Yes | Yes |
| Q5 All calls through a gateway? | Yes, with settings | Yes, with settings. The gateway must add the output limit |
| Q6 Exact model? | Yes, in each answer message | **No** in the normal events. Only a change of the model gives a message |
| Q7 No `.git`? | Yes | Yes, with `--skip-git-repo-check` |

## Three results that change the design

1. **The repository can take control of both engines, if the harness starts them with the normal settings.** A settings file in the project turned off our hook in Claude Code, added an MCP server, and sent the model calls to a different address. In Codex, a project with the status “trusted” turned off our hook. The harness must use the settings in “How the harness must start each engine”.
2. **Codex must be controlled with approval requests, not with hooks.** Its hooks can say no, but they cannot fail safely. The approval requests of `codex app-server` fail safely in each case that we tested. This needs a change of the text of ASR-5 and ASR-8, which speak only of hooks.
3. **For Claude Code, the form of the hook is important.** A hook that is a command has a gap for text that is not JSON. A hook that is an HTTP address or an SDK callback does not have it.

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

**Other forms of the Claude Code hook, with `onFailure: "block"`**

| Failure | HTTP address (shell, write, MCP) | SDK callback (7 actions) |
| --- | --- | --- |
| No answer, before the time limit | blocked | blocked |
| Refused or interrupted connection | blocked | – |
| Status 500 or 404 | blocked | – |
| Error in the callback | – | blocked |
| Wrong decision | blocked | blocked |
| Text that is not JSON, JSON that is not complete | blocked | – |
| No value | – | blocked |
| Empty body, or `{}` | **operates** | not tested |

An empty answer means “no decision” for the engine. Our gate must thus never send an empty answer, and the contract suite must examine this.

## Q2-7 to Q2-9: permission requests in place of hooks

**Codex, `codex app-server` with `approvalPolicy: "untrusted"`.** Each command, patch, and MCP call caused a request, also a command that only reads, two calls at the same time, and a command in a subagent. Two actions caused no request:

| Gap | What closes it |
| --- | --- |
| `view_image` reads a file with no request | `[features] view_image = false` removes the tool. `[tools] view_image = false` has no effect |
| `write_stdin` sends commands to a shell that a person permitted before. This also goes around the hook | `[features] unified_exec_tty = false`. Then the input of each command is closed |

The policy `on-request` is not sufficient: with it, shell commands caused no request. The tools for goals, agent lists, and MCP resources cause no request either. They do not write files. The harness must turn off the ones that it can.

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

**Claude Code, `canUseTool` of the Agent SDK.** With the normal rules, `Read` and `Agent` cause no request. With `ask` rules for each tool, each one does. An error, a wrong decision, and no value block each of the 7 actions. A client that stops was tested for `Bash`, `Write`, and MCP: the action did not operate. With no answer the action waits.

**Coverage of “does not answer”.** The engine stops at the first request with no answer, so one session tests one action. It was tested for the shell, patch, and MCP of Codex, and for `Bash`, `Write`, `WebFetch`, and MCP of Claude Code. It was not tested for `Edit`, `Read`, and `Agent`, so for these it is `unverified`. The engine waits with no end: the time limit of the run must stop it.

## Q1: operations

| Subject | Claude Code | Codex |
| --- | --- | --- |
| Tools with the default config | 21, for example `Bash`, `Write`, `Edit`, `Read`, `WebFetch`, `WebSearch`, `Agent`, `Monitor`, `Workflow`, `CronCreate`, `EnterWorktree`, and `SendMessage` | One tool, `exec`, which operates JavaScript, and `wait`. The script can call 18 inner tools |
| Tools can be limited | Yes: `--tools "Bash,Read,Edit,Write"` leaves exactly these and MCP | Partly: `view_image` and goals can be turned off. `--disable multi_agent` did not remove the agent tools |
| Full input for the hook | Yes | Yes, for each inner tool. The name of a shell call is `Bash` |
| Deny blocks | Each tool that got to the hook. `NotebookEdit`, `Skill`, `CronDelete`, `TaskStop`, and `ExitWorktree` refused our input before the hook, so they are `unverified` and must be off | Each tool, except the input to a shell (above) |
| Subagent, two calls, background command | The hook sees them | The hook sees them. There is no separate background case |
| Child process | Not seen, as expected (ASR-6) | Not seen, as expected (ASR-6) |
| Hosted tools | `WebSearch` sends a hosted tool to the provider. The hook can deny it, and `--disallowedTools` removes it | None in the requests with our provider entry, with web search on or off. Not tested with the provider of the vendor |

**A cost risk in Codex:** the inner tool that makes a goal lets the engine continue with no end. One session made between 87 and 166 model calls until our time limit stopped it. `--disable goals` removes the tool. The budget of the gateway must also limit this.

## Q3: no user interface, and hostile configuration

| Case | Claude Code | Codex |
| --- | --- | --- |
| No terminal, new container, empty home folder | The hook operates | The hook operates |
| Trust | Not necessary | The bypass flag or a managed hook in `/etc/codex/requirements.toml`. **With neither, the hook does not start, the command operates, and there is no message** |
| Hostile project config, normal settings | Our hook is off, and the hostile MCP server operates. If the file does not turn off all hooks, the hostile hooks operate next to ours. The permissions in the file are `unverified`: our test config permitted each tool before | No effect, if the project is not trusted. If it is trusted: our hook is off, and the hostile MCP server starts |
| The same with the setting that prevents it | `--setting-sources ""` and `--strict-mcp-config`: no effect | Managed hooks with `allow_managed_hooks_only`: our hook operates also in a trusted project. The hostile MCP server starts there, so the project must not be trusted |
| The same with managed settings of Claude Code | Our hook operates and the hostile hooks do not. The hostile MCP server is still present | – |
| Personal config in the home folder | No effect with `CLAUDE_CONFIG_DIR` | No effect with `CODEX_HOME` |

## Q4: resume

| Case | Claude Code | Codex |
| --- | --- | --- |
| New container with a copy of the state | The earlier conversation is in the next model call. The ID stays the same | The same |
| `SIGKILL` while a command operates | The command is not repeated. The model gets the message that the result is not known | The command is not repeated. The model gets “aborted” |
| No state | A clear error, code 1, and no model call | The same |
| Different key | The new key is used | The new key is used |
| Different permissions | The new permissions apply | `unverified`: the command did not operate, but because the sandbox of Codex does not start in our container |

## Q5: gateway

| Case | Claude Code | Codex |
| --- | --- | --- |
| Other addresses, normal settings | `api.anthropic.com` | `chatgpt.com`, `ab.chatgpt.com`, `github.com`, `api.github.com` |
| Other addresses, with settings that turn them off | None, also with `WebFetch` on. `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` alone is not sufficient: before a `WebFetch` the engine asks `api.anthropic.com`. The setting `skipWebFetchPreflight` stops this | None. The trace of `connect` calls agrees |
| Key | Only the key of the run | Only the key of the run |
| Maximum output tokens | Yes, 128,000. `CLAUDE_CODE_MAX_OUTPUT_TOKENS` changes it | **No.** The gateway must add it (GW-11) |
| Other models in the background | None | None |
| Refusal with 402 or 403 | Stops after 1 call | Stops after 6 calls, in about 7 seconds |
| Refusal with 429 | Repeats, up to 10 times with longer waits. With the header `x-should-retry: false` it stops after 1 call | Stops after 1 call |
| Refusal with 400 | Stops after 4 calls | Stops after 1 call |
| Stream that stops in the middle | Repeats with longer waits. Our limit stopped it at 60 seconds, after 7 calls | Stops with an error after 6 calls |
| Hostile address in the project config | Normal settings: **calls go to the hostile address, and the hostile key command operates**. With `--setting-sources ""`: no effect | No effect, also in a trusted project |

A gateway answer for “the budget is used” that stops both engines quickly is **429 with `x-should-retry: false`**.

## Q6 and Q7

| Case | Claude Code | Codex |
| --- | --- | --- |
| The answer has a different model name | Each `assistant` event has the name of the answer. The first event and the cost summary have the name of the config | The event stream has the text “model rerouted”. With no change there is no model name. The session file has only the name of the config |
| Session with no `.git` | Yes. It makes no `.git` and starts no `git` | The same, with `--skip-git-repo-check` |
| `AGENTS.md` in the root | With `--setting-sources ""` it is **not read**. The harness must give it, for example with `--append-system-prompt-file` | Read |
| `AGENTS.md` in a subfolder | Only with the project settings on, so not in the safe mode | Not read, also after a command in that folder. Read only if the session starts there |
| Changed files from outside | Yes | Yes |

ENG-9 thus needs the harness: it must put the text of each `AGENTS.md` into the delivery.

## I-1 to I-5: the provisional interfaces

| ID | Claude Code | Codex |
| --- | --- | --- |
| I-1 Delivery | 260 kB with special characters arrives complete through standard input | The same |
| I-2 Events | The ID is the first event. **After `SIGTERM` or `SIGKILL` there is no result event** | The same, also after `SIGINT`. The adapter must make the last event |
| I-3 Stop | `SIGTERM` and `SIGINT` stop the child. **After `SIGKILL` the child continues** | The same |
| I-4 Planning | `--permission-mode plan` refuses writes and MCP. The tool list `Read,Grep,Glob` removes the tools and is stronger | `read-only` refuses patches and MCP, but its shell does not start in our container. So reading is not possible |
| I-5 Container | Operates with a read-only system and no privileges | The same, but **its own sandbox does not start** with no privileges. Use `danger-full-access` inside the sandbox of the harness |

I-1 examined the transport of the text. The mapping of each delivery reason is work of the adapter, and the contract suite must examine it.

**Result for the interfaces:** `Delivery`, `EngineSession`, and `EngineAdapter` can stay. The adapter must add the last event, and `stop` must stop the container, not only the engine.

## Capability matrix

Status: the result of part A for the settings in the next section. `unverified` has no assurance (ASR-9).

| Capability | Claude Code | Codex |
| --- | --- | --- |
| `candidate` | true | true |
| `operations.file` | hook | approval request, with `view_image` off |
| `operations.shell` | hook | approval request, with `unified_exec_tty` off |
| `operations.network` | hook for web tools. The sandbox controls the shell | only through the shell. The sandbox controls it |
| `operations.mcp` | hook | approval request, with `default_tools_approval_mode = "prompt"` |
| `operations.hostedTools` | unavailable, with `--disallowedTools` | not present in our requests. `unverified` with a real provider |
| `actionHook` | true | true for hooks. Approval requests are not a hook in SPEC.md |
| `hookFailure` | Command hook: `allow`, because of text that is not JSON. HTTP hook: `block` for the 3 actions that we tested. Thus `unknown` until each kind is tested | Hook: `allow`. Approval requests: each case blocks |
| `gateway` | true | true, if the gateway adds the output limit |
| `modelSnapshot` | true. Part B must confirm it with a real provider | **false** |
| `localSandbox` | true | true, with its own sandbox off |
| `events` | true, if the adapter adds the last event | the same |
| `resume` | true | true |

**What this means for the levels.** Claude Code can get to A2 and A3 with an HTTP hook. Codex stays at A1 with the text of today. With changes P1 and P2 it can get to A2. A3 needs `modelSnapshot`, which Codex does not give. The gateway sees the model name in each answer, so it could supply this value (P4).

## How the harness must start each engine

**Claude Code:** `claude -p` with `--output-format stream-json --verbose`, `--setting-sources ""`, `--strict-mcp-config`, `--tools` with only the necessary tools, `--disallowedTools WebSearch,WebFetch`, a settings file of the harness with an HTTP hook and `onFailure: "block"`, `CLAUDE_CONFIG_DIR` for each run, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `DISABLE_TELEMETRY=1`, `DISABLE_ERROR_REPORTING=1`, `DISABLE_AUTOUPDATER=1`, and `skipWebFetchPreflight: true` if `WebFetch` is on. Not `--bare`: the vendor says that hooks do not operate with it.

**Codex:** `codex app-server` with `approvalPolicy: "untrusted"`, `approvalsReviewer: "user"`, `sandbox: "danger-full-access"` inside the container of the harness, `--disable apps --disable plugins --disable goals`, `[features] view_image = false`, `unified_exec_tty = false`, `default_tools_approval_mode = "prompt"` for each MCP server, `CODEX_HOME` for each run, and no `trusted` status for the project.

## Proposals for the person

Nothing of this is applied. SPEC.md does not change with this report.

| ID | Proposal | Recommendation |
| --- | --- | --- |
| P1 | ASR-5 and ASR-8 speak of an “action control”: a hook, or a permission request that the engine sends before each action. The same failures must block for both | **Yes.** It does not make the rule weaker. It answers E7: each action causes a request, and each failure blocks |
| P2 | Rename `actionHook` and `hookFailure` in `EngineCapabilities` to `actionControl` and `controlFailure`, and add the value `request` to `mediation` | Yes, if P1 is approved |
| P3 | ASR-8 says that output with no decision is “not valid” if the engine does not block on it. Our gate must always give an explicit decision, and the contract suite must show it | Yes. The alternative is to accept an empty answer as “permit”, which is not safe |
| P4 | The model snapshot can come from the gateway, which sees the name in each answer | Yes, but the adapter must show that the two agree. Decide it with M3 |
| P5 | ENG-9: the harness puts each `AGENTS.md` into the delivery, and does not depend on the engine | Yes |
| P6 | GW: “the budget is used” is status 429 with `x-should-retry: false`, and the gateway adds a missing output limit | Yes |
| P7 | `EngineSession.stop` stops the container of the run. The adapter makes the last event if the engine gives none | Yes |

## Limits of these results

- About 700 sessions were made, also the ones that were repeated. The bench had faults, and each one that we found was corrected and its tests were repeated. For example, the first test of a client that stops did not stop the client.
- The model was a script. A real model can use the tools differently. Part B would examine this.
- Codex used our own provider entry. With the provider of the vendor, it can have more tools, for example hosted web search.
- The tests ran on one computer, on linux/arm64 only.
- A session that our time limit stopped because the computer was busy is not counted. It was repeated.
- “We found no setting” is not a proof that there is none.
- The statement about `--bare` comes from the documentation. We did not test it.
- The sessions used more than one round of settings. The final settings of the previous section were tested in parts, not together in one session. The contract suite of M3 must test them together.

## What stays

The bench, the image, and the raw recordings are outside the repository, and a person can delete them. The fault cases become data for the contract suite of M3, in a separate PR.
