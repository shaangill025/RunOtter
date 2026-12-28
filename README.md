# RunOtter

A harness that controls coding agents. [SPEC.md](SPEC.md) is the authoritative specification. A copy in a different place is only a snapshot. Milestone M0 (contracts) and the commands of M1 (`harness repo init`, `verify`, and `audit`) exist.

| Document | Contents |
| --- | --- |
| [docs/architecture.md](docs/architecture.md) | Package boundaries and permitted dependencies |
| [docs/threat-model.md](docs/threat-model.md) | Assets, trust boundaries, threats, and controls |
| [docs/trace.md](docs/trace.md) | Each implemented requirement ID and its tests |
| [docs/adr/](docs/adr/) | Decision records |
| [docs/m0-report.md](docs/m0-report.md) | Acceptance report of M0 |
| [docs/m1-plan.md](docs/m1-plan.md) | Plan of M1 |
| [docs/m1-report.md](docs/m1-report.md) | Acceptance report of M1 |
| [AGENTS.md](AGENTS.md) | Rules for agents that work in this repository |

Run all checks: `pnpm install && pnpm verify`. The checks operate on macOS and Linux. **Windows is not verified.**

Show the acceptance conditions of M1 in a sample repository: `pnpm acceptance`, after `pnpm typecheck`.

Make a repo harness: `node <RunOtter>/packages/cli/dist/src/bin.js repo init --target <branch>` in your repository. `repo audit` shows what is missing in the newest commit.

Examine a commit: `pnpm typecheck`, then `node packages/cli/dist/src/bin.js repo verify <full SHA>`. Without more options, this executes no code of the commit. With `--execute-on-host`, the code gets all permissions of the user: M1 gives no isolation.

The checks use exactly the bytes of the commit. The harness does not apply `eol`, `ident`, `working-tree-encoding`, or a filter such as Git LFS from `.gitattributes`. Thus the files can be different from the files of a normal `git checkout`, and **a repository that needs such a conversion can fail its checks**.
