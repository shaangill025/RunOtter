# SWE harness specification

Version of December 28, 2026. This version includes the contract corrections from the fourth review, the decisions after part A of the engine experiment and the Docker test (`docs/adr/0018-decisions-before-m2.md`), and the decisions for the shared contracts of M2 (`docs/adr/0019-shared-contracts-of-m2.md`).

## 1. Purpose and scope

This specification defines a harness that controls coding agents for one developer and, without design changes, for a company. The harness always operates as a company. At the start, the company has one person.

Three functions must stay independent. The agent proposes the work. The policy gives permission for the work. The verification shows that the work is correct.

This text uses the writing rules of ASD-STE100. The word “must” shows a requirement. Each requirement has an ID, for example POL-4, and each ID must have at least one automated test. A milestone in parentheses, for example (M4), shows when a requirement starts to apply.

**In scope**

- A control plane for identity, policy, budgets, and the audit trail
- A runtime that starts runs, gives a sandbox to the agent, and records events
- A verification environment that the agent cannot control
- A repo harness in each repository, which a developer can use without the other parts
- Adapters for an own loop, Claude Code, and Codex
- Provider adapters for the Anthropic and OpenAI model API formats
- An evaluation runner that compares full configurations, and a regression gate
- An optional context builder that selects permitted material for each task

**Out of scope**

- Changes to the harness code or rules that no person approves
- Coordinated work of many agents on one task
- More than 10 parallel runs
- A web interface for administration
- Automatic merges
- Deployment and operations
- Automation of the screen of an IDE

**Later, not scheduled**

- Adapters for OpenCode, the Devin CLI, Cursor, and cloud agents
- Context selection that uses embeddings or a model call
- Workflows with many agents
- Automatic proposals for harness improvements
- Connections to deployment and incident systems

Section 14 gives the details of the later work and the conditions to start it.

**Decisions for the implementation**

- Language: TypeScript in strict mode, on a Node.js LTS release with a locked version
- Repository: one monorepo with pnpm workspaces
- Local profile: SQLite, local Docker, a local gateway, a local token issuer, and a local folder for evidence
- Company profile: Postgres, an external OIDC provider, the same gateway behind the company network, and an object store for evidence
- The command name `harness` is temporary

## 2. Terms

| Term | Meaning |
| --- | --- |
| Organization | The top entity. It owns teams, the policy baseline, and the budget |
| Team | A group of persons and repositories in one organization |
| Person | A human user with one or more roles |
| Role | Requester, approver, policy owner, operator, or budget owner |
| Agent identity | The identity of an agent. It is different from the identity of the person |
| Run | One attempt of an agent to do one task in one repository |
| Engine | The software that contains the agent loop, for example Claude Code |
| Adapter | The part of the harness that connects one engine to the runtime |
| Action | One typed operation that an agent requests, for example `git.push` |
| Policy gate | The code that gives a decision for each action |
| Decision | Allow, ask, or deny |
| Base commit | The commit of the target branch at the start of a run |
| Candidate commit | The commit that contains the changes of a run |
| Verification environment | A new container that does the checks on the candidate commit. The agent has no access to it |
| Plan | The versioned record of the work that the agent proposes. It has an ID, and it lists the affected modules (RUN-31) |
| Proof | The method that shows that one acceptance criterion is satisfied |
| Evidence | Files that show the result of the work, for example a test report or a screenshot |
| Assurance level | The set of controls that a run has, from A0 to A3 |
| Context manifest | The list of the instructions and files that the harness gave to the engine for a run |
| Configuration identity | The versions of all parts that can change a result: engine, model, prompt, context, skills, tools, policy, sandbox image, verifier, and repository commit |
| Profile | A set of implementations: `local` or `company` |
| Repo harness | The rules, checks, and task set in one repository |
| Waiver | A recorded exception to a rule, with an owner and an expiry date |
| Delivery | One transfer of the task and its context from the harness to the engine. A run can have many deliveries, and each delivery has its own context manifest |
| Engine session | One continuous operation of an engine in one phase of a run. A run can have many engine sessions |
| Context builder | The optional library in the runtime that selects permitted material for a task (section 7.3) |
| Organization repository | The repository that contains the rules and the shared skills of the organization (CTX-8) |
| Pending decision | The record of one wait for a person: a permission, a question, or a decision for the verification (RUN-29) |
| Execution record | The events of a run to its end state, closed with a digest (EVT-10). It shows what occurred. The configuration identity shows what was planned |
| Target commit | The base commit of the first run of a chain of runs (RUN-28) |
| Start commit | The commit where a run starts its work. For a child run, it is the candidate commit of its parent |
| Reservation | An amount of a budget that the gateway holds for one model call before it sends the call (GW-3) |

## 3. Architecture

The harness has three planes with different owners. The runtime is the only plane that starts work.

```text
CONTROL PLANE (one per company)
  Identity        persons, roles, agent identities
  Policy gate     allow, ask, or deny for each action
  Model gateway   keys, budgets, model rules
  Audit trail     decisions, costs, replay
        ^
        |  the runtime uses the API only
        |
RUNTIME (one per run)
  Triggers        CLI command or ticket status
  Engine adapter  one contract for all engines
  Sandbox         worktree or its copy only, no credentials
  Event log       append-only state of each run
        |
        |  the runtime reads the files at the base commit
        v
REPO HARNESS (one per repository)
  Rules           AGENTS.md and policy.yaml
  Checks          types, lint, tests, diff guard
  Verify CLI      starts the app, makes evidence
  Task set        tasks for evaluations
```

For each action, the runtime asks the policy gate for a decision. The runtime reads the rules and the checks of the repo harness at the base commit, so an agent cannot change them during a run. On one machine, the three planes are local processes and folders. In a company, a platform team operates the control plane, and each product team owns its repo harness.

A run uses three execution contexts. The agent has a different level of access in each context.

| Context | Function | Access of the agent |
| --- | --- | --- |
| Implementation | The agent makes the changes in the sandbox | Limited write access |
| Verification | The runtime does the checks on the candidate commit | No access |
| Publication | The orchestrator pushes the branch and opens the PR | No access |

| Package | Contents |
| --- | --- |
| `packages/contracts` | Event schema, policy schema, task schema, state machine, adapter interface, ports |
| `packages/repo-harness` | The repo commands: init, audit, verify, map. This package must not depend on the control plane or the runtime |
| `packages/verification` | The verification environment, the diff guard, and the evidence store |
| `packages/control-plane` | Identity, policy gate, budgets, audit API |
| `packages/runtime` | Triggers, run state machine, sandbox, event log |
| `packages/engines/*` | One package for each adapter |
| `packages/gateway` | Model gateway client and provider adapters |
| `packages/evaluations` | Task runner, configuration comparison, reports |
| `packages/cli` | The `harness` command |

A package is created at the milestone where it first gets code. The file `docs/architecture.md` describes the boundaries, the responsibilities, and the permitted dependency directions of all packages, also of the packages that do not exist yet.

## 4. Company model

The data model contains the full company from the first commit. The differences between one person and a company are data, not code.

| ID | Requirement |
| --- | --- |
| ORG-1 | Each stored record must contain `org_id` and a scope: organization, team, or run. A record with team scope or run scope must also contain `team_id`. Each event of a run must contain `actor_id` and `run_id`. The `actor_id` is the person who caused the event. If an agent or the runtime caused the event, the `actor_id` is the person who started the run. |
| ORG-2 | The code must not contain a special mode for one person. |
| ORG-3 | The roles are requester, approver, policy owner, operator, and budget owner. A person can have more than one role. |
| ORG-4 | Each agent must have its own identity. Its permissions must not be more than the permissions of the person who started the run. |
| ORG-5 | The rule “the approver is not the requester” must be on by default. Only a waiver in the organization config can set it to off. |
| ORG-6 | Each waiver must have a rule name, an owner, and an expiry date. After the expiry date, the waiver does not apply until a person renews it. A waiver applies until the end of its expiry date in UTC. The harness must examine it when it is used. An event that depends on a waiver must record the rule name, the owner, and the expiry date. |
| ORG-7 | The command `harness init` must make one organization, one team, one person with all roles, the waiver of ORG-5, and a policy of the organization with a value for each limit. |
| ORG-8 | The runtime must use the control plane only through its API. This also applies on one machine. In M2, this API operates in the process of the command, with the same examination of the token. There is no background process. |
| ORG-9 | The local token issuer and the external OIDC provider must give tokens with the same claims. The external provider comes in M5. |
| ORG-10 | No role can go around the policy gate, the checks, or the review. This rule includes the organization owner. These commands need a role: `approve`, `revise`, `refuse`, and `decide` need an approver. `answer` needs the requester of the run or an approver. `policy revoke` needs a policy owner. `run` needs a requester, and `run --continue` needs the person who started the run. `stop` needs the requester for own runs and an operator for other runs. Each person of the team can use `plan`, `inbox`, `status`, `agents`, and `replay`. |
| ORG-11 | The command `harness agents` must list each agent identity with its owner, its engine, its repositories, and its last run (M2). In the company profile, each agent must have a review date, and the harness must show a warning for an agent that had no run in 90 days (M5). |

```yaml
# ~/.harness/org.yaml after `harness init`
schema_version: 1
org: my-co
teams:
  - id: core
    members: [me]
roles:
  me: [requester, approver, policy-owner, operator, budget-owner]
exceptions:
  - rule: approver-differs-from-requester
    waived: true
    owner: me
    expires: 2027-06-30
knowledge:
  repo: ~/my-co-knowledge    # the organization repository (CTX-8)
repositories:                # `harness init` writes an empty list
  - id: billing
    team: core
    path: ~/work/billing
    target_branch: main
    git_host: { kind: github, owner: my-co, name: billing, credential: github }
profile: local
```

The file `org.yaml` lists each repository with its ID, team, path, target branch, and Git host. The harness must refuse a run in a repository that is not in this list. It must not use the remote address in the git configuration of the repository, because an agent can change it. The file contains only the names of credentials. The values are in `~/.harness/credentials/`, and the signing key of the local token issuer is in `~/.harness/keys/`. The two folders have the mode 0700 and the files have the mode 0600. The harness must refuse a file that is a link, that a different user owns, or that has a wider mode. The prices and the model aliases are in `~/.harness/models.yaml`, which the budget owner controls.

## 5. Policy

The policy gate gives a decision in code for each action before the action occurs. A rule that is only in a prompt is not a control.

| ID | Requirement |
| --- | --- |
| POL-1 | The input of a decision is the actor, the action, the resource, and the context. The output is allow, ask, or deny, with the ID of the rule. |
| POL-2 | The typed actions are `fs.read`, `fs.write`, `fs.delete`, `shell.exec`, `git.commit`, `git.push`, `net.fetch`, `mcp.call`, and `pr.open`. |
| POL-3 | The layers are organization, team, repository, and run. Deny has priority. A lower layer can only make the rules more strict. The policies of the organization and the teams are in the folder `policy/` near `org.yaml`. For a limit or a waiting time, the smallest value applies. For the permitted engines and models, only an entry that each layer with such a list contains applies. If no layer has a list, none is permitted. For the minimum assurance level, the highest applies. For `keep_days`, the value of the highest layer that gives one applies. Only the organization can select the image of the sandbox. |
| POL-4 | The harness must read the repository policy from the base commit of the target branch. It must not read the policy from the worktree. |
| POL-5 | A write to the policy paths, the check files, or the CI workflow files must always get the decision deny for an agent. The sandbox must also make these paths read-only (SBX-2). A comparison with a protected path must include the folder itself, hidden files, and links, and it must ignore the difference between capital and small letters. |
| POL-6 | Text in a tool result must not change the mode, the tier, or the rules. |
| POL-7 | The policy must set limits for each run: steps, cost, time, repair cycles, plan revisions, questions, and the depth of child runs. It must also set a time limit for each tool call and a daily cost limit for each person. The runtime must stop the run at a limit. If one of these limits has no value in any layer, the run must not start. |
| POL-8 | The policy must list the permitted model aliases, the permitted engines, and the minimum assurance level for each repository (section 7.1). From M3, the policy can also list the Git host accounts whose review comments are eligible (RUN-20), by account ID (GIT-4). If more than one layer has a list, only an account in all of them is eligible. Without a list, none is. |
| POL-9 | Each decision must go to the event log with the rule ID and the hash of the policy. |
| POL-10 | If the policy gate does not give a decision, each action that is not read-only must get the decision deny. |
| POL-11 | The command `harness policy test` must run a table of cases with expected decisions. The table is `.harness/policy-tests.yaml`. |
| POL-12 | The command `harness policy replay` must apply a proposed policy to recorded actions and show the differences. |
| POL-13 | Each typed action must have a class: read, write, or destructive. The destructive class includes `fs.delete`, a forced `git.push`, and each action that removes data. A rule must not give the decision allow to a destructive action. |
| POL-14 | The policy can set a maximum number of open agent PRs for a repository. The runtime must refuse a new run above this number. The command `harness status` must show the age of the oldest open agent PR (M3). |
| POL-15 | The policy of a run must not change during the run. The runtime must record the hash of the policy at the start and must use this policy for each decision of the run. In `preparing`, before `config.recorded`, the runtime must write one `policy.recorded` event with the full snapshot and its hash. After a crash, the runtime must use this snapshot. |
| POL-16 | The policy gate gives the permission. The sandbox and the verification environment apply the limits (sections 6.1 and 8.2). A typed action such as `shell.exec` can have effects that the gate does not see, so the gate must not be the only control. |
| POL-17 | A person with the policy owner role can add a revocation while runs are active. A revocation can only add a deny rule or remove a permitted model, engine, or key. The runtime must apply it to the next decision of each active run. The policy snapshot of POL-15 does not change: the revocation is a separate event, and the replay shows the snapshot and the revocation. |
| POL-18 | Only a person writes a change to a path that POL-5 protects. An agent can propose such a change as text in the explanation of a PR or in a review comment. An agent must not write the change. |
| POL-19 | In one layer, if more than one rule matches an action, the most strict decision applies: deny, then ask, then allow. The same order applies between layers. A layer with no rule that matches gives no decision. If no layer gives a decision, the default is allow for an `fs.read` inside the worktree of the run that POL-22 does not exclude, and deny for each other action. A deny or ask rule for a path in the worktree has priority over the default. The rule ID of a default is `default.<action>`. An organization that wants to prevent an allow in a lower layer must write a deny or ask rule. A pattern for a path or a branch uses the rules of `matchesPath`. A deny or ask pattern for a path ignores the difference between capital and small letters. An allow pattern does not. A host pattern is a full name, or `*.` and a name. In a pattern for a command, `*` matches each character. A rule for a command helps the person. It is not a control, because a command can be written in many ways (POL-16). |
| POL-20 | The class of `fs.read` is read. The class of `fs.delete` and of a forced `git.push` is destructive. The class of each other action is write, because `shell.exec`, `net.fetch`, and `mcp.call` can have an effect or can send data. A policy can change a class only to a more strict class. |
| POL-21 | The tier is 0 or 1. With tier 0, a run makes only a plan: the approval of the plan makes the run go to the end state `planned`, and the agent never gets write permission. With tier 1, the approval makes the run go to `running`. If more than one layer gives a tier, the lowest tier applies. If no layer gives a tier, the tier is 0. The policy schema must refuse each other value. |
| POL-22 | Before the runtime asks for a decision about a path, it must resolve relative parts and symbolic links. The baseline of the harness excludes these resources from `fs.read`: credentials, secrets that a scan found, restricted evaluation material (verifiers, reference solutions, and holdout tasks), private resources of the harness and of git, resources of other runs, and each path that is not resolved or is ambiguous. An excluded resource gets the decision deny with the rule ID `baseline.fs.read.<kind>`. No layer can change this. The list of exclusions is part of `packages/contracts` and has a version. The policy gate and the sandbox apply it from M2. |

