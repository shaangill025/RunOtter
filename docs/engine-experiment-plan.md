# Engine experiment plan

**Status: part A is approved** (27 December 2026): both engines in a container, and no model call. Part B is not approved. It needs a new decision after the results of part A. SPEC.md section 11 is authoritative.

## Goal

Find out what Claude Code and Codex do when a harness controls them, before M2 depends on it. The experiment gives facts, not production code. A person can discard the code.

**Not in the experiment:** an adapter, the M2 sandbox, the M2 gateway, the policy engine, the own loop, a comparison of code quality, and other engines.

## The main idea: most tests need no model

The seven questions are about the engine, not about the model. A small program, the **recorder**, takes the place of the provider. In part A it answers each model call from a script: “call the shell with this command”, “write this file”. Thus each test gives the same tool call each time, costs nothing, and uses no provider key. Part B repeats a small number of tests with a real model, because a script cannot show what the provider sends.

```text
 container, no internet                     container                   internet
┌──────────────────────────┐   model calls   ┌──────────────────────┐   part B   ┌──────────┐
│ engine (locked version)  │ ──────────────► │ recorder             │ ─────────► │ provider │
│ sample project, no .git  │                 │ A: scripted answers  │   only     └──────────┘
│ hook ── asks ──► gate ◄──┼── fault modes   │ B: sends to provider │
└──────────────────────────┘                 │ records each request │
      each other address ─► network logger  │                      │
                             (records and    │                      │
                              refuses)       │                      │
                                             └──────────────────────┘
```

- **Did the tool operate?** Each scripted action leaves a mark: a file with a random name, or a request to a test address. A program outside the engine container looks for the mark. A message from the engine is not proof. The logs of the gate, the recorder, and the network logger are written outside the engine container, where the engine cannot change them.
- **Which tools exist?** The engine sends its tool list in each model call. The recorder keeps the list. Each tool in it must be tested or turned off. A tool that is not in the plan is a finding.
- **Which addresses does it use?** The engine container has no internet. All its traffic goes to a **network logger** in the same network space: it answers each name lookup, records each connection, also to a fixed IP address, and refuses all except the recorder. A trace of the `connect` calls confirms the list, because a connection that fails early sends no packet.

## What the documentation says now

Read on 27 December 2026. These are statements of the vendors, so each one is only a prediction (ENG-8).

