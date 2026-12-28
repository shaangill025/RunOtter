# RunOtter

A harness that controls coding agents. [SPEC.md](SPEC.md) is the authoritative specification. A copy in a different place is only a snapshot. Milestone M0 (contracts) is the only part that exists.

| Document | Contents |
| --- | --- |
| [docs/architecture.md](docs/architecture.md) | Package boundaries and permitted dependencies |
| [docs/threat-model.md](docs/threat-model.md) | Assets, trust boundaries, threats, and controls |
| [docs/trace.md](docs/trace.md) | Each implemented requirement ID and its tests |
| [docs/adr/](docs/adr/) | Decision records |
| [docs/m0-report.md](docs/m0-report.md) | Acceptance report of M0 |
| [docs/m1-plan.md](docs/m1-plan.md) | Plan of M1. No code exists |

Run all checks: `pnpm install && pnpm verify`. The checks operate on macOS and Linux. **Windows is not verified.**
