# 0008 State machine and replay

**Status:** accepted (M0). **Requirements:** RUN-22, RUN-28, RUN-29, EVT-9, EVT-10, POL-21

**Decisions.**
1. One table contains all transitions. A state and a cause (and the tier, for an approved plan) give one next state.
2. The replay examines the history, it does not only follow it. ADR 0013 gives the full list. A `run.state` event without its record, for example an approval without `plan.approved`, is an error. A runtime with a defect cannot write a history that later looks correct.
3. The replay accepts the events up to each point, because a process can stop between two events.
4. No function reads a clock. The time is an input, so the tests of expiry and time limits are exact.
5. An answer changes the scope only if it contains a task. The text of an answer has no effect on the state.
6. A permission is valid only before the expiry time of its record. RUN-6 gives the decision an expiry time, and this is the strict meaning.

**Alternative for 2.** Trust the events and take the last state. It is shorter, but a missing event stays hidden until a person examines the log.
