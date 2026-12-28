# 0017 How the harness controls Claude Code and Codex

**Status:** item 5, and in item 2 only the use of approval requests (P1), are accepted with [0018](0018-decisions-before-m2.md). The settings of item 2 are proposed. Items 1 and 3 are proposed, because P3 and P8 are open. Item 4 is ENG-9. **Requirements:** ENG-3, ENG-4, ENG-8, ENG-9, ASR-5, ASR-8, ASR-9, GW-8, GW-11

**Source:** [part A of the engine experiment](../engine-experiment.md), for Claude Code 2.1.358 and Codex 0.180.0.

**Proposal.**
1. Claude Code uses a hook that is an HTTP address, with `onFailure: "block"`. An answer with no decision permits the action, so the gate must never send one.
2. Codex uses the approval requests of `codex app-server`. The harness turns off `view_image`, the goals, and the input to a shell. The agent tools and the tools for MCP resources stay, and they cause no request. So no MCP server with resources is permitted until there is a control.
3. The harness starts each engine with its own configuration only. It hides `.codex` of the project in the container, and the agent cannot change the configuration of its engine. `codex app-server` trusts the project without a question, and then the project can remove the control.
4. Each engine gets the root `AGENTS.md` as ENG-9 says: Codex reads it, and Claude Code gets a pointer.
5. `stop` stops the container. The adapter makes the last event if the engine gives none.

**Reason for 2.** In each tested failure of a Codex hook, the action operated. In each tested failure of an approval request, the action did not operate.

**What this does not show.** No level above A1. Protection of the configuration files from the agent was not tested. P1 and P2 are accepted and are in SPEC.md. P3 is open, because it makes ASR-8 a little weaker.

**Alternatives.**
- Codex with hooks at level A1. No change of SPEC.md, but the default minimum is A2, so most repositories could not use Codex.
- Permit an action when a hook fails. Rejected: then a hook that crashes permits each action.
- A command hook for Claude Code with a small fixed program around it. This operates also, but text that is not JSON permits the action, so it has one more case that depends on our program.
