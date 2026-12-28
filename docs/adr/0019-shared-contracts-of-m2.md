# 0019 Decisions for the shared contracts of M2

**Status:** accepted by the person on 2026-12-28. The person approved the shared commits S1 to S4 only. The streams of M2 each wait for a further approval. **Source:** [plan-shared.md](../m2/plan-shared.md), “Decisions of the person”.

**Decisions with a real disadvantage**

| ID | Decision | Disadvantage |
| --- | --- | --- |
| I5, X3 | No container reaches a Git host, also if a policy names it | A project that installs from a Git host does not work. The list of hosts is not complete: a Git service with a different name is refused only if no policy names it |
| I16 | Provider keys and the git token are files with the mode 0600 | They are not encrypted. Each program of the same user can read them |
| F3 | The signing key is a file with the mode 0600 | The same |
| I7 | A small own gateway | More code to maintain |
| I14, X9 | A person can permit one finding of the secret scan. A second scan operates before the publication | An incorrect exception lets a real secret through |
| X10 | A criterion with the proof `human-review` stays open in the PR | The person must see it and examine it |

**Other decisions**

| ID | Decision |
| --- | --- |
| I1 | Local Docker, behind `SandboxPort` |
| F2 | The control plane API operates in the process of the command |
| F6, G12 | `harness run --continue <run>` |
| F7, G7 | The publication asks the gate for `git.push` and `pr.open` |
| X11 | A changed protected path fails the run with no repair |
| P6 | A call above the budget gets the status 429 and “do not send again”. The gateway adds a missing output limit |
| I11, X13 | The daily budget uses the UTC day of the reservation |
| F5, G6 | A role for each command (ORG-10) |
| G15 | `org.yaml` lists the repositories |
| G2 | The most strict value applies between layers |
| G4 | In a command pattern, `*` matches each character. It is not a control |
| X8, X16 | Image, limits, and disk space are in the policy. Only the organization selects the image |
| X6 | The network in a verification is open only for `setup`, and then only for `network.check_hosts` |
| X17 | Excluded files are empty in a verification |
| VER-13 | No driver container in M2 |
| G1 | The event `policy.recorded` keeps the full snapshot |
| F1 | `node:sqlite` |
| F4 | Event version 1 stays open until the last commit of M2 |
| – | The first manifest is in the same append as `config.recorded` and the change to `planning` |
| Group | The texts of G3, G5, G8 to G10, G13, G14, X1, X2, X4, X5, X7, X12, and X15 |

**Alternatives.** The two plans give them for each ID.

## Targeted review before M2

The person approved these changes on 2026-12-28, after the decisions above.

| Subject | Decision | Milestone |
| --- | --- | --- |
| Intent | A plan has assumptions and non-goals. There is no `open_questions` field: a question that blocks uses RUN-23, and a different one is an assumption | M2 |
| Explanation | `engine.session` keeps the last message of the agent, so a crash in `checking` does not lose it | M2 |
| PR | Three parts: facts of the harness, results of the verification, statements of the agent | M2 |
| Procedures | Optional categories in the front matter. No selection before the evaluations exist | M4 |
| Review comments | Only a comment of a listed account, or one that a person selected, goes to the agent. The account ID and the time of the last change are in the event from M2 | M3 |