```yaml
# .harness/policy.yaml
schema_version: 2
tier: 1            # 0 plan only, 1 PR with a human merge
assurance: { minimum: A2 }
engines: [own-loop, claude-code, codex]
models:  [default]
actions:                   # no match: allow for fs.read in the worktree, deny for the others (POL-19, POL-22)
  fs.write:
    allow: ["**"]
    deny: [".harness/**", ".github/workflows/**", "**/*.env"]
    ask:  ["db/migrations/**"]
  fs.delete:
    class: destructive     # a rule cannot give "allow"
    ask:  ["**"]
  shell.exec:
    allow: ["**"]          # the sandbox applies the limits (POL-16)
  git.push:
    allow: ["agent/*"]
    deny:  ["main", "release/*"]
  pr.open:
    allow: ["main"]        # the target is the target branch
  net.fetch:
    allow: ["registry.npmjs.org"]
network:                   # the lists of the proxy (SBX-3): exact names only
  hosts: ["registry.npmjs.org"]
  check_hosts: []          # hosts that a check can use after `setup` (VER-3)
budgets:
  steps: 60
  usd: 5
  minutes: 30              # active time only (RUN-19)
  tool_seconds: 120
  repair_cycles: 3
  plan_revisions: 2
  questions: 3
  child_depth: 3
waits:   { decision_minutes: 60, question_minutes: 60 }
limits:  { usd_per_person_per_day: 20, open_agent_prs: 5 }
evidence: { keep_days: 90 }
```

## 6. Run lifecycle

A run has nine working states and five end states. A run can repeat the plan, wait for a decision, and repair failed checks before it opens a PR.

```text
created -> preparing -> planning <-> awaiting_plan_approval      (revise: back to planning)
                           ^                |
                           |                | approved      (tier 0: to planned, an end state)
     (approval not valid)  |                v
                           |             running
                           |                |
                           |                v
merged <- pr_open <--------+------------ checking <-> repairing  (checks fail; up to the limit)
             |
             v
          closed

From planning, running, checking, or repairing:
                          awaiting_decision, then back to the same state
                          (or to planning, if the approval is not valid)
From each working state:  failed (a limit, a refused plan, or an error)
                          cancelled (a stop command, or the end of the PR of the chain)
End states: planned, merged, closed, failed, cancelled
```

This table lists all permitted transitions (RUN-22).

| From | To | Cause |
| --- | --- | --- |
| `created` | `preparing` | The runtime starts the run |
| `preparing` | `planning` | The configuration identity is recorded (EVT-11) |
| `planning` | `awaiting_plan_approval` | The agent proposed a plan |
| `awaiting_plan_approval` | `planning` | The person asked for a revision |
| `awaiting_plan_approval` | `running` | The person approved the plan, and the tier is 1 |
| `awaiting_plan_approval` | `planned` | The person approved the plan, and the tier is 0 (POL-21) |
| `running` | `checking` | The engine session ended |
| `checking` | `pr_open` | The checks are satisfactory and the PR is open (RUN-36) |
| `checking` | `repairing` | The checks failed (RUN-17) |
| `checking` | `planning` | The approval is not valid (RUN-18) |
| `repairing` | `checking` | The engine session ended |
| `planning`, `running`, `checking`, `repairing` | `awaiting_decision` | A pending decision (RUN-29) |
| `awaiting_decision` | The state that the run came from | The decision is resolved or expired (RUN-29) |
| `awaiting_decision` | `planning` | The approval is not valid (RUN-18) |
| `pr_open` | `merged` or `closed` | A person merged or closed the PR |
| Each working state | `failed` | A limit, a refused plan, an expired decision with this result, or an error |
| Each working state | `cancelled` | A stop command, or the end of the PR of the chain (RUN-28) |

The number of plan revisions and the number of repair cycles have limits. At a limit, the run goes to `failed`.

A run can go to `awaiting_decision` from `planning`, `running`, `checking`, and `repairing`. After the decision, the run goes back to the state that it came from (RUN-29), unless the approval of the plan is not valid (RUN-18).

| State | Meaning |
| --- | --- |
| `created` | The task is valid and the run has an ID |
| `preparing` | The runtime makes the worktree, the policy snapshot, the context manifest, and the sandbox, and records the configuration identity |
| `planning` | The agent writes the plan with read-only permissions |
| `awaiting_plan_approval` | The plan waits for a person with the approver role |
| `running` | The agent changes the code in the sandbox |
| `awaiting_decision` | An “ask” decision, a question of the agent, or a decision for the verification waits for a person |
| `checking` | The verification environment does the checks on the candidate commit |
| `repairing` | The agent corrects the failures that the checks found |
| `pr_open` | The PR is open and waits for a person |
| `planned` (end) | A person approved the plan of a run with tier 0. The run has no candidate commit and no PR |
| `merged` (end) | A person merged the PR |
| `closed` (end) | A person closed the PR without a merge |
| `failed` (end) | A limit, a refused plan, or an error stopped the run |
| `cancelled` (end) | A person stopped the run, or the PR of its chain ended while the run was not in `pr_open` |

| ID | Requirement |
| --- | --- |
| RUN-1 | A task must contain a goal, a category, and acceptance criteria. The categories are bug repair, feature, refactor, dependency update, and documentation. Each criterion must name its proof. The harness must reject a task that has a criterion with no proof. |
| RUN-2 | Each run must use a new worktree: a folder with the files of its branch, and with no git data (SBX-9). A run with no parent makes a new branch `agent/<run_id>`. A child run uses the branch of its parent. Before a child run starts, the runtime must remove the worktree of the parent, because only one run at a time can write to a branch. If the agent works on a copy of the worktree (SBX-2), the rules for the worktree apply to the copy. |
| RUN-3 | In the `planning` state, the agent must have read-only permissions. The harness must record the plan as an event. |
| RUN-4 | A person with the approver role must approve the plan before the agent can write. The person can approve the plan, ask for a revision with a comment, or refuse the plan. A refused plan makes the run go to `failed`. The number of revisions has a limit (POL-7). |
| RUN-5 | The agent must operate in the sandbox, through the adapter. |
| RUN-6 | The decision “ask” must stop the run until a person gives a decision. The run goes to `awaiting_decision` with a pending decision record (RUN-29). The decision of the person applies to one action digest, one actor, and one run, and it has an expiry time. If no person answers before the expiry time, the decision is deny. |
| RUN-7 | After the engine stops, the runtime must make the candidate commit and must do the verification of section 6.1. |
| RUN-8 | The diff guard must fail the run if the candidate commit changes a path that POL-5 protects. If the candidate commit deletes a test or makes a test empty, the run must stop for a decision from a person, and the PR must show the evidence that replaces the test. A change of a protected path is not a failed check: the run goes to `failed` with no repair cycle. |
| RUN-9 | A run with tier 1 is complete only when the checks are satisfactory and the evidence contains the proof of each criterion. A message from the agent is not sufficient. A criterion with the proof `human-review` stays open. The PR must list it as open. It does not count as shown. |
| RUN-10 | Only the orchestrator can push the branch and open the PR. The PR must contain the evidence, the SHA of the verified commit, the cost, the run ID, the policy hash, and an explanation from the agent: what changed, why, and how to do a test of the change. Before the publication, the orchestrator must get a decision for `git.push` and `pr.open`, with the token of the person who started the run. The commit of RUN-7 is not an action. The PR must keep three parts apart: the facts that the harness recorded, the results of the verification with their origin and environment (VER-13), and the statements of the agent. The facts must include the goal of the task, the ID, the hash, and the summary of the approved plan with its non-goals, its affected modules with the changed paths of VER-5, each earlier version of the plan with the reason for its replacement, the number of repair cycles, and the active time (RUN-19). The statements of the agent are the explanation, the assumptions of the plan, and the remaining risks. The agent wrote the texts of the plan, and a person approved them. The PR must label them so, because an approval does not show that a text is correct. |
| RUN-11 | Only a person can merge. The harness must not merge. |
| RUN-12 | After a crash, the runtime must continue a run from the event log. Each write operation must have an idempotency key. Before the runtime repeats an operation that has an effect outside the sandbox, it must read the actual state, for example the remote branch or the PR, and must compare it with the log. The command `harness run --continue <run>` continues a run. No other command starts an engine for a run that stopped. |
| RUN-13 | The command `harness stop --all` must stop each run that operates or waits, and must remove the containers and their volumes. When the runtime stops a session of an engine, it must stop the full container, because a child process can continue after the engine stops. A run in `pr_open` does not change with `--all`. A person can stop it with its ID. |
| RUN-14 | A proof can have the type `red-green`. The runtime must apply the test file of the candidate commit to a clean checkout of the target commit (RUN-28). The test must fail there because of an assertion, not because of a build error or an import error. The same test must be satisfactory on the candidate commit. This type is the default for a bug repair. The file `checks.yaml` can contain `proofs`. Each entry has an ID, a command that gets the path of one test file, a time limit, and a report format. If the report does not show an assertion failure, there is no proof. |
| RUN-15 | The command `harness inbox` must list each plan that waits for approval and each pending decision, for all runs. It must show the ID of each plan, and the ID, the kind, and the expiry time of each pending decision. |
| RUN-16 | The runtime must record each review comment of a PR as an event of the run. The status command must list the comments and the denials that occur more than one time in a repository. A person changes a frequent comment into a check or a rule. The harness must not do this automatically. |
| RUN-17 | If the checks fail, the run must go to `repairing` and then to `checking` again. The number of repair cycles has a limit (POL-7). At the limit, the run must go to `failed`, and the inbox must show the failures. |
| RUN-18 | If the goal, the acceptance criteria, or the list of affected modules changes after the approval, the approval is not valid. The runtime must write `plan.invalidated`, and the run must go to `planning`. The agent must propose a new version of the plan, and this version counts as a plan revision (POL-7). The runtime must find such a change in two ways: a person gives a changed task (RUN-24), or the candidate commit changes a path that is not in the affected modules of the approved plan. For the second way, the runtime must use the changed paths of VER-5 in the `checking` state, before the checks start. |
| RUN-19 | A stop command, a time limit, or a budget limit can end a run from each working state. The run must record the cause. The time limit of a run counts only the time in `preparing`, `planning`, `running`, `checking`, and `repairing`. The time that a run waits for a person does not count. The states `awaiting_plan_approval` and `pr_open` have no time limit. While a run waits, the runtime can remove its container and must be able to make it again (RUN-12). |
| RUN-20 | A run can have a parent run. Work on the review comments of a PR is a child run. Each run record must contain `parent_run_id` and `workflow`. In this specification, the value of `workflow` is always `single`. A review comment is eligible for a child run only if the policy lists the account of its author (POL-8), or if the person who starts the child run selects the comment by its ID. The run must record each selection. The runtime must record all other comments, but must not give them to the agent. The eligibility applies to one version of a comment: the text in the log when the child run started. Immediately before the first delivery, the runtime must read the comments again and must exclude a comment that changed or that a person deleted. Later deliveries use the recorded text. The policy alone does not make a comment eligible if an agent identity wrote it, or if its last editor is not known or is not its author. An eligible comment is still data (SEC-3) (M3). |
| RUN-21 | The runtime must accept an outcome event for a merged run: revert, defect, or incident. A person adds an outcome with the command `harness outcome`. The schema is part of M0. Automatic sources of these events are not scheduled. |
| RUN-22 | All permitted transitions between states must be in one table in `packages/contracts`. The runtime must refuse a transition that is not in the table. |
| RUN-23 | The agent can ask the person a question with the command `harness ask` in the sandbox. The run must go to `awaiting_decision` (RUN-29), and the inbox must show the question. The person answers with `harness answer`. The question and the answer are events. If no person answers before the expiry time, the command gives the result “no answer”, and the agent must write its assumption in the explanation of the PR. A question with the option `--blocking` has no such result: at the expiry time, the run must go to `failed`. The number of questions for each run has a limit (POL-7). An engine that operates in the process of the harness can send the question directly. For a different engine, the adapter must give a way that is not `shell.exec`. A question is not an action. The wait for an answer does not count for the time limit of the tool call. If the container was removed during the wait, the answer comes in the recovery delivery. |
| RUN-24 | An answer to a question is data for the agent. It must not change the policy, the tier, or an approval. The runtime must not decide from the text of an answer that the scope changed. To change the goal or the acceptance criteria, the person gives the changed task with the option `--task` of `harness answer`. The runtime must validate this task (RUN-1), and RUN-18 applies. |
| RUN-25 | Each agent branch must have a maximum of one run that can write. A run can write in the states from `preparing` to `repairing`. A run in `pr_open` does not write, so a child run can use the branch. While a child run is active, its parent stays in `pr_open`. The runtime must refuse a second writing run on the same branch. A child run uses the engine of its parent unless the person gives a different engine. |
| RUN-26 | A chain of child runs has a depth limit (POL-7). At the limit, the runtime must refuse a new child run, and the inbox must show the cause. |
| RUN-27 | A trigger must not start a run from an event that an agent identity made, for example a comment of an agent on its PR. Only an event from a person can start a run. |
| RUN-28 | Each run must record three commits: the target commit, the start commit, and the candidate commit. The target commit is the base commit of the first run of the chain. The start commit of a child run is the candidate commit of its parent. The verification and the red-green proof use the target commit as the base. The review of a child run shows the changes from its start commit. When a person merges or closes the PR, each run of the chain that is in `pr_open` must go to the same end state. A run of the chain in a different working state must go to `cancelled`, with the cause `pr_merged` or `pr_closed`. A run that is already in an end state does not change. |
| RUN-29 | Each wait for a decision is a pending decision record. The record contains an ID, a kind (permission, question, or verification), the state that the run came from, the time of the request, the expiry time, and the action digest if there is one. A run can go to `awaiting_decision` from `planning`, `running`, `checking`, and `repairing`. After the decision, the run must go back to the state that it came from. If a person changes the scope with the answer (RUN-24), RUN-18 applies and the run goes to `planning`. If a person denies a decision for the verification, the run goes back to `checking`, and the runtime must record a failed check with the reason of the person. RUN-17 then applies. At the expiry time, a permission gets the decision deny (RUN-6), a question gets the result of RUN-23, and a decision for the verification makes the run go to `failed`. A run has a maximum of one pending decision at a time. If a second action needs a decision of a person while one is pending, the action must wait. The runtime requests its decision after the first is resolved. |
| RUN-30 | The commands `harness decide` and `harness answer` must use the ID of the pending decision, not the ID of the run. The runtime must refuse an answer for a decision that is resolved or expired. |
| RUN-31 | A plan must contain an ID, the run ID, a version number, the hash of the task, a summary, the steps, the list of affected modules, the assumptions, and the non-goals. The summary must state the problem and the intended outcome. The lists of assumptions and non-goals can be empty, but must be present. They inform the person. They give no permission and do not limit the changes: the affected modules do this (RUN-18). If the agent cannot plan without an answer, it must ask it as a blocking question (RUN-23) and must not write it as an assumption. Each affected module is a name with one or more path patterns. The runtime must validate the plan, calculate its hash, and record it in `plan.proposed`. A plan must not change after this event: a revision is a new version with a new ID. |
| RUN-32 | The commands `harness approve`, `harness revise`, and `harness refuse` must use the ID of the plan, not the ID of the run. The runtime must refuse the command if the plan is not the newest version or if the run is not in `awaiting_plan_approval`. The event must record the ID and the hash of the plan. |
| RUN-33 | The parent of a new child run must be the newest run of the chain that is in `pr_open`. If a child run ends in `failed` or `cancelled`, its parent stays in `pr_open` unless the PR ended, and the runtime must set the local branch back to the start commit of the child run. A person can then start a new child run from the same parent. |
| RUN-34 | When a run goes to `planned`, the runtime must keep the plan in the event log and must remove the worktree and the local branch of the run. A run in `planned` cannot continue and cannot be a parent. To do the work, a person starts a new run with tier 1. The new run makes its own plan and needs its own approval. |
| RUN-35 | The first event of a run must be `run.state` with the state `created`. Its payload must contain the repository, the task and its hash, the engine, the tier, `workflow`, `parent_run_id` if there is a parent, the target commit, and the start commit. For a run with no parent, the start commit is the target commit. If the policy snapshot of POL-15 gives a different tier, the run must go to `failed`. |
| RUN-36 | Each engine session of `running` or `repairing` must end with a `candidate.created` event, also if the commit did not change. In `checking`, the order is: one `check.result` for each check of the current candidate commit, then `publication.completed` for the same commit, then the change to `pr_open`. A publication needs an approved plan, one satisfactory check or more, no failed check, and no denial of this commit by a person. A failed check blocks the publication, and a later result of the same check in the same cycle is not permitted. The run goes to `repairing` only if a check failed. A new session starts a new cycle with no results. After the publication, the run can go only to `pr_open`, `failed`, or `cancelled`. If a crash occurs between the publication and `pr_open`, the runtime must read the state of the PR (RUN-12) before it continues. |

