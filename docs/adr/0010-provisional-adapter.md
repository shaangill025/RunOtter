# 0010 The engine adapter interface is provisional

**Status:** provisional. Part A of the engine experiment is complete: the methods can stay, and [0017](0017-engine-control.md) proposes changes that a person must approve. **Requirements:** ENG-10, ENG-11, CTX-1

**Decision.** An adapter prepares, starts, and resumes sessions. A delivery contains the phase, the plan, the feedback, and the context. The runtime never needs the session state of an engine: it can always start again from the event log.

**The experiment must answer:** which operations the hooks see, what a failed hook does, hooks with no user interface, resume in a new container, all model calls through the gateway, and the exact model.

**What can change:** the methods and types in `src/engine/adapter.ts`. The assurance calculation does not depend on them.
