# 0017 How the harness controls Claude Code and Codex

**Status:** proposed. A person decides. **Requirements:** ENG-8 to ENG-11, ASR-5, ASR-8, ASR-9, GW-11

**Source:** [part A of the engine experiment](../engine-experiment.md), for Claude Code 2.1.358 and Codex 0.180.0.

**Proposal.**
1. Claude Code uses a hook that is an HTTP address, with `onFailure: "block"`. The gate always gives an explicit decision.
2. Codex uses the approval requests of `codex app-server`. The harness turns off the tools that cause no request.
3. The harness starts each engine with its own configuration only. It never loads the configuration of the project, because that can turn off the control.
4. The harness puts each `AGENTS.md` into the delivery.
5. `stop` stops the container. The adapter makes the last event if the engine gives none.

**Reason for 2.** In each case where the hook of Codex failed, the action operated. Its approval requests blocked in each case.

**What changes in SPEC.md, if a person approves:** ASR-5 and ASR-8 must permit a request of the engine as a control, with the same failures. The names `actionHook` and `hookFailure` change with this.

**Alternatives.**
- Codex with hooks at level A1. No change of SPEC.md, but the default minimum is A2, so most repositories could not use Codex.
- A weaker ASR-8. Rejected: then a hook that crashes permits each action.
- A command hook for Claude Code with a small fixed program around it. This operates also, but it is one more program that must never fail.