The proof types are `red-green`, `test`, `verify`, and `human-review`. The list can get more types later, for example `contract`, `visual`, `performance`, and `migration`.

```yaml
# Example of a task
schema_version: 1
goal: The invoice total uses the tax rate of the customer.
category: bug repair
criteria:
  - text: The total is correct for a customer with a 5% tax rate.
    proof: { type: red-green, test: tests/invoice-total.spec.ts }
  - text: The invoice view shows the corrected total.
    proof: { type: verify, script: invoice-view }
```

```yaml
# Example of a plan
schema_version: 1
id: "0042-p1"
run_id: "0042"
version: 1
task_hash: "sha256:<task>"
summary: The invoice total ignores the tax rate of the customer. After the change, the total uses this rate.
steps:
  - Add a failing test for a customer with a 5% tax rate.
  - Use the tax rate of the customer in the calculation.
modules:
  - name: billing
    paths: ["src/billing/**", "tests/invoice-total.spec.ts"]
assumptions: [Each customer has one tax rate.]
non_goals: [The tax rates of old invoices do not change.]
```

**Procedure for the developer**

1. Write the task with the goal, the category, and the acceptance criteria. Give a proof for each criterion.
2. Start the run: `harness run task.md --engine <id>`.
3. Read the plan. Approve it, ask for a revision, or refuse it. With tier 0, the run ends after the approval.
4. Open the inbox. Give a decision when the harness asks.
5. Read the diff, the explanation, and the evidence in the PR.
6. Merge the PR if the work is correct.
7. If the work is not correct, write review comments and start a child run: `harness run --parent <run>`. As an alternative, close the PR.

### 6.1 Verification

The agent does the work in the sandbox. A different container shows that the work is correct. The agent cannot change the checks, the verifiers, or the evidence.

| ID | Requirement |
| --- | --- |
| VER-1 | The verification environment must be a new container for each candidate commit. The agent and the engine must have no access to it. |
| VER-2 | The inputs are a clean checkout of the candidate commit, the check definitions and the verify scripts from the base commit (for `harness repo verify`, from the rules commit of VER-20), the acceptance criteria, and the locked versions of the verifiers. In a verification for a run, each file that POL-22 excludes must be empty. A file that is excluded only because of a finding that a person permitted (SEC-6) keeps its content. The report must name the empty files. |
| VER-3 | The network must be off during verification. A check can use a host only if the policy allowlist names it. Only a container can apply this. Before M2, the report of `harness repo verify` must state that the network was on. During `setup`, the container can use the hosts of the policy allowlist. Before the first check, the network must be off. A check can use only a host that the policy names for checks. |
| VER-4 | Each evidence item must contain the SHA of the candidate commit, a hash of its content, its `origin` (VER-13), and its `environment` (VER-13). If the commit changes, the evidence is stale, and the runtime must do the verification again. |
| VER-5 | The verification must calculate the list of changed paths from the candidate commit. It must not use the report of the agent. The diff guard (RUN-8) and the PR use this list. |
| VER-6 | If the candidate commit changes a lock file, a script in a package manifest, a configuration of a package manager (for example `.npmrc` or `.pnpmfile.cjs`), or a test configuration, the run must stop for a decision from a person before the PR opens. A configuration can also be a field of a manifest, for example `jest` in `package.json`. If the harness cannot read the scripts of a manifest that can contain them, for example a `Makefile`, each change to this manifest needs the decision. |
| VER-7 | The evidence store must keep each file under the hash of its content. The database keeps the metadata and the reference. |
| VER-8 | The command `harness repo verify` must do the checks and the verify scripts for a commit and must write the evidence. Before M2, VER-14 also applies. It must operate without the control plane (M1). |
| VER-9 | On the Git host, the harness check must be a required status check, and a new commit must remove an earlier approval. The command `harness repo audit` must report if these settings are missing (M3). |
| VER-10 | For a repair, the runtime must give the agent only the output of the failed checks and the failed verify scripts of the repository, for the current candidate commit, and the reason of a person who denied a decision for the verification (RUN-29). It must not give the output of an evaluation verifier, a reference solution, or a holdout task. |
| VER-11 | Before the evidence store keeps a file, the runtime must hide the secrets in it (EVT-4). In M1, the harness hides the values that match a list of known secret patterns, and the report must state that this list is not complete. Access to an evidence file must obey the scope of its run (ORG-1). The policy must set the time that the store keeps evidence. |
| VER-12 | The code of a candidate commit can change each file and each exit code of the process and the container in which it operates. Thus the runtime must record each exit code, each time, and the hash of each output file from outside the container. The container must not be able to write to the evidence store, the event log, or the result of a check. The runtime must copy files out of the container only after the container stops, and must use them as data (SEC-3). If a command has no exit code, the record must contain the cause: time limit, memory limit, or container lost. Such a result is a failure (VER-18) (M2). |
| VER-13 | Each evidence item must have an `environment`: `none` if no code of the candidate commit operated to make it, for example the result of the diff guard; `container`; or `host` (VER-14). Each item must also have an `origin`. The value is `harness` only if no code of the candidate commit operated in the process and the container that made the result, for example a driver that sends requests to the application from a different container. In all other cases, the value is `candidate`, for example for a unit test that imports the changed code. An item with the environment `none` has the origin `harness`. An item with the environment `host` always has the origin `candidate`, because code on the host can change each process and file of the user. The PR must show the origin of each proof. An origin of `candidate` does not block a run (M1, and M2 for `container`). |
| VER-14 | For each repository, the default of `harness repo verify` is the static inspection: the diff guard (RUN-8), the list of VER-6, and the other controls that execute no code of the commit. Before the container of VER-1 exists (M2), the command can execute the code only on the computer that starts it. This is permitted only for a commit that a person trusts, for a controlled fixture, or in a CI environment that is isolated and has no secrets. The command must then contain `--execute-on-host=<full SHA>` with the SHA of this commit, and `--basis` with `trusted-commit`, `fixture`, or `isolated-ci`. The harness must read these arguments only from the command, not from a file, an environment variable, or a default value. If the static inspection finds a condition of VER-15 that is not accepted, the code must not operate, also with these arguments. The SHA prevents the execution of a different commit. It does not show that a person gave the permission, and the harness cannot examine the basis. The report must state this. M1 gives no isolation: the code gets all permissions of the user. The evidence must have the value `host` in `environment`, and a verification on the host does not count as the control “verification environment” of ASR-10. The runtime must never use these arguments. The isolation, the runtime policy, and the independent verification come in M2 (M1). |
| VER-15 | In `harness repo verify`, these conditions need a decision from a person: a change to a path that POL-5 protects, a change in the list of VER-6, a deleted or empty test (RUN-8), and a changed path that a file system can join with a different path of the commit, for example `SRC/a` and `src/b`. The command must then execute no code of the commit and must stop with code 2. A person can start it again with `--accept=<full SHA>`, with the SHA of this commit, and with `--decision-ref=<text>`, which names the record of the decision, for example the address of an approval. The harness must read these arguments only from the command. The report must list each accepted condition and the reference, and must state that the harness did not examine who made the decision. The checks still come from the rules commit (VER-20). For a run, `--accept` does not exist: RUN-8 and VER-6 apply (M1). |
| VER-16 | The command `harness repo verify` operates without a run. Its evidence must have the organization `local`, the team `local`, and the run ID `verify-<first 12 digits of the SHA>-<start time>`. The evidence store must be outside the repository, in the state folder of the user. The option `--evidence <folder>` can give a different folder. The command must refuse a folder in the repository, in its working files, or in the checkout of the commit (M1). |
| VER-17 | The command `harness repo verify` must write a report with these items: the SHA of the commit, of the diff base, and of the rules commit, and how they were found (VER-20), the source of the checks (VER-19), the changed paths, each condition of VER-15, the basis of VER-14, the result, the exit code, and the time of each command, the ID and the origin of each evidence item, and the limits of VER-3, VER-11, VER-12, VER-14, and VER-15 that apply. It must state that code that operated on the host could change each result, the report, and the evidence, also the items with the origin `harness`. Thus code 0 with an execution on the host is not an independent verification. The report is the file `report.json` in the evidence folder of the run, with a schema version (DAT-2). The command must also print a summary. Its exit codes are: 0, all checks of the rules commit passed; 1, a check failed; 2, a person must decide; 3, the static inspection passed, but the code was not executed; 4, only checks of the commit itself passed (VER-19); 64, an argument or a configuration file is not correct. Only code 0 is a successful verification (M1). |
| VER-18 | Each check, setup command, and verify script that applies to the commit is mandatory. If one fails, does not start, goes above its time limit, or has no result, the verification fails with code 1. The origin of the evidence has no effect on this: evidence with the origin `harness` cannot replace a failed check with the origin `candidate`, and a failed check with the origin `candidate` blocks too. No option can ignore a failed check (M1). |
| VER-19 | If the rules commit has no `checks.yaml`, there is no independent definition of the checks. This is a condition of VER-15 itself, and the command stops with code 2. After `--accept`, the command can use the `checks.yaml`, the verify scripts, and the patterns of the test files of the examined commit. If this commit has no `checks.yaml` too, the command must stop with code 64. The report must show the source of the checks as `candidate`, and must state that the commit defined its own checks. If they pass, the result is code 4, not code 0. CI must not show code 4 as a success. A person decides about the merge of the first repo harness. After the merge, the next commit has independent checks. If the rules commit has a `checks.yaml` that is not valid, the command must stop with code 64 and must not use the file of the examined commit (M1). |
| VER-20 | The command `harness repo verify` must use two commits: the diff base, for the changed paths, and the rules commit, for `checks.yaml` and the verify scripts. With the option `--base <commit>`, both are this commit, and it must be an ancestor of the examined commit. Without it, the rules commit is the newest commit of the target branch, and the diff base is the merge base of the examined commit and the target branch. Thus a commit that starts from an old commit cannot use old checks. The target branch comes from the first of these that is given: the option `--target <branch>`; the setting `harness.targetBranch` of the local git configuration, which `harness repo init --target <branch>` writes; or the default branch of the remote `origin`. A branch name means the branch of the remote `origin`. If the repository has no such remote, it means the local branch. A source that is given but not found must not lead to the next source. No branch name is a part of the harness. The examined commit must not select these commits: a target branch in its files has no effect. The command must show the two SHAs and their source. The report must state that the target branch comes from the local repository, which an agent can have changed. It must stop with code 64 if a commit is not found, if the commit of `--base` is not an ancestor, if the diff base is the examined commit, if there is no merge base or more than one, or if the history is not complete (a shallow clone) and `--base` is not given (M1). |
| VER-21 | In CI, a decision of VER-15 must be a separate action of a person. A workflow that starts because of a commit or a PR must never contain `--accept`, and must not make this argument from the SHA of the event. Such a workflow must stay failed at code 2. A person then examines the commit, and starts a different workflow by hand, with the full SHA as an input. The definition of this workflow and its build of the harness must come from the target branch, not from the commit. It must stop if the SHA is not the head of the PR, and it must use the address of its own run as `--decision-ref`, because the CI system records who started it. A job that executes no code of the commit must then write the result as a status of this SHA, with a different name than the check of the PR. The check of the PR stays failed. A person who merges examines this status and merges in spite of the failed check. A new commit needs a new decision. The harness cannot make sure that only permitted persons can start this workflow or merge: the settings of the Git host must do this. On a Git host that uses the workflow file of the commit for a PR, the commit can change its own check. Thus the check of the PR must also use a build of the harness from the target branch, and its result is information for the reviewer, not a control (M1). |
| VER-22 | The command `harness repo verify` must read the commits through a new private git folder that uses only the objects of the repository. It must not use the configuration, the hooks, the filters, the file monitor, or the external programs of the repository, the user, or the computer. The program `git` must not come from the repository. The command must calculate the name of each object again from its content, because an agent can change the folder `.git`. If an object is absent or changed, the command must stop with code 64. The clean checkout must also come from this folder. It must contain exactly the bytes of the commit: no attribute of the repository, for example `eol`, `ident`, `working-tree-encoding`, or `filter`, can change them. The command can read the setting `harness.targetBranch` (VER-20), the references, and the name of the default branch of `origin`, but only as data. The command must find the target branch and the SHAs, and do all other work, with no operation of git that examines the working files of the repository, because an agent can have changed them. These rules for git also apply to `harness repo init` and `harness repo audit` (M1). |
| VER-23 | The arguments of `harness repo verify` must agree. The command must stop with code 64, before all other work, if a SHA is not full, if the SHA of `--accept` or `--execute-on-host` is not the examined commit, if `--accept` is given without `--decision-ref` or the opposite, if `--execute-on-host` is given without `--basis` or the opposite, if the basis is not in the list of VER-14, or if `--base` and `--target` are both given. If nothing needs a decision, `--accept` is permitted, and the report states that it was not necessary. If two results are possible, the order is 64, 2, 1, 4, 3, 0 (M1). |

