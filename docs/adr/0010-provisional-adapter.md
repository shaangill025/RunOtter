# 0010 The engine adapter interface is provisional

**Status:** provisional. Part A of the engine experiment is complete: the methods stay, and [0018](0018-decisions-before-m2.md) fixes the interfaces for M2. Part B can change them again before M3. **Requirements:** ENG-10, ENG-11, CTX-1

**Decision.** An adapter prepares, starts, and resumes sessions. A delivery contains the phase, the plan, the feedback, and the context. The runtime never needs the session state of an engine: it can always start again from the event log.

**The experiment must answer:** which operations the hooks see, what a failed hook does, hooks with no user interface, resume in a new container, all model calls through the gateway, and the exact model.

**What can change:** the methods and types in `src/engine/adapter.ts`. The assurance calculation does not depend on them.
