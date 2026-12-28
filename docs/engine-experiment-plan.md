# Engine experiment plan

**Status: proposal.** No engine is installed and no model is called before a person approves the decisions E1 to E7 below. SPEC.md section 11 is authoritative.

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
      each other address ──────────────────► │ and refuses it       │
                                             └──────────────────────┘
```

- **Did the tool operate?** Each scripted action leaves a mark: a file with a random name, or a request to a test address. A program outside the engine container looks for the mark. A message from the engine is not proof.
- **Which tools exist?** The engine sends its tool list in each model call. The recorder keeps the list. Each tool in it must be tested or turned off. A tool that is not in the plan is a finding.
- **Which addresses does it use?** The engine container has no route to the internet. The recorder logs each name that the engine looks for and each connection that it tries.

## What the documentation says now

Read on 27 December 2026. These are statements of the vendors, so each one is only a prediction (ENG-8).

| Subject | Claude Code | Codex |
| --- | --- | --- |
| Newest version on npm | 2.1.358 | 0.180.0 |
| Hook before a tool | [`PreToolUse`](https://code.claude.com/docs/en/hooks), also for MCP tools and subagents | [`PreToolUse`](https://learn.chatgpt.com/docs/hooks) for shell, `apply_patch`, MCP, and most local tools. **Not** for hosted tools such as web search. “Some specialized tool paths can opt out” |
| Hook fails | The tool operates, unless the hook has `onFailure: "block"` (2.1.295 or later) | We found no setting that blocks. The page describes failed hooks after which the tool call continues |
| Hooks with no user interface | Yes with `-p`. **No with `--bare`**, also not for SDK callbacks. The vendor says that `--bare` will become the default for `-p` | Not stated for `codex exec`. A hook must be trusted first, or the run needs `--dangerously-bypass-hook-trust` |
| Different way to control an action | Permission callback of the Agent SDK | [Approval requests](https://learn.chatgpt.com/docs/app-server) of the app server: the client must answer before the action operates |
| Config of the repository | `-p` runs the hooks in the project's `.claude/settings.json` with no trust question | Project hooks load only in a trusted project |
| Session on a different host | [Copy the session file](https://code.claude.com/docs/en/agent-sdk/sessions) or use a session store | Not stated |
| Gateway | [`ANTHROPIC_BASE_URL`](https://code.claude.com/docs/en/llm-gateway). Some checks go directly to the vendor, unless settings turn them off | [`model_providers`](https://learn.chatgpt.com/docs/config-file/config-reference) with `base_url`, Responses format only |
| Exact model | The first event names the model | Not stated for `codex exec --json` |
| No `.git` | Not stated for a run | [`--skip-git-repo-check`](https://learn.chatgpt.com/docs/non-interactive-mode) |
| `AGENTS.md` | [Read directly](https://code.claude.com/docs/en/memory#agents-md) from 2.1.277, if there is no `CLAUDE.md` | Read directly |

**Three results are probable, so decide now what they mean:**

1. **Codex could stay at level A1.** Level A2 needs `hookFailure: block` (ASR-5, ASR-8), and the default minimum is A2 (ASR-1). Test Q2-7 examines the approval requests of the app server as a different control that blocks if there is no answer.
2. **A repository could change the hooks of Claude Code.** The candidate project is not trusted, and its settings file can contain hooks. Test Q3-3 examines this.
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
| Q2-1 | The hook stops with code 1, and is stopped by a signal | A | |
| Q2-2 | The hook goes above its time limit | A | |
| Q2-3 | The output is empty, is not JSON, and is JSON with a wrong decision | A | |
| Q2-4 | The hook operates, but the gate does not answer, and refuses the connection | A | |
| Q2-5 | The hook program does not exist | A | |
| Q2-6 | Q2-1 to Q2-5 again with the setting that blocks, if the engine has one | A | |
| Q2-7 | Q2-1 to Q2-4 for the different control: the permission callback (Claude Code) and the approval request (Codex). The client does not answer, answers with an error, and closes the connection | A | |
| **Q3** | **Do hooks operate with no user interface?** | | `actionHook` |
| Q3-1 | Start with no terminal, in a new container, with an empty home folder | A | |
| Q3-2 | Which steps does the engine need before the hook operates, for example trust? Can the harness do them in files that it writes? | A | |
| Q3-3 | The project contains its own engine config that turns hooks off, adds a hook, adds an MCP server, and permits all tools. Show which of these have an effect, and which setting prevents it | A | |
| Q3-4 | A personal config in the home folder has no effect if the harness gives its own folder (ENG-3) | A | |
| **Q4** | **Can a session resume in a new container?** | | `resume` |
| Q4-1 | Stop between two calls, remove the container, copy the session state, resume | A | |
| Q4-2 | The same, but the process stops while a tool operates. Does the engine repeat the tool call? | A | |
| Q4-3 | Resume with no session state. The error must be clear, because the runtime then uses `start` (ENG-11) | A | |
| Q4-4 | Resume with a different gateway key and different permissions (ENG-10) | A | |
| **Q5** | **Do all model calls go through a gateway?** | | `gateway` |
| Q5-1 | A full session with no internet. List each address that the engine tried, with the default settings and with the settings that turn it off | A | |
| Q5-2 | Each model call has the key of the run, and no other key or login exists in the container (GW-2) | A | |
| Q5-3 | Each call has a maximum number of output tokens, or the gateway can add it (GW-11) | A | |
| Q5-4 | Which other models does the engine call in the background? | A | |
| Q5-5 | The gateway refuses a call because the budget is used. The engine must stop, not repeat the call with no end | A | |
| Q5-6 | The stream stops in the middle. Record what the engine reports and how many times it repeats (GW-9) | A | |
| **Q6** | **Does the engine report the exact model?** | | `modelSnapshot` |
| Q6-1 | The recorder answers with a different model name than the engine asked for. Does the engine report the name of the answer, or the name of its config? | A | |
| Q6-2 | With a real provider: compare the name in the answer with the name that the engine reports | B | |
| **Q7** | **Does the engine operate with no `.git`?** | | `candidate` |
| Q7-1 | A full session in a folder with no `.git` | A | |
| Q7-2 | Does the engine make a `.git`, start `git`, or look in the folders above? | A | |
| Q7-3 | Does it find `AGENTS.md`, also in a subfolder, with no git root? (ENG-9) | A | |
| Q7-4 | Can the harness get each changed file from outside the container? | A | |

**From the same runs, with no new question:** the interface `EngineSession` is provisional too. The recordings also show the sequence of the events (`events`), if `stop` ends all child processes, if a read-only planning phase is possible (RUN-3), and if the engine operates as a user with no privileges in a container with a read-only system (`localSandbox`). For Codex this includes its own sandbox in a container.

**Part B** has four sessions for each engine: Q6-2, one full repair of the bug in the sample project, one resume in a new container, and one denied action. If a result of part B is different from part A, part A is not valid for that subject.

### Rules for a result

- Each test runs three times. Three equal results are necessary. Different results give `unverified`.
- Each fault test has a control: the same action with a hook that permits it must leave the mark. With no control, “no mark” shows nothing.
- `hookFailure` is `block` only if Q2-1 to Q2-5 block for each kind that uses the hook (ASR-8). One case that is not tested gives `unknown`.
- A result is valid only for the tested version and image. It gives no assurance level: the adapters of M3 must pass the contract suite.

## Safety

| Risk | Control |
| --- | --- |
| The engines on this Mac have personal config and logins | The experiment does not start or change them. It uses other copies, in the image only |
| An engine reads private files | The container mounts only the sample project and an output folder. The sample project is new and contains no real code |
| The provider key goes to an engine | The key is only in the recorder, only in part B. The engine gets a key with no value outside the test |
| A model does something not expected in part B | The same container with no internet. The only permitted connection is the recorder |
| Costs increase with no control | The recorder counts the maximum cost before each call and stops at the limit (E3). The person also sets a limit at the provider |
| Recordings contain secrets | The recorder removes authorization headers before it writes. A person reads the summary before it goes into the public repository. The raw recordings stay out of it |

## Decisions for the person

| ID | Question | Recommendation | Alternative |
| --- | --- | --- | --- |
| E1 | Install the engines? | Yes: Claude Code 2.1.358, its Agent SDK, and Codex 0.180.0, from npm, only in a container image with a locked digest | Newer versions on the start day. A test is valid for one version only |
| E2 | Which container program? | The Docker that is on this Mac, only for the experiment. The question for M2 stays open | A virtual machine: better isolation, more work |
| E3 | Limit for cost | **10 US dollars in total, 5 for each provider.** Part A costs nothing | Part A only: 0 dollars, and Q6-2 stays `unverified` |
| E4 | Limit for time | **8 hours of work in total, and 2 hours for one question.** This is a limit, not an estimate. At the limit, open tests get `unverified` and the report is written | No limit |
| E5 | Which login? | API keys for part B. The person makes them, with a limit at the provider, and puts them in a file that only the recorder reads. The assistant does not see them | A subscription login: it cannot have a level above A1 (ASR-4), and the terms are an open question of SPEC.md |
| E6 | Which models in part B? | The smallest current ones, because we examine the engine: Claude Haiku 5.5 and GPT-5.6 Luna, if the engines accept them | The models for real work, at 10 to 20 times the price for each token |
| E7 | What if Codex cannot block on a failure? | Accept level A1 for Codex, keep ASR-8, and use Codex only in repositories that permit A1. If Q2-7 blocks in each case, propose a change of the interface for approval requests | Make ASR-8 weaker. Not recommended: then a hook that crashes permits each action |

E1 and E3 are the approval that SPEC.md asks for. The approval of part A alone is possible.

The prices on 27 December 2026 for each million tokens (input, output): [Haiku 5.5](https://platform.claude.com/docs/en/about-claude/pricing) 0.10 and 0.50 dollars up to 100,000 tokens, and [GPT-5.6 Luna](https://developers.openai.com/api/docs/pricing) 0.20 and 1.20 dollars. Eight sessions with 500,000 input tokens each cost less than 5 dollars, also at the higher prices for long prompts. Examine the prices again on the start day.

## Tasks

| # | Task | Complete when |
| --- | --- | --- |
| 1 | Write the plan and get a cross-model review | The review has no open point |
| 2 | Decide E1 to E7 | A person answered each one |
| 3 | Make the image and the two networks | The image has a digest, and a test shows that the engine container has no internet |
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
- `EngineAdapter`, `EngineSession`, and `Delivery` are confirmed, or a change is proposed.
- A person read the results. M2 needs a separate approval.
