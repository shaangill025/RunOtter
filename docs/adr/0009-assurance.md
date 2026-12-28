# 0009 Assurance is a calculation from verified facts

**Status:** accepted (M0). [0018](0018-decisions-before-m2.md) extends “hook” to “action control”: a hook, or a request of the engine. The code follows in M2. **Requirements:** ASR-2, ASR-5, ASR-8, ASR-9, ASR-10, ENG-2

**Decisions.**
1. Availability and mediation are two facts. An operation that a test showed as unavailable needs no hook. An enabled operation needs the hook.
2. A2 and A3 always need an action hook that operates and that blocks on each failure, also if all operations are unavailable.
3. Verification is a status (`verified`, `failed`, `unverified`), not a level. An engine with no results is `unconfirmed`, not A0.
4. A result is valid only for the tested versions of the adapter, the engine, and the sandbox image.
5. A capability that is not verified gets the most dangerous value: an operation becomes enabled with no mediation.
6. A0 needs the verification environment, the PR checks, and `candidate`: a test that the harness gets the changes of the engine as a candidate commit. Without it, the harness cannot verify the work.

The rules are the same for each engine. The code contains no engine name.

**Alternative.** A table of levels by engine. It is easy to read, but it repeats the statements of the vendors and stays the same when a version changes.