## 7. Engine adapter

The harness does not contain a vendor agent. Each engine connects through one adapter, and all adapters obey one contract.

```ts
export interface EngineAdapter {
  readonly id: string;                      // "own-loop", "claude-code", "codex"
  capabilities(policy: CompiledPolicy): EngineCapabilities;
  prepare(ctx: RunContext): Promise<PreparedEngine>;  // once for each session: write the temporary engine config
  start(engine: PreparedEngine, delivery: Delivery): EngineSession;
  resume(engine: PreparedEngine, sessionId: string, delivery: Delivery): EngineSession;  // only if capabilities.resume
}

export interface EngineSession {
  readonly events: AsyncIterable<EngineEvent>;   // gives the session ID first, and the result last. The adapter makes the result if the engine gives none
  stop(reason: StopReason): Promise<void>;       // ends the session. Then the runtime stops the full container (RUN-13)
}

export type Phase = "planning" | "running" | "repairing";

// One transfer to the engine (CTX-1)
export interface Delivery {
  phase: Phase;
  reason: "start" | "revision" | "repair" | "recovery";
  task: TaskSpec;
  plan?: Plan;                              // the approved plan, or the plan to revise
  feedback: Feedback[];                     // failed checks, plan comments, or review comments; data only (SEC-3)
  manifest: ContextManifest;                // section 7.2
  items: ContextItem[];                     // the text that the manifest describes
}

// Availability is one fact. Mediation is a different fact, and only an enabled operation has it (ASR-5)
export type OperationControl =
  | { availability: "enabled"; mediation: "hook" | "request" | "none" }
  | { availability: "unavailable"; by: "engine-config" | "sandbox" | "not-present" };

export type OperationKind = "file" | "shell" | "network" | "mcp" | "hostedTools";

export interface EngineCapabilities {
  candidate: boolean;       // the harness can get the changes of the engine as a candidate commit
  operations: Record<OperationKind, OperationControl>;
  actionControl: boolean;   // a hook or a request of the engine asks the policy gate before a tool operates (ASR-5)
  controlFailure: "block" | "allow" | "unknown";  // what the engine does with a tool call if its action control fails (ASR-8)
  gateway: boolean;         // model calls can go through the harness gateway
  modelSnapshot: boolean;   // the engine reports the exact model
  localSandbox: boolean;    // the engine operates in the harness sandbox
  events: boolean;          // the engine gives a stream of events
  resume: boolean;          // the engine can continue a session; no effect on the assurance level
}

// "unverified" is a status. It is not an assurance level (ASR-9)
export type Verification = "verified" | "failed" | "unverified";

// The input for the assurance level (ASR-9)
export interface CapabilityReport {
  adapterVersion: string;
  engineVersion: string;
  sandboxImageDigest: string;
  stated: EngineCapabilities;
  status: {                 // one status for each field of EngineCapabilities
    operations: Record<OperationKind, Verification>;
  } & Record<Exclude<keyof EngineCapabilities, "operations">, Verification>;
}

// The controls that the profile provides (ASR-10)
export type ProfileControls = Record<
  "verification" | "prChecks" | "sandbox" | "gateway" | "eventLog",
  Verification | "absent"
>;

export type AssuranceResult =
  | { status: "confirmed"; level: "A0" | "A1" | "A2" | "A3"; blockers: string[] }  // why not the next level
  | { status: "unconfirmed"; blockers: string[] };                                // no level

// The level of a run. M2 has only the first value (ASR-2)
export type RunAssurance =
  | { status: "not-calculated" }
  | { status: "confirmed"; level: "A0" | "A1" | "A2" | "A3"; capabilities: EngineCapabilities };

export interface RunContext {
  run: RunIdentity;                         // org, team, actor, run, repo, parent run, target commit, start commit
  phase: Phase;                             // "planning" gives read-only permissions (RUN-3)
  policy: CompiledPolicy;                   // the snapshot of POL-15
  assurance: RunAssurance;                  // section 7.1
  workspace: string;                        // path of the worktree in the sandbox
  gate(request: ActionRequest): Promise<Decision>;    // the policy gate
  tools: ToolPort;                          // the four tools in the container, for an engine that operates in the harness
  ask(question: Question): Promise<Answer>; // a question to the person (RUN-23)
  gateway: { baseUrl: string; runKey: string };
}
```

| ID | Requirement |
| --- | --- |
| ENG-1 | Each adapter must be satisfactory in the same contract test suite. |
| ENG-2 | Each adapter must state its capabilities. The runtime must calculate the assurance level of a run from the verified capabilities (ASR-9) and the controls of the profile (ASR-10). |
| ENG-3 | The adapter must write the engine config in a temporary directory. The engine must not read the personal config of the developer. |
| ENG-4 | For each enabled operation kind with the mediation `hook` or `request`, the adapter must send each tool call to `gate` before the tool operates. If the engine has a setting that blocks a tool call when its action control fails, the adapter must turn it on. If a tool of the engine sends no hook call and no request, the adapter must turn it off, or a different control must prevent its effect. If this is not possible, the mediation of its operation kind is `none`. Section 7.1 gives the effect of a missing action control on the assurance level. |
| ENG-5 | The adapter must change each engine event into the event format of section 8.3. |
| ENG-6 | Each run must record the name and the version of the engine. The version must be locked in the harness config. |
| ENG-7 | Adapters must use only documented interfaces of the engine. |
| ENG-8 | A contract test must show each capability that an adapter states. A statement in the documentation of a vendor is not sufficient. The same tests and the same standard apply to each engine, also to the own loop. |
| ENG-9 | Each engine must get the rules of a repository from the canonical file `AGENTS.md`. If an engine reads a file with a different name and the repository has no pointer file for it (REPO-11), the adapter must supply a pointer in the temporary engine config. The adapter must not copy the rules, and this pointer must not be in the candidate commit (M3). |
| ENG-10 | Each phase of a run must use a new call of `prepare`, so that the permissions of the engine agree with the phase. The runtime must write an `engine.session` event with the phase and the session ID when a session starts, and with the result when it ends. |
| ENG-11 | After a crash, or after the runtime removed a container during a wait, the runtime must continue the phase with the delivery reason `recovery`. If the engine can resume and its session state is available, the runtime can use `resume`. If not, it must use `start` with a delivery that it builds from the event log. A run must not depend on the session state of an engine. |

### 7.1 Assurance levels

The assurance level states which controls a run has. Each level includes the controls of the levels below it.

| Level | Controls | Typical use |
| --- | --- | --- |
| A0 | The verification of the candidate commit and the PR checks | Cloud agents of a vendor |
| A1 | A0, and the harness sandbox | Engines with no action control or no gateway |
| A2 | A1, an action control that asks the policy gate for each enabled operation (ASR-5), and the model gateway | Standard engineering work |
| A3 | A2, the exact model snapshot, and the full event record | Protected repositories |

| ID | Requirement |
| --- | --- |
| ASR-1 | Each repository must state its minimum assurance level in the policy (POL-8). The default is A2. |
| ASR-2 | If a run cannot have the minimum level, or if its engine has no confirmed level, the runtime must reject the run. The runtime must not use a lower level. This requirement applies from M3. In M2, each run must record that its level was not calculated, and must not state a level. The runtime must then show, at each start of a run, the minimum level of the repository and that it is not applied. |
| ASR-3 | Each run must record its assurance level and the capabilities that gave this level (M3). |
| ASR-4 | A subscription login that sends model calls directly to the vendor removes the gateway capability. Such a run cannot have a level above A1. |
| ASR-5 | For each operation kind (file, shell, network, MCP, and hosted tools), an adapter must state the availability apart from the mediation. An action control is a hook that the engine calls, or a request that the engine sends and for which it waits, before a tool operates. Level A2 or A3 needs an action control that operates (`actionControl`) and that blocks on a failure (`controlFailure` is `block`). It also needs one of these conditions for each operation kind: the operation is enabled and the action control sends each tool call of this kind to the policy gate, except for a tool whose effect a different control prevents (ENG-4), or the operation is unavailable because the engine config, the sandbox, or the engine itself prevents it. If one condition is not satisfied, the run cannot have a level above A1. An unavailable operation, for example a shell that is off, does not decrease the level. |
| ASR-6 | An action control of an engine does not see the effects of a child process. The sandbox must apply the limits for these effects (SBX-6, POL-16). An assurance level must not depend on an action control for them. |
| ASR-7 | A contract test must show the availability and the mediation of each operation kind for each adapter (ENG-8). The levels in the engine table are targets, not results. An engine gets a level only from its test results. |
| ASR-8 | An action control fails if it crashes, goes above its time limit, gives output that is not valid, or cannot get a decision from the policy gate. A request also fails if its receiver stops, closes the connection, answers with an error, or gives no answer. If the engine waits for an answer with no end, the tool does not operate, and the time limit of the run must end the wait. The value of `controlFailure` is `block` only if the engine blocks the tool call in each of these cases. The contract test must cause each case for each operation kind that uses the action control, and must show that the tool did not operate. If one case is not tested, the value is `unknown`. The values `allow` and `unknown` have the same effect on the assurance level. |
| ASR-9 | Each capability has a verification status: `verified`, `failed`, or `unverified`. The status comes from the contract tests and is valid only for the tested versions of the adapter, the engine, and the sandbox image. If the status is not `verified`, the runtime must use the value that gives no assurance: enabled with no mediation for an operation, `unknown` for `controlFailure`, and `false` for the other capabilities. An unavailable or unknown capability must not contribute to a level. The status is not an assurance level. |
| ASR-10 | The profile must give a status for each control that it provides: the verification environment, the PR checks, the sandbox, the gateway, and the event log. A control counts only if the contract suite of its implementation is satisfactory. A0 needs the verification environment, the PR checks, and `candidate`. If the conditions of A0 are not satisfied, the engine has no confirmed level. A1 also needs the sandbox of the profile and `localSandbox`. A2 also needs the gateway of the profile, `gateway`, and ASR-5. A3 also needs the event log of the profile, `events`, and `modelSnapshot`. The calculation must also give each condition that prevented the next level. |

