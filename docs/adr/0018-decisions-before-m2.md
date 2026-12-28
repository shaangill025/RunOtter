# 0018 Decisions before M2

**Status:** accepted by the person on 2026-12-28. This does not approve the start of M2. **Requirements:** RUN-2, RUN-13, ENG-4, ASR-2, ASR-3, ASR-5, ASR-6, ASR-8, ASR-9, SBX-2, SBX-10

**Sources:** [part A of the engine experiment](../engine-experiment.md) and the [Docker test](../m2/docker-test.md).

| Decision | Reason | Disadvantage |
| --- | --- | --- |
| I3: the agent works on a copy of the files in a Docker volume | With a bind mount on macOS, `cat .ENV` printed the masked `.env`, and `JENKINSFILE` changed a protected file | The harness must read an archive to make the commit. Linux was not tested |
| P1: an action control is a hook, or a request that the engine sends before a tool operates | When a hook of Codex fails, the action operates. Its requests block in each tested failure | A tool that sends no request must be off or have a different control. For Codex, the tools for MCP resources have none yet, so its operation kind `mcp` has no mediation |
| P2: the names `actionControl` and `controlFailure`, and the value `request` for `mediation` | The old names speak only of hooks | The code changes later (below) |
| P7: after `stop`, the runtime stops the full container, and the adapter makes the last event if the engine gives none | A child process continued after its engine got `SIGKILL` | None |
| M2 does not wait for part B of the experiment. Part B comes before M3 | M2 uses only the own loop | Part B can change the interfaces again |
| The assurance level starts in M3. M2 records `not-calculated` | SPEC.md disagreed with itself, and no run of M2 was possible | **In M2, the minimum level of a repository has no effect.** The runtime says this at each start of a run. A repository that needs a minimum level must not use M2 |

**The code is not changed yet.** `packages/contracts` has the old names, and its calculation accepts only a hook. This is more strict than SPEC.md. Its type for the level of a run also has no value for “not calculated”. The shared commits S3 and S4 of M2 change it, after the approval of M2.

**Still open:** P3 (an answer with no decision), P4 (the model snapshot from the gateway), P6 (the refusal when the budget is used), and P8 (hide `.codex`). SPEC.md does not decide them.

**Alternatives.** See the two reports. For the assurance level: calculate it in M2. This puts work of M3 before the acceptance test of M2.