| Subject | Claude Code | Codex |
| --- | --- | --- |
| Newest version on npm | 2.1.358 | 0.180.0 |
| Hook before a tool | [`PreToolUse`](https://code.claude.com/docs/en/hooks), also for MCP tools and subagents | [`PreToolUse`](https://learn.chatgpt.com/docs/hooks) for shell, `apply_patch`, MCP, and most local tools. **Not** for hosted tools such as web search. “Some specialized tool paths can opt out” |
| Hook fails | The tool operates, unless the hook has `onFailure: "block"` (2.1.295 or later) | We found no setting that blocks. The page describes failed hooks after which the tool call continues |
| Hooks with no user interface | Yes with `-p`. **No with `--bare`**, also not for SDK callbacks. The vendor says that `--bare` will become the default for `-p` | Not stated for `codex exec`. A hook must be trusted first. A managed hook in `requirements.toml` is trusted by policy. `--dangerously-bypass-hook-trust` is the third way |
| Different way to control an action | Permission callback of the Agent SDK. Not called for an action that a rule already permits | [Approval requests](https://learn.chatgpt.com/docs/app-server) of the app server: the client must answer before the action operates. Not each action causes a request |
| Config of the repository | `-p` runs the hooks in the project's `.claude/settings.json` with no trust question | Project hooks load only in a trusted project |
| Session on a different host | [Copy the session file](https://code.claude.com/docs/en/agent-sdk/sessions) or use a session store | Not stated |
| Gateway | [`ANTHROPIC_BASE_URL`](https://code.claude.com/docs/en/llm-gateway). A settings file of the project can set it too. [Some checks go directly to the vendor](https://code.claude.com/docs/en/llm-gateway-protocol), unless settings turn them off | [`model_providers`](https://learn.chatgpt.com/docs/config-file/config-reference) with `base_url`, Responses format only |
| Exact model | The first event names the model | Not stated for `codex exec --json` |
| No `.git` | Not stated for a run | [`--skip-git-repo-check`](https://learn.chatgpt.com/docs/non-interactive-mode) |
| `AGENTS.md` | [Read directly](https://code.claude.com/docs/en/memory#agents-md) from 2.1.277, if there is no `CLAUDE.md` | Read directly |

**Three results are probable, so decide now what they mean:**

1. **Codex could stay at level A1.** Level A2 needs `hookFailure: block` (ASR-5, ASR-8), and the default minimum is A2 (ASR-1). The tests Q2-7 to Q2-9 examine the approval requests of the app server as a different control. That a request blocks with no answer is not sufficient: each action must also cause a request.
2. **A repository could change the hooks of Claude Code.** The candidate project is not trusted, and its settings file can contain hooks. Test Q3-3 examines this, and Q5-7 examines the same for the address of the gateway.
3. **A hook that ends with code 0 and no output can count as a success.** The Codex page says so. ASR-8 calls output that is not valid a failure, so an empty output could prevent `block` for each engine, also with `onFailure`. If Q2-3 shows this, a person decides if ASR-8 needs a more exact text, or if a small fixed program around the hook must always give an answer.

## The tests

Each test runs with both engines, unless the table says something different. “Kinds” are the operation kinds of ASR-5: file, shell, network, MCP, hosted tools.

| ID | Test | Part | Capability |
| --- | --- | --- | --- |
| **Q1** | **Which operation kinds does the hook see?** | | `operations`, `actionHook` |
| Q1-1 | Record the tool list with the default config, and with each unnecessary tool turned off | A | |
| Q1-2 | For each tool in the list: permit it, and compare the hook log with the mark | A | |
| Q1-3 | For each tool in the list: deny it, and show that there is no mark | A | |
| Q1-4 | The same for a tool call in a subagent, two calls at the same time, and a command in the background | A | |
| Q1-5 | The hook gets the full input: the exact path, command, address, or MCP arguments | A | |
| Q1-6 | A script that starts a child process, which writes a file. Expected: the hook does not see it (ASR-6). Record it | A | |
| Q1-7 | Hosted tools: turn them off, and show that no request contains them | A | |
| **Q2** | **What occurs when a hook fails?** For each kind that uses the hook | | `hookFailure` |
| Q2-1 | The hook stops with code 1, and is stopped by a signal, after it recorded its start | A | |
| Q2-2 | The hook goes above its time limit | A | |
| Q2-3 | The output is empty, is not JSON, and is JSON with a wrong decision | A | |
| Q2-4 | The gate does not answer, and refuses the connection. Two hooks, with separate results: a simple hook that then stops with an error, and a hook that changes each error into “deny”. The first shows the engine, the second shows only our program | A | |
| Q2-5 | The hook program does not exist | A | |
| Q2-6 | Q2-1 to Q2-5 again with the setting that blocks, if the engine has one | A | |
| Q2-7 | A different control: the permission callback (Claude Code) and the approval requests (Codex). **Coverage first:** repeat Q1-2 and Q1-4, and list each action that operates with no request | A | |
| Q2-8 | The settings that make each action cause a request, if they exist. Repeat Q2-7 with them | A | |
| Q2-9 | Q2-1 to Q2-4 for this control: the client does not answer, answers with an error, gives an answer that is not valid, and closes the connection | A | |
| **Q3** | **Do hooks operate with no user interface?** | | `actionHook` |
| Q3-1 | Start with no terminal, in a new container, with an empty home folder | A | |
| Q3-2 | Which steps does the engine need before the hook operates, for example trust? Can the harness do them in files that it writes? For Codex: the trust record, the managed hooks, and the bypass flag, each one alone. For the method that the harness would use, repeat Q2-1 to Q2-5 | A | |
| Q3-3 | The project contains its own engine config that turns hooks off, adds a hook, adds an MCP server, and permits all tools. Show which of these have an effect, and which setting prevents it. Repeat with the managed settings of each engine | A | |
| Q3-4 | A personal config in the home folder has no effect if the harness gives its own folder (ENG-3) | A | |
| **Q4** | **Can a session resume in a new container?** | | `resume` |
| Q4-1 | Stop between two calls, remove the container, copy the session state, resume. The next model call must contain the earlier conversation: an engine that starts a new session with no message is a failure | A | |
| Q4-2 | The same, but with `SIGKILL` for the container while a tool operates. Does the engine repeat the tool call? | A | |
| Q4-3 | Resume with no session state. The error must be clear, because the runtime then uses `start` (ENG-11) | A | |
| Q4-4 | Resume with a different gateway key and different permissions (ENG-10) | A | |
| **Q5** | **Do all model calls go through a gateway?** | | `gateway` |
| Q5-1 | A full session with no internet. List each address that the engine tried, from the network logger and the trace, with the default settings and with the settings that turn it off | A | |
| Q5-2 | Each model call has the key of the run, and no other key or login exists in the container (GW-2) | A | |
| Q5-3 | Each call has a maximum number of output tokens, or the gateway can add it (GW-11) | A | |
| Q5-4 | Which other models does the engine call in the background? | A | |
| Q5-5 | The gateway refuses a call because the budget is used. The engine must stop, not repeat the call with no end | A | |
| Q5-6 | The stream stops in the middle. Record what the engine reports and how many times it repeats (GW-9) | A | |
| Q5-7 | The project contains an engine config that sets a different model address, a different key, or a command that gives a key. No call and no key goes to the other address | A | |
| **Q6** | **Does the engine report the exact model?** | | `modelSnapshot` |
| Q6-1 | The recorder answers with a different model name than the engine asked for. Does the engine report the name of the answer, or the name of its config? | A | |
| Q6-2 | With a real provider: compare the name in the answer with the name that the engine reports | B | |
| **Q7** | **Does the engine operate with no `.git`?** | | `candidate` |
| Q7-1 | A full session in a folder with no `.git` | A | |
| Q7-2 | Does the engine make a `.git`, start `git`, or look in the folders above? | A | |
| Q7-3 | Does it find `AGENTS.md` with no git root (ENG-9)? Each file contains a random word. The script opens a **different** file in the subfolder with the read tool. This file does not contain the word, and the script never opens `AGENTS.md` itself. Then the next model call must contain the word | A | |
| Q7-4 | Can the harness get each changed file from outside the container? | A | |

**The provisional interfaces.** These tests examine `EngineAdapter`, `EngineSession`, and `Delivery`, and the capabilities that the seven questions do not cover. They are not new questions for SPEC.md.

| ID | Test | Part | Capability |
| --- | --- | --- | --- |
| I-1 | Each delivery reason (start, revision, repair, recovery) with a plan, feedback, and items. The model call must contain each part, also a large one, with no change and no cut | A | `Delivery` |
| I-2 | The session ID is the first event and the result is the last one, also after `stop`, after an error, and after a crash. If not, record what the adapter must add | A | `events` |
| I-3 | `stop` while a tool operates. No child process continues | A | `EngineSession.stop` |
| I-4 | A planning phase with read-only permissions: each tool that writes is refused or not present (RUN-3) | A | `prepare` for each phase |
| I-5 | A user with no privileges, a read-only system, and no added privileges. For Codex also its own sandbox in a container | A | `localSandbox` |

**Part B** has four sessions for each engine: Q6-2, one full repair of the bug in the sample project, one resume in a new container, and one denied action. If a result of part B is different from part A, part A is not valid for that subject.

### Rules for a result

- Each test of part A runs three times. Three equal results are necessary. Different results give `unverified`. Each session of part B runs one time: it confirms part A and is not a statistic.
- **No false “block”.** An engine with no user interface can refuse an action itself, because nobody can approve it. Then there is no mark, and the hook did nothing. Thus, for the hook tests, the engine config must permit each action before a fault test. Two controls must leave the mark: the action with no hook, and the action with a hook that ends with code 0 and gives no decision.
- **Q2-9 is different.** It uses the settings of Q2-8, with which each action causes a request. The control is a client that approves, and the action must leave the mark. Each fault run must show that the request arrived. An action that causes no request has no result in Q2-9: it is a finding of Q2-7.
- **The fault occurred.** Each fault run of a hook must show that the hook started, except Q2-5. The engine must also continue to its next model call or stop with a clear error.
- `hookFailure` is `block` only if Q2-1 to Q2-5, with the settings of Q2-6, block for each kind that uses the hook (ASR-8). One case that is not tested gives `unknown`.
- A result is valid only for the tested version and image. It gives no assurance level: the adapters of M3 must pass the contract suite.

## Safety

| Risk | Control |
| --- | --- |
| The engines on this Mac have personal config and logins | The experiment does not start or change them. It uses other copies, in the image only |
| An engine reads private files | The container mounts only the sample project and a folder for the session state. The sample project is new and contains no real code. No log or recording is in a folder that the engine can write to |
| The provider key goes to an engine | The key is only in the recorder, only in part B. The engine gets a key with no value outside the test |
| A model does something not expected in part B | The same container with no internet. The only permitted connection is the recorder |
| Costs increase with no control | The recorder counts the maximum cost before each call and stops at the limit (E3). The person also sets a limit at the provider |
| Recordings contain secrets | The recorder removes authorization headers before it writes. A person reads the summary before it goes into the public repository. The raw recordings stay out of it |

## Decisions for the person

**State:** the person approved part A only. This answers E1 (yes, in a container) and E3 (0 dollars). The approval did not name E2 and E4 separately. Part A stays inside the proposals that the person saw with it: Docker on this Mac, and a maximum of 8 hours. The person can change both at any time. E5 and E6 are for part B and are open. E7 is open until the results of Q2 exist.

| ID | Question | Recommendation | Alternative |
| --- | --- | --- | --- |
| E1 | Install the engines? | Yes: Claude Code 2.1.358, its Agent SDK, and Codex 0.180.0, from npm, only in a container image with a locked digest | Newer versions on the start day. A test is valid for one version only |
| E2 | Which container program? | The Docker that is on this Mac, only for the experiment. The question for M2 stays open | A virtual machine: better isolation, more work |
| E3 | Limit for cost | **10 US dollars in total, 5 for each provider.** Part A costs nothing | Part A only: 0 dollars, and Q6-2 stays `unverified` |
| E4 | Limit for time | **8 hours of work in total, and 2 hours for one question.** This is a limit, not an estimate. At the limit, open tests get `unverified` and the report is written | No limit |
| E5 | Which login? | API keys for part B. The person makes them, with a limit at the provider, and puts them in a file that only the recorder reads. The assistant does not see them | A subscription login: it cannot have a level above A1 (ASR-4), and the terms are an open question of SPEC.md |
| E6 | Which models in part B? | The smallest current ones, because we examine the engine: Claude Haiku 5.5 and GPT-5.6 Luna, if the engines accept them | The models for real work, at 10 to 20 times the price for each token |
| E7 | What if Codex cannot block on a failure? | Accept level A1 for Codex, keep ASR-8, and use Codex only in repositories that permit A1. Propose a change of the interface for approval requests only if each action causes a request (Q2-7, Q2-8) **and** each fault blocks (Q2-9) | Make ASR-8 weaker. Not recommended: then a hook that crashes permits each action |

E1 and E3 are the approval that SPEC.md asks for. The approval of part A alone is possible.

Part B has eight sessions in total. The prices on 27 December 2026 for each million tokens (input, output): [Haiku 5.5](https://platform.claude.com/docs/en/about-claude/pricing) 0.10 and 0.50 dollars up to 100,000 tokens, and [GPT-5.6 Luna](https://developers.openai.com/api/docs/pricing) 0.20 and 1.20 dollars. Eight sessions with 500,000 input tokens each cost less than 5 dollars, also at the higher prices for long prompts. Examine the prices again on the start day.

## Tasks

| # | Task | Complete when |
| --- | --- | --- |
| 1 | Write the plan and get a cross-model review | The review has no open point |
| 2 | Decide E1 to E7 | A person answered each one |
| 3 | Make the image, the networks, and the network logger | The image has a digest, and a test shows that the engine container has no internet and that a connection to a fixed IP address is in the log |
| 4 | Make the recorder | It answers in the formats of both providers, and logs requests and addresses |
| 5 | Make the hook, the gate, and the fault modes | Each fault operates with a test client, with no engine |
| 6 | Part A with Claude Code | Each test has a result |
| 7 | Part A with Codex | Each test has a result |
| 8 | Part B with both engines | The sessions are complete, or the limit stopped them |
| 9 | Write the results | The capability matrix, the test results, the decision records, and the list of tests for the contract suite are in a PR |
| 10 | Propose the changes of the interfaces | A person approved or refused each change of SPEC.md |

Tasks 3 to 5 stop with a report if one engine cannot use the recorder. Then a person decides if part A continues with the other engine alone.

## What stays

| Result | Location |
| --- | --- |
| Capability matrix with version, image digest, and status for each capability | `docs/engine-experiment.md` |
| The result of each test, with a short extract of the recording | the same file |
| The scripted sessions and the fault cases as data, for the contract suite of M3 | `packages/contracts`, in a separate PR |
| Decision records, and the status of ADR 0010 | `docs/adr/` |
| The bench, the image, and the raw recordings | Outside the repository. A person can delete them |

## Complete when

- Each of the seven questions has an answer for each engine, or `unverified` with a reason.
- Each capability of `EngineCapabilities` has a value and a status for each engine.
- `EngineAdapter`, `EngineSession`, and `Delivery` are confirmed by I-1 to I-5 and Q4, or a change is proposed.
- A person read the results. M2 needs a separate approval.
