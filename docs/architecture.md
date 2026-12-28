# Architecture: package boundaries

SPEC.md section 3 gives the planes. This file gives the packages, their responsibilities, and the permitted dependencies.
`scripts/boundaries.ts` checks these rules in CI (QLT-7). If you change the table, change the script in the same commit.

A package is created at the milestone where it first gets code. `contracts`, `verification`, `repo-harness`, and `cli` have code now. `control-plane`, `gateway`, `runtime`, and `engines/own-loop` are empty packages for the streams of M2.

| Package | Created | Responsibility | Can depend on |
| --- | --- | --- | --- |
| `contracts` | M0 | Schemas, state machine, assurance calculation, ports, data formats. Pure code: no file, network, process, or clock access | No harness package |
| `verification` | M1 | Verification environment, diff guard, evidence store | `contracts` |
| `repo-harness` | M1 | The commands repo init, audit, verify, and map. Must operate without the control plane and the runtime (REPO-10) | `contracts`, `verification` |
| `control-plane` | M2 | Identity, evaluation of the policy, organization configuration, audit API. It operates in the process of the command in M2 (ADR 0019) | `contracts` |
| `gateway` | M2 | Model gateway, price list, and budget ledger. The provider adapters are in the engines (GW-4) | `contracts` |
| `runtime` | M2 | Triggers, run execution, sandbox, event log, Git host, context manifest, secret scan, publication | `contracts`, `verification` |
| `engines/*` | M2, M3 | One adapter for each engine | `contracts` |
| `cli` | M1 | The `harness` command. The only place that connects implementations to ports | All packages |
| `evaluations` | M4 | Task runner, comparison, reports | `contracts`, `verification`, `runtime` |

## Rules

1. Dependencies point to `contracts`. `contracts` depends on nothing in this repository.
2. `runtime` does not import `control-plane`, `gateway`, or an engine. It gets ports, and it uses the control plane only through its API (ORG-8).
3. An engine adapter does not import a different adapter or the runtime.
4. The policy, the agent, and the verification stay independent: `control-plane`, `engines/*`, and `verification` do not import each other.

5. The folders of `runtime` are `log`, `worktree`, `sandbox`, `secret-scan`, `publication`, `context`, `gate`, and `control`. Each has its own entry point. Only `control` imports the others, and `gate` can import `log`.
6. Only `runtime/src/log/` and `gateway` open a database (`node:sqlite`). Only `git.ts` and `private-git.ts` in `verification` start git.

## Production code and test code

| Folder | Entry point | Contents |
| --- | --- | --- |
| `src/` | `@harness/contracts` | Production code |
| `testing/` | `@harness/contracts/testing` | Contract suites, fakes, fixtures, a scripted model provider on `127.0.0.1`, and a wrapper that stops a process at a selected call. Later packages use the suites to test their implementations |
| `test/` | None | Tests of this package |

Production code must not import `testing/` or `test/`. The contract suites are plain data and functions, so they need no test framework.
Test tools are development dependencies of the workspace.

## Production dependencies

| Package | Used by | Reason |
| --- | --- | --- |
| `zod` | `contracts` | One definition gives the type and the validator |
| `canonicalize` | `contracts` | RFC 8785 canonical JSON (ADR 0003). No dependencies of its own |
| `yaml` | `repo-harness`, `verification`, `control-plane`, `gateway` | The configuration files are YAML. No dependencies of its own |

`verification` starts `git` from the search path of the user, with a private configuration (VER-22).
