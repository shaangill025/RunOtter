# 0013 What the replay must refuse, and what the runtime must examine

**Status:** accepted (M0, after the review). **Requirements:** EVT-9, EVT-12, GW-9, RUN-29, RUN-36

**Problem.** A history can use only permitted transitions and still be impossible. The first version accepted `pr_open` with no check and no publication, and a reconciliation of a settlement that did not exist.

**Decision.** The replay refuses each error that the events of one run can show. The runtime (M2) must examine each fact that needs the world outside the log.

| Subject | Contract replay (M0) | Runtime (M2) |
| --- | --- | --- |
| Transition | It is in the table, and its record exists | The writer uses the replay rules before it appends |
| IDs | An event ID and a reservation ID have one use in the run | IDs have one use in the organization |
| Checks | Each result is for the current candidate commit and cycle. One result for each check. One satisfactory check or more, and no failed check | **All** checks of the base commit and all proofs of the task have a result (RUN-9). The result is true |
| Denial | A denied commit is not published. The failed check names the decision | The person had the permission to deny |
| Publication | In `checking`, one time, after the checks, for the same commit | The PR exists, has this commit, and uses the branch of the run. After a crash, the runtime reads the PR first |
| Reconciliation | It names an uncertain settlement of this run, one time, and the cost is not below zero | The new cost and the price list are correct. The daily budget of the person changes too |
| Reservation | Settlement and release agree with the amount | The amount is the maximum cost, and the limits of the run and the day apply |
| Evidence | It is for this run and the current candidate commit | The file exists, and its hash agrees |
| Related runs | Not visible | The states of a chain agree (RUN-28) |

**Order of the publication.** `publication.completed` occurs in `checking`, before `pr_open`. Thus `pr_open` always has a PR.
Alternative: go to `pr_open` first and publish then. A crash between the two would leave a run in `pr_open` with no PR.

**Reconciliation.**
- Only an uncertain settlement can be corrected. A certain settlement is final.
- A second reconciliation is an error in the replay. A repeated write with the same idempotency key does not get to the log (RUN-12).
- The price list version can be different from the version of the settlement. Both are in the log.

**Storage.** The storage port does not do these examinations. It guarantees the order, the scope, and one write for each key. This keeps two storage implementations simple and equal.