| Engine | Start interface | Action control | Target level | Milestone |
| --- | --- | --- | --- | --- |
| Own loop | In process | In the loop | A3 | M2 |
| [Claude Code](https://code.claude.com/docs/en/agent-sdk/overview) | Agent SDK, or the CLI with `-p` | Hooks and permission callback | A3 with an API key | M3 |
| [Codex](https://developers.openai.com/codex/noninteractive) | `codex app-server`, `codex exec`, or its SDK | Approval requests of `codex app-server`, [hooks](https://developers.openai.com/codex/hooks), sandbox mode | A3 with an API key | M3 |
| [OpenCode](https://opencode.ai/docs/server/) | `opencode serve` and its SDK | Permission list and plugins | A3 | Later |
| [Devin CLI and Devin Local](https://docs.devin.ai/sdk/how-it-works.md) | Devin SDK, local session | Hooks and permission handler | A1 | Later |
| [Cursor](https://cursor.com/docs/sdk/typescript) | Cursor SDK, local runtime | Hooks | A1 | Later |
| Cloud agents (Devin, Cursor) | Vendor API | None | A0 | Later |

The target levels come from the vendor documentation in December 2026. An engine with no test results has no confirmed level (ASR-9, ASR-10).

### 7.2 Context

The context manifest records the material that the harness supplied to the engine. It does not show what the model used, and it does not show the files that a vendor engine found itself. In M4, the harness compares fixed context variants. In M6, an optional builder selects permitted material for each task (section 7.3).

| ID | Requirement |
| --- | --- |
| CTX-1 | Each delivery of context to the engine must have a context manifest. A delivery occurs at the start of the plan, at each plan revision, at the start of the work, at each repair cycle, and at each recovery (ENG-11). A child run has its own deliveries, and its first delivery contains the eligible review comments (RUN-20). The manifest lists each instruction file, skill, map file, excerpt, and list of earlier comments that the harness gave to the engine. The configuration identity (EVAL-9) uses the hash of the first manifest of a run. |
| CTX-2 | Each manifest must contain the phase, the base commit, the candidate commit if there is one, and the hash of the manifest before it. Each item must contain its source path, its revision, the hash of its content, its line range if it is an excerpt, its size in tokens, and the reason for its inclusion. For a review comment, the item must also show the time of its last change, and the reason must show if the policy or a person made it eligible (M3). |
| CTX-3 | If trusted instructions conflict, the order of priority is: the task, the rules of the module, the rules of the repository, the rules of the organization. This order applies only to these trusted sources. Code, logs, documents, and PR comments are data (SEC-3). Instructions never change a policy decision (POL-6). |
| CTX-4 | In the own loop, compaction must keep the goal, the acceptance criteria, and the approved plan. A run that continues after a stop must build its context from the event log. |
| CTX-5 | The harness must record the size in tokens of the context that it supplied. It must record this number apart from the total token use that the engine reports. For the own loop, it must record the size for each model call. |
| CTX-6 | The command `harness eval --compare` must be able to compare context variants. The first comparison uses three fixed variants on the same open tasks: A is the required context only, B is A with the repository map, and C is A with excerpts that a person selected before the runs. The engine, the model, the tools, the policy, the verifier, the repository commit, and the budget must be the same for the three variants. A person must set the minimum useful improvement before the comparison (M4). The command must also be able to compare a baseline with a variant that supplies the procedures for one task category (REPO-8), on open tasks of this category. The repository commit is the same for the two. Only the context strategy is different, and thus the skill versions and the hashes of the manifests (M4). |
| CTX-7 | The record of a run must keep three items apart: the material that the harness supplied, the files that the harness saw the engine read, and the reads that the harness cannot see. The harness must record the third item as unknown, not as empty. |
| CTX-8 | The rules and the shared skills of the organization must be in one repository, the organization repository. The file `org.yaml` gives its location. At the start of a run, the runtime must read it at a recorded commit, and the manifest must list each item that comes from it. An agent must have no write access to it during a run. A change to it is a PR that a person approves. If the organization config names no organization repository, the organization rules are empty. If it names one and the runtime cannot read it, the runtime must not start the run (M2). |

### 7.3 Context builder

The context builder selects the permitted material that is relevant to a task and that fits in the input budget. It is a library in the runtime. It uses no model call, no vector database, and no second agent. It is optional and read-only: it cannot approve an action, change the policy, change the approved plan, or decide the result of the verification. These requirements apply from M6, first for the own loop.

| ID | Requirement |
| --- | --- |
| ACB-1 | The runtime must support static context and selected context. The builder is off by default. With the builder off, the static context must not change. |
| ACB-2 | The inputs of the builder are the run identity, the phase, the task, the base commit, the candidate commit if there is one, the approved plan if there is one, the selection settings, and the input budget. The selection settings are in `.harness/context.yaml`. The runtime must read them at the base commit. |
| ACB-3 | Before the builder reads a source, puts it in an index, or supplies it, the builder must get a decision for `fs.read` from the policy gate. If the gate gives no decision, the builder must exclude the source. |
| ACB-4 | The builder must first reserve space for the required material: the goal, the acceptance criteria, the trusted instructions, and the approved plan. If the required material does not fit in the input budget, the runtime must stop the delivery and report a budget error. The builder must not cut a required item. |
| ACB-5 | The same inputs and the same permissions must give the same excerpts in the same order, with the same reasons and the same selection hash. The hash must not include a time or a delivery ID. |
| ACB-6 | The builder must merge excerpts that overlap, remove duplicates, and apply a limit for each source. It must count the tokens of the final text with a tokenizer that has a locked version. The count is exact for the own loop. For a vendor engine, the count is an estimate, and the manifest must say so. |
| ACB-7 | Each selected item must have the fields of CTX-2. Immediately before a delivery, the builder must check the permissions and the source hashes again. If a source changed after the selection, the builder must reject the selection and make it again. |
| ACB-8 | The runtime must keep each earlier manifest of a run. The command `harness replay` must show the manifests in their order. |
| ACB-9 | A change to the task, the plan, a source revision, the permissions, or the selection settings must make the affected selection invalid. If the list of affected modules changes, RUN-18 applies. |
| ACB-10 | For a repair, the builder can use the diff of the current candidate commit and the output that VER-10 permits. For a child run, it can use the eligible review comments (RUN-20) for the reviewed commit. |
| ACB-11 | For a vendor engine, the builder supplies only the first context. The engine can read more files itself, and CTX-7 applies. If the engine does not report its token use, the builder must apply a fixed limit to the supplied context and must record the remaining capacity as unknown. |
| ACB-12 | Each evaluation report must show the selection strategy, its version, the hash of its settings, the hashes of the manifests, and the cost of the selection in time and tokens. |
| ACB-13 | Before the builder makes an index, it must exclude credentials, secrets, records of other organizations, evaluation verifiers, reference solutions, and holdout tasks. Output for the agent must not show the paths of excluded sources. |
| ACB-14 | The first strategy must be local and must use fixed rules. The order of priority is: sources that the task names, locations of failures, related tests, direct dependencies, and matches with domain terms. If two items are equal, the path and then the line range decide the order. |
| ACB-15 | A person turns on the builder for a repository through a PR that obeys EVAL-11. The PR must compare the builder with the best fixed variant of CTX-6. If the builder shows excluded material to the agent or fails a critical task, the PR must not merge. To go back, restore the settings that were approved before. |

**Selection procedure**

1. Freeze the inputs: the base commit, the task, the policy snapshot, the phase, the approved plan, and the candidate commit. Do not use a map that was made for a different commit. If there is no map, use a permitted search.
2. Reserve the required material (ACB-4). Also keep space for the engine instructions, the tool definitions, the conversation, and the response.
3. Find the permitted candidates. Start with the paths, the symbols, and the tests that the task names. Then follow direct imports, related tests, applicable skills, and domain documents.
4. Give each candidate a rank and a reason (ACB-14).
5. Fit the excerpts. Prefer a complete function, test case, or document section. Merge overlaps. If an optional excerpt does not fit, do not include it.
6. Check the permissions and the hashes again, count the tokens, record the manifest, and deliver only the text that the manifest describes.
7. Make a new selection after the plan approval, after a change to a relevant source, after a failed verification, and at the start of a child run.

This table shows a possible selection for the invoice task of section 6. The paths are examples.

| Source | Decision | Reason |
| --- | --- | --- |
| `tests/invoice-total.spec.ts` | Include the relevant test case | An acceptance criterion names it |
| `src/billing/invoice-total.ts` | Include the calculation | The test calls it |
| `src/customer/tax-profile.ts` | Include the rate lookup | It gives the tax rate of the customer |
| `docs/billing/rounding.md` | Include the applicable rule | It has an effect on the expected total |
| `src/ui/invoice-view.tsx` | Include the value binding | It is necessary for the second criterion |
| Other billing exports | Do not include | No relation to the two criteria |
| Evaluation verifier | Exclude (ACB-13) | Restricted material |

```yaml
# Example of a manifest for a repair delivery (one optional item shown)
schema_version: 1
phase: repairing
base_sha: "<base-sha>"
candidate_sha: "<candidate-sha>"
previous_manifest_hash: "sha256:<previous>"
strategy:
  id: deterministic-local
  version: "1"
  settings_hash: "sha256:<settings>"
tokenizer: "<tokenizer-and-version>"
token_count: exact          # "estimate" for a vendor engine
optional_budget_tokens: 14000
items:
  - source: src/ui/invoice-view.tsx
    revision: "<candidate-sha>"
    lines: [42, 68]
    source_hash: "sha256:<source>"
    content_hash: "sha256:<delivered-excerpt>"
    reason: failed-view-criterion
    tokens: 318
```

## 8. Runtime services

Each service is a port with a contract test suite. The local profile and the company profile must be satisfactory in the same suite.

### 8.1 Model gateway

| ID | Requirement |
| --- | --- |
| GW-1 | All model calls of the own loop must go through the gateway. All model calls of an engine must go through the gateway if the engine has an endpoint setting. |
| GW-2 | Each run must get its own gateway key. Provider keys must be only in the gateway. |
| GW-3 | Before the gateway sends a call, it must reserve the maximum cost of the call from the budget of the run and from the daily budget of the person. The maximum cost uses the size of the input, the maximum number of output tokens, and the highest price that can apply to each. If the size of the input is an estimate, it must be an upper limit. A reservation must never be lower than the maximum cost (DAT-7). The reservation must be atomic: parallel calls together must not go above a limit. The gateway must refuse a call that would go above a limit. The day is the UTC day of the reservation, and the gateway sets it. The answer to a refused call has the status 429 and a header that says that the engine must not send the call again. |
| GW-4 | The own loop must have two provider adapters: the Anthropic Messages format and the OpenAI Responses format. Other providers that use one of these formats are not scheduled. |
| GW-5 | Tools on the server side of a provider must be off by default. The policy must permit each such tool by name. |
| GW-6 | Each model alias must have a data label. The policy must be able to block an alias for a repository. |
| GW-7 | The gateway port must have a redaction hook that can change a request before the request goes to a provider. The local profile has an empty hook (M0). The company profile must have an implementation (M5). |
| GW-8 | The gateway config must map each model alias to one exact model snapshot. The gateway must not use a different model for a run. A change of this map is a change of a model snapshot for EVAL-2. If an engine cannot report the exact snapshot, its adapter must state this (ENG-2), and the run cannot have level A3. |
| GW-9 | After a call, the gateway must settle the reservation with the actual cost and must release the remainder. If the provider did no work, the gateway must release the full reservation. If the cost is not certain, for example after an interrupted stream, the gateway must settle the full reservation. If a later reconciliation gives the actual cost, the gateway must write a `budget.reconciled` event with the ID of the `budget.settled` event and the difference. It must not change the earlier event. A reconciliation must name a settlement of the same run that was not certain and that has no reconciliation yet. The settled amount plus the difference is the actual cost and must not be below zero. A difference of zero is permitted: it confirms the cost. An actual cost above the reservation shows that the reservation was not correct, and the log must show it. |
| GW-10 | After a crash, the gateway must find each open reservation. It must settle or release each one by the rules of GW-9 before it accepts a new call for that run. |
| GW-11 | Each call must set a maximum number of output tokens. The price list of the gateway must have a version, and each `budget.settled` and `budget.reconciled` event must record this version. If a request has no maximum, the gateway must add the maximum of the model alias before the reservation. |

### 8.2 Sandbox

| ID | Requirement |
| --- | --- |
| SBX-1 | Each run must have its own containers. At one time, a run has a maximum of one implementation container. The verification containers of VER-1 are separate. The runtime must remove all of them when the run stops. |
| SBX-2 | The container must mount only the worktree, or a volume that contains only a copy of its files and the empty places of the harness. An empty place is an empty file or folder that the harness puts at a protected path that does not exist, or at a path that POL-22 excludes. The paths that POL-5 protects must be read-only in the container. The container must not contain credentials, provider keys, or the home directory of the developer. The diff guard (RUN-8) must find each change that the sandbox did not prevent. |
| SBX-3 | All network traffic from the container must go through a proxy with an allowlist. The default is no network access. The proxy must apply a DNS filter and must block the metadata addresses of cloud providers. The proxy must refuse the hosts of Git services for each container of a run, also if the policy names them. A permitted host can receive data from the container. The approver must see the list of permitted hosts. |
| SBX-4 | The container must have limits for CPU, memory, time, disk space, and the number of processes. If the container runtime has no limit for disk space, the runtime must measure the size and stop the container. |
| SBX-5 | The orchestrator must keep the git token. The container must not be able to push. |
| SBX-6 | The sandbox must apply the limits for files, network, and processes itself. The limits must not depend on the adapter or on the engine. |
| SBX-7 | The container image must have a locked digest. Each run must record the digest. |
| SBX-8 | The sandbox must give the command `harness ask` a channel to the runtime. The channel must carry only questions and answers (RUN-23). |
| SBX-9 | The git data of a run (objects, references, index, and configuration) must be in a private folder of the harness. This folder must not be in the worktree, and the container must not mount it. The harness must write its configuration itself and must not copy the configuration of a different repository. A worktree that the harness makes must contain no git data (M2). |
| SBX-10 | Git on the host must never search or read a worktree of a run, because a nested repository can make git execute a command. To make a commit, the harness must list the files itself, with no process of the container that can write to them. It must give only the contents and the list to git, with no filter, and git must operate in a different folder. The harness must read the `.gitignore` files of the worktree as data and must leave out the files that they name. A file that exists and is in the target commit or in the start commit stays in the list. An empty place (SBX-2) is not a change: the harness must leave out an empty place at a path that did not exist, and where an empty place hides a path, it must keep the entry of the newest candidate commit of the run, or of the start commit if there is no candidate commit yet. Thus a path that the agent made or changed before the harness hid it stays in its last version, and a path that the agent removed before stays removed. A `.gitignore` that is a link is not followed. The report of the run must name each `.gitignore` file that is different from the target commit. A link is stored as a link and is not followed. All comparisons must be between commits. No hook, file monitor, filter, or external program of git can operate, from any configuration. If the harness finds, in a path that is not left out, a name that a file system or git can use as `.git`, for example `.GIT`, it must not put it in the commit, and it must fail the run with the path as the reason. This refusal is an additional control. The protection must not depend on it. The harness must also fail the run, with the path as the reason, for an entry that is not a file, a folder, or a link, for a name that is not valid UTF-8 or that contains `\`, and for a file above 100 MB. A submodule entry of the start commit stays as it is (M2). |

### 8.3 Event log

| ID | Requirement |
| --- | --- |
| EVT-1 | The event log must be append-only. It is the source of truth for the state of a run. |
| EVT-2 | Each event must have a common envelope and a payload for its type. The envelope contains the ID, the schema version, the time, the type, `org_id`, and the scope. An event with team scope also contains `team_id`. An event of a run also contains `team_id`, `actor_id`, `run_id`, and a sequence number. The event `config.recorded` and each later event of the run also contain the hash of the configuration identity. An event before `config.recorded` must not contain this hash. Where they apply, the envelope also contains `agent_id`, the ID of the event that caused it, and an idempotency key. A field that does not apply must be absent. |
| EVT-3 | The command `harness replay <run>` must show the full sequence of a run from the log. |
| EVT-4 | The log must hide secrets before it stores an event. The runtime must hide secrets before it calculates a hash of the data. The storage must refuse an event in which it finds a known secret. |
| EVT-5 | The storage port must have a SQLite implementation and a Postgres implementation. SQLite comes in M2, and Postgres comes in M5. |
| EVT-6 | The company profile must export events to an OpenTelemetry endpoint (M5). |
| EVT-7 | The event types are `run.state`, `policy.recorded`, `secret.scan`, `config.recorded`, `plan.proposed`, `plan.revision_requested`, `plan.approved`, `plan.refused`, `plan.invalidated`, `context.delivered`, `engine.session`, `action.requested`, `action.decision`, `action.completed`, `action.failed`, `decision.requested`, `decision.resolved`, `model.call`, `budget.reserved`, `budget.settled`, `budget.released`, `budget.reconciled`, `candidate.created`, `check.result`, `evidence.added`, `publication.completed`, `review.comment`, `revocation.added`, `outcome`, and `run.finalized`. Each type has its own payload schema. A new type is a change of the contract. |
| EVT-8 | The sequence number of a run must start at 1 and must increase by 1 for each event of the run. The storage must refuse an event with a sequence number that the run already has. The sequence number, not the time, gives the order of the events. |
| EVT-9 | The runtime must be able to build the state of a run again from its events only. A contract test must do this for each state of the run. |
| EVT-10 | When a run goes to an end state, the runtime must write `run.finalized` with a digest of all earlier events of the run. These events are the execution record of the run. Before `run.finalized`, each open reservation of the run must be settled or released (GW-9). After `run.finalized`, the log accepts only `outcome` and `budget.reconciled` events for the run. These later events continue the sequence, but they are not part of the digest and do not change the state of the run. |
| EVT-11 | At the end of the `preparing` state, the runtime must write one `config.recorded` event with the configuration identity (EVAL-9). The runtime must make the first context manifest before this event. A run that stops before this event has no configuration identity, and a report must not compare it with other runs. The events `config.recorded`, `context.delivered` for the first manifest, and the change to `planning` must be in one append. The first manifest shows what the runtime will deliver. |
| EVT-12 | The replay (EVT-9) must refuse a history that is not possible for the run, also if each transition is in the table of RUN-22. It must refuse an event that has no earlier event that it needs, for example an approval with no plan, a reconciliation with no settlement, or a publication with no satisfactory check. It must also refuse an event ID or a reservation ID that has a second use in the run. The replay sees only the events of one run. It does not show that an event agrees with the world outside the log: this is a function of the runtime (M2). |

```json
{
  "envelope": {
    "id": "evt_01J...",
    "schema_version": 1,
    "seq": 17,
    "ts": "2026-12-26T18:04:11Z",
    "type": "action.decision",
    "org_id": "my-co", "scope": "run", "team_id": "core",
    "actor_id": "me", "agent_id": "agent-own-loop",
    "run_id": "0042",
    "caused_by": "evt_01H...",
    "config_hash": "sha256:..."
  },
  "payload": {
    "action": { "kind": "git.push", "class": "write", "target": "main", "digest": "sha256:..." },
    "decision": "deny",
    "rule_id": "repo.git.push.deny.main",
    "policy_hash": "sha256:..."
  }
}
```

The configuration identity that `config_hash` names is a separate record (EVAL-9). It contains the engine version, the model snapshot, the prompt hash, and the other versions.

### 8.4 Git host

The Git host port is the only connection to the Git host. The interface and a fake are part of M0. The first implementation is part of M2.

| ID | Requirement |
| --- | --- |
| GIT-1 | The port must have these operations: read a remote branch, push a branch, open a PR, read the state of a PR, read the review comments of a PR, and read the protection settings of a branch. The state of a PR contains open, merged, or closed, the head commit, and the person who merged or closed it. |
| GIT-2 | Each write operation must have an idempotency key and must obey RUN-12. The port must have no operation that merges a PR (RUN-11). |
| GIT-3 | The runtime must read the state and the comments of the PR of each run in `pr_open` at a regular interval while it operates, and when a person uses `harness status` or `harness inbox`. It must record a change as an event. This reading must not start a run. An edited comment is a change. |
| GIT-4 | For each comment and each change of state, the port must state if the author is a person or an agent identity of the harness (RUN-27). If the agent and the person use the same account, an object that the harness made has the kind `agent`. The harness must keep the IDs of these objects. Each other object has the kind of the account. For each comment, it must also give the account ID of the author, which does not change with the account name, and the time of the last change. If the Git host gives the reviewed commit and the last editor, the port must give them too. |

### 8.5 Identity

The identity port hides the difference between the local token issuer and the external OIDC provider. The interface and a fake are part of M0.

| ID | Requirement |
| --- | --- |
| IDN-1 | The port must have two operations: validate a token and give its claims, and make a token for an agent identity for one run. |
| IDN-2 | The claims are the subject, the kind (person or agent), `org_id`, the team IDs, the roles, the scope, and the expiry time. The claims of an agent also contain `run_id` and the person who started the run. An agent must not have the approver role. |
| IDN-3 | The port must refuse a token that is expired, that has an incorrect signature, or that has a missing claim. |

### 8.6 Data formats

| ID | Requirement |
| --- | --- |
| DAT-1 | The hash of structured data must be SHA-256 of its canonical form by RFC 8785 (JSON Canonicalization Scheme). The written form is `sha256:` and 64 lowercase hexadecimal digits. Data that RFC 8785 cannot represent, for example a number that is not finite or a string that is not valid Unicode, must be refused. A whole number outside the range from -9,007,199,254,740,991 to 9,007,199,254,740,991 must be refused as a JSON number, because it can lose digits. Such a value must be a decimal string. The hash of a file uses its bytes with no change. |
| DAT-2 | Each stored record and each configuration file must contain `schema_version`, a positive integer. A change to the fields or to their meaning needs a new version. |
| DAT-3 | A writer must write only the newest schema version and must refuse a field that the schema does not contain. |
| DAT-4 | A reader must select the schema of an event by its `schema_version` and must be able to read each earlier version. A schema version that was released must not change. A reader must not change a stored event, and the digest of EVT-10 uses the events as they were stored. |
| DAT-5 | If the `schema_version` of an event is missing, is not valid, or is newer than the reader knows, the reader must refuse the full run with an error that names the version. It must not ignore the event, and it must not write to that run. A configuration file with a version that is not supported must be refused in the same way. |
| DAT-6 | Money must be stored as a whole number of micro-dollars (1 USD is 1,000,000), as a decimal string with no leading zeros, for example `"5000000"`. A string keeps each digit in the canonical form of DAT-1, also outside the safe range of a JSON number. In the code, the value is an integer with no size limit. The name of the field must end with `_microusd`. In a configuration file, a person writes USD with a maximum of six decimal places. The conversion must be exact and must refuse more decimal places. |
| DAT-7 | The price list must give each price as a whole number of micro-dollars for one million units. The cost of a call is the sum of units multiplied by price for all kinds of units, divided by one million. The calculation must use integers with no size limit, and it must round up one time, at the end. The calculation must not use floating-point numbers. |
| DAT-8 | A stored amount must be from 0 to 9,223,372,036,854,775,807 micro-dollars, the largest signed 64-bit integer. Only the difference in `budget.reconciled` can be negative, with the same limit for its size. If a result is not in this range, the operation must stop with an error, and the gateway must not send the call. An amount must not wrap or be cut to the limit. |

## 9. Repo harness and CLI

The repo harness is in each repository and goes with the code. It gives the same rules and checks to each engine.

```text
.harness/
  policy.yaml      # section 5
  checks.yaml      # commands for types, lint, and tests
  eval.yaml        # pass threshold and severity classes (M4)
  context.yaml     # selection settings of the context builder (M6)
  verify/          # scripts of the verify CLI
  skills/          # procedures for recurring tasks
  tasks/           # the open task set for evaluations; the holdout set is not here
  map/             # generated map of the repository (M4)
AGENTS.md          # short rules for agents; a module can have its own file
```

| ID | Requirement |
| --- | --- |
| REPO-1 | The command `harness repo init` must make `policy.yaml`, `checks.yaml`, `AGENTS.md`, the pointer files of REPO-11, and the folders `verify/`, `skills/`, and `tasks/`, with safe defaults. The default tier is 0. In `checks.yaml`, the command must use only a check command that it finds in the repository, for example the test script of a package manifest. If it finds none, it must write a check that always fails, and must tell the person to replace it. Each other file comes with the milestone that defines its format: `eval.yaml` and `map/` in M4, and `context.yaml` in M6. The command must not change a file that exists, and must stop with code 64, before it writes a file, if a link or a file is in the place of a folder of the harness. With `--target`, the branch must exist, and the command must write only to the configuration file of this repository. If `.git`, its common folder, or this file points to a different place, the command must stop with code 64. The command must operate without the control plane (M1). |
| REPO-2 | The file `checks.yaml` must list each check as a command with an expected exit code and a time limit. A command is a list of words. The harness must start it without a shell, in the root folder of the checkout. The file must contain one root check or more, so that a commit always has a check that applies. The file must also list the patterns of the test files (RUN-8). |
| REPO-3 | A verify script must start the application, go to the changed feature, and write evidence files. It must exit with 0 only on success. The list `verify` of `checks.yaml` must name each script with an ID, the program that starts it, its file in `.harness/verify/`, and a time limit. The harness must copy the scripts of the rules commit to a folder outside the checkout, and must add the full path of the script to the command. It must copy the full folder `verify/`, so that a script can use the other files in it. The working folder of a script is the root folder of the checkout. A script must find the packages and the files of the repository from its working folder, not from its own location. The scripts operate after the checks, in the given order. The variable `HARNESS_EVIDENCE_DIR` gives each script an empty folder for its files. A module can have its own list. |
| REPO-4 | The file `AGENTS.md` must contain only rules that a check cannot apply. |
| REPO-5 | Each task in `tasks/` must have an instruction, an environment, and a verifier that gives a result from 0 to 1. During an evaluation run, the sandbox must not mount the verifier or the reference solution of a task. |
| REPO-6 | The command `harness repo audit [<full SHA>]` must examine the files of one commit, not the working files. Without a SHA, this is the commit of `HEAD`. It must give a score for four items: documented domain rules, build and test commands that an agent can find, the same conventions in each module, and procedures for recurring tasks. Each item gets one point for each satisfied rule of REPO-13. The report must name each rule that is not satisfied and must not show a total. The scores show that the content exists. They do not show that it is good. The command must operate without the control plane and must not call a model (M1). |
| REPO-7 | A module can have its own `AGENTS.md` and its own checks. The rules of a module apply only to the files of that module. The checks of a module must be in the root `checks.yaml`, with the paths of the module, so that POL-5 protects them. The harness does the checks of a module only if the commit changes one of its paths. It always does the root checks. |
| REPO-8 | The folder `.harness/skills/` must contain one procedure for each recurring task, for example a new endpoint or a migration. A procedure is the file `<name>.md` or `<name>/SKILL.md`. A procedure can start with YAML front matter. The field `categories` lists the task categories (RUN-1) to which the procedure applies, and the field `delivery` is `required` or `recommended`. Other fields have no effect. For a task of such a category, each delivery must contain the text of each `required` procedure and the name of each `recommended` one, and the manifest must list them (CTX-1). The runtime must read the procedures from the target commit. They have the priority of repository rules (CTX-3). A procedure without these fields operates as before. `required` is about the delivery only: a rule that must have an effect needs a check (M4). |
| REPO-9 | The command `harness repo map` must write a map of the modules, the dependencies, and the domain terms to `.harness/map/` (M4). |
| REPO-10 | A team must be able to use the repo commands (init, audit, verify) alone, for example in CI, without the runtime and without the control plane (M1). |
| REPO-11 | The file `AGENTS.md` is the one canonical rules file of a repository. For each permitted engine that reads a file with a different name, the command `harness repo init` must make that file with one line that points to `AGENTS.md`. The command `harness repo audit` must report a second file that contains its own rules (M1). |
| REPO-12 | The file `checks.yaml` can list `setup` commands, for example to install the dependencies in the clean checkout. They operate in the given order before the checks. If one fails, the verification fails, and no check operates. The setup commands are code for VER-14. A command gets only the environment variables `PATH`, `HOME`, and `TMPDIR`, `HARNESS_EVIDENCE_DIR` for a verify script (REPO-3), and the variables that `env` names. `HOME` and `TMPDIR` must be new temporary folders that the harness removes after the verification. The harness must make `PATH` itself and must not inherit it: it contains the system folders, the folder of the Node program that operates the harness, and each folder of the option `--tool-path <folder>`. Each folder must be absolute and must not be in the checkout. If `env` names one of these four variables, the file is not correct. The report must list the names of the variables and the folders of `PATH`, but not the values of the other variables. These rules prevent accidents. They do not isolate the code, which can still read the files of the user (M1). |
| REPO-13 | The rules of the audit are in the table below. If a repository names no modules in `checks.yaml`, the full repository is one module (M1). |

| Item of the audit (REPO-13) | Rule 1 | Rule 2 | Rule 3 |
| --- | --- | --- | --- |
| Domain rules | The root `AGENTS.md` exists and contains more than a pointer | Its section “Domain rules” contains one rule or more | Each module has its own `AGENTS.md`, or the root file names it |
| Build and test commands | `checks.yaml` is valid and contains one check or more | `checks.yaml` contains one setup command or more | `AGENTS.md` or `README.md` contains each check command |
| Same conventions | Each folder with its own package manifest is in a module of `checks.yaml` | Each module has test files | No second file contains its own rules (REPO-11) |
| Procedures | `.harness/skills/` contains one procedure or more | Each procedure has the sections “When to use” and “Steps” | `AGENTS.md` names each procedure |

```yaml
# .harness/checks.yaml
schema_version: 2
env: [CI]                      # added to PATH, HOME, and TMPDIR (REPO-12)
test_files: ["**/*.test.ts"]
setup:
  - { id: install, run: [pnpm, install, --frozen-lockfile], seconds: 300 }
checks:                        # one or more
  - { id: types, run: [pnpm, typecheck], exit: 0, seconds: 300 }
verify:
  - { id: invoice-view, run: [node], script: invoice-view.mjs, seconds: 120 }
proofs:                        # commands for one test file (RUN-14)
  - { id: unit, run: [pnpm, vitest, run], seconds: 120, report: vitest-json }
modules:
  - name: billing
    paths: ["src/billing/**"]
    checks:
      - { id: billing-tests, run: [pnpm, test, billing], exit: 0, seconds: 120 }
```

| Command | Function |
| --- | --- |
| `harness init` | Makes the one-person company (ORG-7) |
| `harness repo init` | Makes the repo harness in the current repository. Option: `--target <branch>` (VER-20) |
| `harness repo audit` | Gives a score for the agent readiness of the repository (REPO-6) |
| `harness repo verify <commit>` | Does the checks and the verify scripts for a commit and writes the evidence (VER-8). Options: `--base` and `--target` (VER-20), `--execute-on-host` and `--basis` (VER-14), `--accept` and `--decision-ref` (VER-15), `--evidence` (VER-16), `--tool-path` (REPO-12) |
| `harness repo map` | Writes the map of the repository (REPO-9) |
| `harness run <task> --engine <id>` | Starts a run |
| `harness run --continue <run>` | Continues a run after a stop or a crash (RUN-12) |
| `harness run --parent <run>` | Starts a child run for the eligible review comments of a PR. The option `--comment <id>` selects one more comment (RUN-20) |
| `harness plan <run>` | Shows the newest plan and its ID |
| `harness approve <plan>` | Approves the plan (RUN-32) |
| `harness revise <plan> <text>` | Asks for a revision of the plan (RUN-32) |
| `harness refuse <plan>` | Refuses the plan and stops the run (RUN-32) |
| `harness decide <decision> <allow or deny> [--reason <text>]` | Answers a pending decision for a permission or for the verification (RUN-30) |
| `harness ask [--blocking] <question>` | Asks the person a question. The agent uses this command in the sandbox (RUN-23) |
| `harness answer <decision> <text> [--task <file>]` | Answers a question of the agent (RUN-30). The option gives a changed task (RUN-24) |
| `harness inbox` | Lists each plan and each pending decision that waits for a person (RUN-15) |
| `harness status [run]` | Shows the state, the assurance level, the cost, and the last events |
| `harness stop <run>` or `harness stop --all` | Stops one run or all runs (RUN-13) |
| `harness outcome <run> <revert, defect, or incident>` | Adds an outcome to a merged run (RUN-21) |
| `harness agents` | Lists the agent identities (ORG-11) |
| `harness replay <run>` | Shows the full sequence of a run |
| `harness policy test` | Runs the policy test table |
| `harness policy replay <file>` | Applies a proposed policy to recorded actions |
| `harness policy revoke <rule>` | Adds a revocation for active runs (POL-17) |
| `harness eval --suite <name>` | Runs the smoke, regression, or holdout suite and writes a report (EVAL-10) |
| `harness eval --compare` | Compares configurations on one task set (EVAL-6, CTX-6) |

### 9.1 Evaluations

An evaluation runs the task set of a repository with one configuration. These requirements apply from M4.

| ID | Requirement |
| --- | --- |
| EVAL-1 | The file `.harness/eval.yaml` must contain the pass threshold. A person must set the threshold before the first evaluation run. |
| EVAL-2 | CI must run the regression suite after each change to a prompt, a model snapshot, an engine version, a tool definition, a skill, a context strategy, a verifier, the sandbox image, or the policy. CI must fail if the result is below the threshold. |
| EVAL-3 | A part of the task set must be a holdout set. The holdout tasks, their verifiers, and their reference solutions must be outside the repository. In a holdout run, the agent gets only the instruction of its task. The sandbox must not mount the other tasks, the verifiers, or the reference solutions. A person must not use holdout tasks to adjust a prompt, a skill, or a rule. |
| EVAL-4 | Each task must have a severity class: normal or critical. One failure of a critical task must fail the evaluation. |
| EVAL-5 | An evaluation must do each task a minimum of three times. A task is solved only if all its trials are satisfactory. The success rate of an evaluation is the share of solved tasks. The report must also show the share of satisfactory trials for each task. The report must calculate the upper limit of the true error rate at 95% confidence from the number of different tasks, not from the number of trials. |
| EVAL-6 | The command `harness eval --compare` must show the success rate and the cost for each solved task, for each configuration. |
| EVAL-7 | The report must show the waste rate: the share of runs that a person cancelled or that ended in a closed PR. |
| EVAL-8 | The company profile must report the cycle time and the revert rate for each repository. The revert rate uses the outcomes of RUN-21 (M5). |
| EVAL-9 | Each run and each evaluation must record its configuration identity: the engine version, the model snapshot, the prompt hash, the hash of the first context manifest, the context strategy and its version, the skill versions, the tool versions, the policy hash, the budget settings, the digest of the sandbox image, the verifier version, and the repository commit. The configuration identity shows what was planned. The execution record (EVT-10) shows what occurred. A report must compare only results that show their configuration identities. |
| EVAL-10 | There are three suites. The smoke suite has 5 to 10 tasks and runs on each PR that changes the configuration of the harness. The regression suite runs on the triggers of EVAL-2. The holdout suite runs before a person releases a new configuration. |
| EVAL-11 | A change to a prompt, a skill, a rule, or a check of the harness must be a PR. The PR must show the evaluation results before and after the change, and the IDs of the runs that are the reason for the change. A person must approve it. The harness must not make such a change automatically. |
| EVAL-12 | Before a comparison (EVAL-6, CTX-6), a person must record the minimum useful improvement, the maximum cost increase, and the conditions to stop. The best variant is the variant with the highest success rate that is not above the cost limit. If the difference between two variants is smaller than the minimum useful improvement, the variant with the lower cost for each solved task is the best. A person must not change these values after the first run of the comparison. |

## 10. Quality and security

| ID | Requirement |
| --- | --- |
| QLT-1 | The code must use TypeScript in strict mode. The type `any` is not permitted. |
| QLT-2 | Each requirement ID must be in the name of at least one test. A file `docs/trace.md` must list each ID with its tests. CI must fail if this file does not agree with the tests, or if an ID that is implemented has no test. |
| QLT-3 | CI must run the types, the lint rules, the unit tests, and the contract tests for the two profiles. |
| QLT-4 | The harness repository must have its own repo harness. A supervised run on the harness repository is permitted. Such a run obeys POL-5 and EVAL-11, so an agent cannot change the policy, the checks, or the evaluation files of the harness without a PR that a person approves. |
| QLT-5 | Each design decision must have a short decision record in `docs/adr/`. |
| QLT-6 | The file `docs/threat-model.md` must list the assets, the trust boundaries, the threats, and the control for each threat. Each control must name its requirement ID (M0). |
| QLT-7 | Contract test suites, fakes, and fixtures must have an entry point that is different from the production entry point of their package. Production code must not import them, and a production dependency on a test tool is not permitted. CI must check this. |
| SEC-1 | The control plane API must require a token. This also applies on localhost. |
| SEC-2 | Tokens for agents must have a short life and the smallest scope that the run needs. The runtime must get a new agent token for each engine session. The scope values are part of `packages/contracts`. |
| SEC-3 | The harness must use all text from tools, files, and web pages as data. Such text must not give instructions to the harness. |
| SEC-4 | CI must do a secret scan and a dependency audit. |
| SEC-5 | The second-organization test must show that one organization cannot read the records of a different organization. |
| SEC-6 | Before a run starts, the runtime must do a secret scan of the worktree. If the scan finds a secret, the runtime must not start the run. A person can permit one finding by its fingerprint, in the protected file `.harness/secret-exceptions.yaml`. The runtime must read this file from the target commit. Before the publication, the runtime must scan the changed files of the candidate commit. A finding that is not permitted prevents the publication. |

## 11. Milestones

Each milestone ends with an acceptance test that a person can run with one command. Do not start a milestone before the acceptance test of the milestone before it is satisfactory.

| Milestone | Deliverable | Acceptance test |
| --- | --- | --- |
| M0 Contracts | The monorepo, the schemas (event, policy, task, plan, evidence, context manifest, configuration identity), the run state machine, the adapter interface, the assurance levels, the six ports, the data formats of section 8.6, the contract test runner, the architecture document, and the threat model | CI is satisfactory. The contract test runner runs the storage suite against two independent fake implementations. The state machine refuses each transition that is not in its table. |
| M1 Repo harness | The commands for repo init, repo audit, and repo verify, the check runner, the verify scripts, the diff guard, and the evidence store on the file system | In a sample repository, `harness repo verify` writes evidence for a commit with no control plane. The diff guard fails a commit that changes a protected path. Without `--execute-on-host`, the command executes no code of the commit (VER-14). A commit that changes a protected path gets code 2, and it can pass only with `--accept` (VER-15). A failed check always gives code 1 (VER-18). A repository with no earlier `checks.yaml` gets code 4 and never code 0 (VER-19). A repository with a target branch that is not `main` operates correctly, and a commit that starts from an old commit is examined with the checks of the newest commit of the target branch (VER-20). The audit command gives the four scores. |
| M2 Local runtime | The control plane, the policy gate, the sandbox, the verification environment, the SQLite event log, the Git host port with its first implementation, the gateway with budget reservation, the own loop with four tools (read, write, edit, bash), the secret scan before a run, and the CLI with the inbox, ask, stop, and agents commands | A run repairs a known bug in a sample repository with a red-green proof and opens a PR with evidence. A request for a push to `main` gets the decision deny in the event log. A worktree with a replaced `.git` folder, a nested repository, or a nested repository with the name `.GIT` starts no command on the host (SBX-10). For a candidate commit that writes its own proof and stops with code 0, the recorded exit code and hashes come from outside the container, its attempt to change a check result has no effect, and its proof has the origin `candidate` (VER-12, VER-13). A run with a failed check does one repair cycle. A run continues from the event log after its process stops. `harness policy test` is satisfactory. |
| M3 Engines | The adapters for Claude Code and Codex, the assurance level of each run, child runs for review comments, the limit for open agent PRs, and the audit of the Git host settings | The M2 task is satisfactory with each engine, in a sample repository with a minimum assurance level that the confirmed level of the engine permits. Each adapter is satisfactory in the contract suite, and a test confirms each stated capability. The runtime rejects a run below the minimum assurance level. A comment of an account that the policy does not list, and that no person selected, is not in the first manifest of a child run. |
| M4 Evaluations | The task runner, the three suites, the holdout set outside the repository, the severity classes, the configuration identity in each report, the comparison report with context variants, the repo map, and the regression gate in CI | `harness eval` runs 20 tasks three times with one configuration and reports the success rate, the error limit, and the cost. CI blocks a prompt change that fails the suite. A comparison shows the results of the three context variants of CTX-6. |
| M5 Company profile | Postgres, an external OIDC provider, the OpenTelemetry export, the role split, the redaction hook, the agent review dates, and the reports of cycle time and revert rate | The second-organization test is satisfactory through configuration only. With the waiver off, the requester cannot approve the plan. |
| M6 Context builder | The context builder for the own loop with the first strategy, the selection settings, and the comparison of the builder with the fixed variants | The same inputs give the same excerpts and the same hash. A denied file and its path do not reach the agent. With the builder off, the static context does not change. An evaluation compares the builder with the best fixed variant of M4. |

**Engine experiment between M1 and M2.** This is not a milestone. Its code is not production code, and a person can discard it. It has two parts: part A with no model call, and part B with a real model. The interfaces `EngineAdapter`, `EngineSession`, and `Delivery` are fixed for M2 after part A. Part B can change them again before M3. The experiment examines Claude Code and Codex with the same questions: which operation kinds the hook sees, what occurs when a hook fails (ASR-8), whether hooks operate with no user interface, whether a session can resume in a new container, whether all model calls go through a gateway, whether the engine reports the exact model, and whether the engine operates in a folder with no `.git` entry (SBX-9). Before it starts, a person approves the installation of the engines and sets a limit for time and cost. Keep the capability matrix, the test results, the contract tests that can be used again, and the decision records. A change to the interfaces is a change to this specification that a person approves. M2 can start after part A, because it uses only the own loop. Part B must be complete before M3 starts. The start of M2 and part B each need the approval of a person.

The repo harness (M1) is useful alone: a team can use it with an agent that it already has. The items in the list “Later, not scheduled” of section 1 have no milestone. Schedule one of them only when the evaluations of M4 show a need.

M5 and M6 are two branches after M4. They do not depend on each other, and each has a condition to start. Start M5 when a second person or a company needs the harness. Start M6 when variant C of CTX-6 is the best variant by the rules of EVAL-12. If the result is not clear, a person can approve one larger comparison. If variant C shows no useful improvement, do not start M6, and keep the best fixed variant. For one developer, M6 usually has more value than M5.

## 12. Open questions

- [x] Which product is the local gateway? A small gateway in this repository. The default budget of the examined open-source proxy is not a hard limit (ADR 0019).
- [x] How does the local token issuer keep its signing key? As an Ed25519 key in a file with the mode 0600 (section 4, ADR 0019).
- [ ] Where does the local profile keep the holdout tasks: a second private repository or a folder outside all worktrees?
- [ ] Which engines report the exact model snapshot? Level A3 needs this.
- [ ] Which container runtime do the sandbox and the verification environment use on Windows? On macOS and Linux it is Docker, behind the sandbox port (ADR 0019).
- [ ] How does the harness measure cost when an engine uses a subscription login? Do the vendor terms permit this use?
- [ ] Which interface does the task runner use for a custom agent: Harbor or an own runner?
- [ ] Which model aliases can protected repositories use under Canadian data rules?
- [ ] Which tokenizer does the context builder use for each model, and how large is the error of an estimate?
- [ ] How many tasks does the comparison of CTX-6 need? With 20 tasks, only a large difference between variants is visible.

## 13. Starting prompt

Use this prompt for the first session with a coding agent. Before the session, make an empty git repository and save this specification in it as `SPEC.md`.

```text
You will build the SWE harness that SPEC.md defines. Read SPEC.md fully before you do anything else.

Context
- This repository is new. It contains only SPEC.md.
- The harness controls coding agents for one developer and, without design changes, for a company. Section 4 of SPEC.md (the one-person company) is the basis of the design. If a shortcut would add a special case for one person, do not take it.
- Three functions are independent: the agent proposes a change, the policy permits actions, and the verification shows that the change is correct. Do not let one function do the work of a different function.
- I am the developer and the approver. I want to understand each design decision, so give me the options and the trade-offs before you select one.

Scope of this session
- Do milestone M0 only (section 11). Do not start M1.
- M0 deliverables:
  1. A pnpm monorepo in TypeScript strict mode, with lint, tests, and CI. Use the package layout of section 3. Create a package only at the milestone where it first gets code: in M0, create only `packages/contracts`.
  2. The schemas as types with validators: the event envelope and one payload for each event type (EVT-2, EVT-7), the policy (section 5), the task (RUN-1, RUN-14), the plan (RUN-31), the evidence item (VER-4), the context manifest (CTX-1, CTX-2), and the configuration identity (EVAL-9). Include the action classes (POL-13, POL-20), the rule order and the default decision (POL-19), the tier (POL-21), and the budget and limit fields (POL-7, POL-14).
  3. The run state machine as one transition table (section 6, RUN-22). It is pure code with no input or output. It includes the pending decision record (RUN-29) and the rules for a chain of runs (RUN-28, RUN-33).
  4. The EngineAdapter, EngineSession, Delivery, EngineCapabilities, and RunContext interfaces (section 7), and a function that calculates the assurance level from the capability report and the controls of the profile (ASR-5, ASR-8 to ASR-10).
  5. The six ports: storage, sandbox, gateway, evidence store, Git host (section 8.4), and identity (section 8.5). Interfaces only. The gateway port includes the reservation, the settlement, and the release of a budget (GW-3, GW-9 to GW-11) and an empty redaction hook (GW-7).
  6. Fakes for the ports: two independent in-memory fakes for storage, and one fake for each other port.
  7. A contract test runner that runs one suite against two implementations of a port. Keep the runner, the fakes, and the fixtures apart from the production exports (QLT-7).
  8. The canonical hash, the schema version rules, and the money functions of section 8.6. They are pure code.
  9. docs/architecture.md, docs/threat-model.md (QLT-6), docs/trace.md with its check in CI (QLT-2), and docs/adr/.

Rules
1. First give me a plan for M0: the package layout, the main types, the transition table, the tests, and the decisions that you need from me. Then stop and wait for my approval.
2. Write the contracts and their contract tests before any implementation.
3. Each requirement ID that you implement must be in the name of at least one test. Keep docs/trace.md up to date.
4. Do not use the type `any`. Do not add a dependency without a one-line reason in the plan.
5. Do not call a model API, do not install a coding-agent engine, and do not write an adapter in M0. Do not write the repo commands in M0. They are M1.
6. If SPEC.md is ambiguous, incomplete, or wrong, stop and ask. Do not guess. Propose the change to SPEC.md as a diff, and do not change SPEC.md without my approval.
7. Work in small commits. For each commit, state the command that you ran and its result as evidence.
8. Write one short decision record in docs/adr/ for each design decision.
9. Some requirements have a milestone in parentheses, for example (M3). Do not implement a requirement before its milestone. Put its fields in the schemas now if the schema needs them.
10. Do not add a feature from the lists "Out of scope" or "Later, not scheduled" of section 1, or from section 14.

Definition of done for M0
- `pnpm lint` and `pnpm test` are satisfactory locally and in CI.
- The contract test runner runs the storage suite against the two storage fakes, and the two results are the same.
- Each permitted transition of the state machine has a test. A test shows that the machine refuses a transition that is not in the table. A replay test builds the state of a run again from its events only (EVT-9).
- A test shows the assurance level for each combination of capabilities in section 7.1, with each value of `controlFailure` (ASR-8) and each combination of profile controls (ASR-10). A test shows for each capability that a status other than `verified` never increases the level (ASR-9).
- The canonical hash gives the expected results for the test data of RFC 8785. Tests show the limits and the rounding of money (DAT-6 to DAT-8), and that a reader accepts an earlier schema version and refuses a newer one (DAT-4, DAT-5). Tests with generated inputs examine the state machine, the replay, the canonical form, the reservations, the assurance level, and the expiry of decisions.
- docs/architecture.md gives the permitted dependency directions, and CI checks that production code does not import test code (QLT-7).
- docs/threat-model.md names a control and a requirement ID for each threat.
- docs/trace.md lists each implemented requirement ID with its tests.
- You give me a short report: what you built, what you did not build, and the open questions for M1.

Start now with the plan.
```

For each later milestone, use the same prompt and change only the scope, the deliverables, and the definition of done.

## 14. Future work

This section describes work that has no milestone. It contains no requirements and no new requirement IDs. The rules in this section are drafts. Before a person schedules an item, write its requirements with IDs and tests, give it a milestone, and move it to the scope list.

Each item keeps the three independent functions: the agent proposes, the policy permits, and the verification shows that the work is correct. No item gives an agent the permission to approve work.

### 14.1 Work with many agents

A workflow with many agents uses more than one run for one task. Possible reasons are an independent review, a comparison of solutions, or a task that is too large for one run.

**What this specification reserves now**

- Each run record has `parent_run_id` and `workflow` (RUN-20). The value of `workflow` is `single` now.
- Each agent has its own identity, and its permissions are not more than the permissions of the person (ORG-4).
- Each agent branch has one active run, and a chain of runs has a depth limit (RUN-25, RUN-26).
- An event of an agent cannot start a run (RUN-27).
- The gateway reserves the budget before each call (GW-3).
- The envelope of each event contains `agent_id` and `run_id` (EVT-2).

The fields `parent_run_id` and `workflow` give a tree of runs. A workflow can need a graph: for example, an integration run uses the outputs of three runs. The draft record below shows such a relation. It is not a contract now.

```ts
// Draft only
interface RunDependency {
  workflowId: string;
  upstreamRunId: string;
  downstreamRunId: string;
  artifactRefs: string[];   // plan, candidate commit, evidence, or review comments
}
```

**Design principles**

1. A workflow is a graph of normal runs. Each run has its own identity, sandbox, budget, policy snapshot, and verification. A workflow adds no path around the policy gate.
2. The orchestrator is harness code with fixed rules. It is not an agent, and it makes no model call.
3. Agents do not send free text to each other. A run gets only recorded outputs of other runs: a plan, a candidate commit, evidence, or review comments. These outputs are data (SEC-3).
4. An agent cannot approve the work of a different agent. A review by an agent is evidence for the person. It is not an approval (ORG-10).
5. A workflow has one budget for all its runs. The sum of the run budgets cannot be more than the workflow budget.
6. Only one run writes to a branch. Two runs that write at the same time use different branches and different worktrees.

**Patterns, in the recommended order**

| Pattern | How it operates | Value of `workflow` | Main risk |
| --- | --- | --- | --- |
| Reviewer | A second agent reads the candidate commit and the evidence with read-only permissions, and writes review comments. A different model than the model of the first agent makes the review more independent. | `review` | The two models make the same error |
| Test writer and implementer | One agent writes the failing test. A second agent makes the change and cannot write to the test files. This makes the red-green proof of RUN-14 stronger. | `test-pair` | The test does not agree with the acceptance criteria |
| Parallel candidates | The same task runs with two or more configurations. The verification removes the candidates that fail. The person selects one PR, and the harness closes the others. | `candidates` | The cost increases with each candidate |
| Split and integrate | The approved plan divides the task into parts with different module lists. Each part is a run on its own branch. An integration run merges the branches and does the full verification. | `split` | Merge conflicts, and parts that do not fit together |

```yaml
# Draft of a workflow definition. This is not a contract.
# .harness/workflows/review.yaml
workflow: review
steps:
  - id: build
    engine: claude-code
  - id: review
    engine: codex            # a different model than the build step
    mode: read-only
    inputs: [build.candidate_commit, build.evidence]
    outputs: [review-comments]
limits: { usd: 8, parallel: 2, depth: 2 }
```

**New parts that this work needs**

- A schema for workflow definitions in `.harness/workflows/`
- A state machine for the workflow, above the state machine of the run
- A scheduler with a limit for parallel runs
- An integration run for the split pattern
- A group view in the inbox and a cost total for each workflow
- The workflow definition as a part of the configuration identity (EVAL-9)

**Conditions to start**

- The evaluations of M4 give a baseline for one agent.
- A class of tasks exists where one agent fails, or where the same review comments occur frequently (RUN-16).
- The first version of a workflow is an experiment. It is off by default, it has a budget limit, and it operates only on the open task set and on repositories that a person names.
- Before a person turns on a workflow for a repository, the command `harness eval --compare` shows that the workflow is better than one agent on the same tasks, by the rules of EVAL-12. The change obeys EVAL-11.
- The reviewer pattern is first, because the second agent does not write.

### 14.2 Other future work

| Item | Description and draft rules | Reserved now | Condition to start |
| --- | --- | --- | --- |
| More engine adapters (OpenCode, Devin CLI, Cursor) | Each adapter obeys the contract of section 7 and gets its assurance level from a test. | The adapter contract and the capabilities (ENG-1, ENG-8), the levels of section 7.1 | A need for the engine. The adapter is satisfactory in the contract suite. |
| Cloud agents of a vendor | The harness cannot control the sandbox or the model calls. It controls only the verification of the candidate commit and the PR checks, so the level is A0. | Level A0, the verification of section 6.1 | A repository with the minimum level A0 and no protected data |
| Triggers and intake | A webhook of the Git host starts a child run for a review comment of a person. A ticket status starts a run. An intake step changes feedback into a draft task, and a person completes the acceptance criteria and the proofs. Triggers use events, not polling. Each trigger has one owner and can have quiet hours. An outer loop can later observe CI, review feedback, maintenance needs, and frequent failures. At the start, it makes only draft tasks, findings, and notifications, and starts no run. It uses the existing identities, policy, budgets, and runtime. | RUN-1 rejects a task with no proof. One run for each branch, the depth limit, and the filter for agent events (RUN-25 to RUN-27). The inbox | M3 is complete. An endpoint that the Git host can reach |
| Automatic merge for low-risk changes (tier 2) | RUN-11 does not permit this now. A possible rule permits it only for named classes of changes, for example documentation. It does not permit it for money, secrets, infrastructure, migrations, or harness files. | The tiers in the policy, the assurance levels, the outcome events (RUN-21), the revert rate (EVAL-8) | Level A3. No waiver of ORG-5. The revert rate of agent PRs is below a limit that a person set. A person approves the change to this specification. |
| Context selection with embeddings or a model call | A second strategy for the context builder. The index contains only permitted sources (ACB-3, ACB-13) and belongs to one commit. A model call goes through the gateway and uses the budget of the run. The manifest keeps the full selection for replay, because the result can change between runs. | The strategy ID and version in the manifest (ACB-12), the rule to turn on a strategy (ACB-15) | M6 is complete. A class of tasks exists where the first strategy fails. |
| Proposals for harness improvements | A job reads the event log and writes a proposal for a change to a skill, a rule, or a check, with the run IDs and the evaluation results. A person makes the PR (POL-18). It does not merge, and it does not change the policy. | The list of frequent comments and denials (RUN-16), the change rule (EVAL-11) | M4 is complete. The log has sufficient runs to show frequent problems. |
| Deployment and incident systems | Read-only connections first: import deployments, reverts, and incidents, and link them to runs. The harness does not deploy. | The `outcome` event (RUN-21), the reports of EVAL-8 | M5 is complete |
| Web interface | A view of the inbox, the runs, and the replay. It uses only the API of the control plane. | ORG-8, SEC-1 | The CLI inbox is not sufficient for the number of runs |
| More than 10 parallel runs | A queue and a scheduler with limits for each team | The budgets for each person, the limit for open agent PRs (POL-14) | M5 is complete |
| Selection of the engine by cost | The policy gives an order of engines. The harness uses the cost for each solved task from the evaluations. A run with a subscription login stays at level A1 (ASR-4). | EVAL-6, POL-8 | M4 is complete |
| More proof types | Contract, visual, performance, and migration proofs | The list of proof types in section 6 | A task that the four current types cannot prove |

A future solution for merge conflicts adds no exception. A changed candidate commit makes the earlier evidence and the PR approval invalid (VER-4, VER-9), and the verification must operate again. If the scope changes, RUN-18 applies. A child run needs its own plan and approval.
