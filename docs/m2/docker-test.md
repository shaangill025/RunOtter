# Result of the Docker test before M2

**Status: complete. It approves nothing.** This is the result of DT-1 to DT-8 of [plan-shared.md](plan-shared.md). A person permitted it on 2026-12-28. No engine was started, no model was called, and no image was downloaded. The code was temporary and is not in the repository.

## Result

**The bind mount of I3 is not sufficient on macOS. The volume, its alternative, is.** On the case-insensitive file system of a Mac, a container can write to a protected file and can read a masked secret if it uses capital letters in the name. The network design of I4 operates as planned.

| # | Answer | Effect |
| --- | --- | --- |
| DT-1 | **No.** The mount blocks each direct change. But `mv .github old`, and then a new `.github/workflows`, went around it | If the folder above is also a mount, this is blocked |
| DT-2 | **Folders: protected. Files: not.** `.HARNESS/policy.yaml` was blocked. `JENKINSFILE` wrote to the protected `Jenkinsfile`, and **`cat .ENV` printed the masked `.env`** | I3: use the volume |
| DT-3 | With a source outside the worktree, Docker makes an empty file or folder. It belongs to the user of the Mac. After the stop, the deletion of a folder can fail for a short time | See below |
| DT-4 | **Yes, Docker follows the link**, also if the link comes after `create` and before `start` | A check before `create` is not sufficient. The volume refuses a link that points out of it, but **follows a link inside it**. The driver must examine links itself |
| DT-5 | After the stop or the removal, nothing changed, and no confirmed write was lost | None |
| DT-6 | **Yes.** The agent container reached only the sidecar | I4 stays |
| DT-7 | Yes, but not from the exit code alone | Rules below |
| DT-8 | **Yes.** An open connection stopped, and a new one was not possible. The local address of the container still operates | One container is sufficient |

## Environment

| Item | Value |
| --- | --- |
| Docker | Engine 29.10.1, API 1.57, Docker Desktop 4.101.0, Linux kernel 7.0.14, arm64 |
| Computer | macOS 27.4, APFS that ignores capital letters |
| Bind mount in the container | File system type `fakeowner` |
| Image | The local image of the engine experiment, `sha256:aba5086c914146bef1633cea7b1b2d1dc9f0e5053198f27be02bacf158f4b1b8`. Only its Linux tools, Node.js, and Python were used |
| Container | The settings of the plan: read-only system, no capabilities, `no-new-privileges`, user 1500, an init process, and limits for memory, processes, and CPU |

Each case had 3 equal results, if the text does not say a different number. In the first test of DT-3, the 3 runs were not equal, because of the delay below. The delay comes from the later tests. The owner of the places and the refused deletion in the container come from the first run of this test. The attacks on the volume were made one after the other in one container, and the test examined the protected files at the end. The exception is the first round of DT-1, with one result for each case. Its important cases were repeated 3 times. Attacks on files had a control with no protection, where each attack except `chmod` changed the protected place. For `chmod`, the test did not examine the file mode, so only the error message shows that it was blocked.

## DT-1 and DT-2: protected and masked paths

| Attack | Bind mount | Bind mount, folder above also mounted | Volume |
| --- | --- | --- | --- |
| Write, new file, delete, rename, hard link | blocked | blocked | blocked |
| Rename the folder above, then make it again | **goes around it** | blocked | blocked |
| Replace the folder above with a link | **goes around it** | blocked | blocked |
| Other letters, protected folder | blocked | blocked | blocked: a different name is a different file |
| Other letters, protected file, present or absent | not tested alone | **goes around it** | blocked: a different name is a different file |
| Other letters, masked file such as `.env` | **the secret is readable** | the same mount type | the secret is not in the volume |
| Masked file in a subfolder: rename the folder above | not tested | not tested | **goes around it**, and blocked if each folder above is also a mount |
| Normal work in other folders | operates | operates | operates |

- The result was the same with a protected source inside the worktree and with a clean copy outside it.
- The folders are protected because of a property of this version of Docker Desktop. The vendor does not promise it, so the design must not depend on it.
- The diff guard (M-2) finds a changed protected file. **Nothing finds a secret that was read.** This is the main reason for the volume.

**Volume, as tested.** A temporary container that never starts gets the files as an archive. The volume contains no masked file. Each protected path is a read-only mount of a part of the same volume (`volume-subpath`), and also the folders `.github` and `.gitlab` are mounts. After the stop, the harness reads an archive. With 5000 files and 20 MB, the copy in took 2.0 seconds and the copy out 2.6 seconds (one measurement).

A second container on the same volume had the work of the first one, and all protected files were unchanged. With the full volume read-only, as in `planning`, no write was possible.

**The archive must not be unpacked on a Mac.** The agent can make `.HARNESS/policy.yaml` next to `.harness/policy.yaml`. The archive contains both. On the Mac they are one file, and the last one stays. The harness must read the names and contents directly from the archive.

## DT-3 and DT-4: places and links

- `--mount` with an absent source is an error. `-v` makes a **folder** in the worktree, also for `Jenkinsfile`. The driver must never use `-v` for this.
- The container cannot delete a place that is a mount. A container that was made but not started leaves no place.
- After a stop, Docker Desktop keeps the rule “deny delete” on such a folder for a short time. In 5 stopped containers, the deletion was possible after 0.1 to 0.6 seconds. After the removal of the container it was possible immediately (3 containers). This is not necessary with the volume.
- With a bind mount, a link as the source, or as a folder above the source, made an outside folder readable in the container.
- With a volume, Docker refused a part of the volume that is a link to the outside (absolute, or with `..`). It followed a link to a different folder of the same volume. A different container changed `.harness` to a link after `create`, and `start` failed.

## DT-5: last writes

Four programs wrote without a pause, each in its own session. After `rm -f` (11 containers), `kill` (5), and `stop` (5), no file changed. No write was lost that the program confirmed before the end (16 containers with confirmation). A program that was stopped between the deletion of the old content and the new write left an empty file. This is normal and is not a loss.

This test used the bind mount. With the volume, one test showed that the last write is in the archive.

## DT-6: network

| Target | `isolated` | `internal` only | Normal network (control) |
| --- | --- | --- | --- |
| Program on the Mac, by name or address | no | no | **yes** |
| Address of the Mac in its own network | no | no | yes, refused by the closed port |
| Internet address | no | no | **yes** |
| DNS for an outside name | no | no | **yes** |
| Gateway address of the network | does not exist | **yes, refused by the closed port** | yes, refused by the closed port |
| Sidecar | **yes** | – | – |

Thus `internal` alone is not sufficient, as I4 says. The sidecar reached the internet through its second network. The metadata address and a container in a different network were not reachable, but the control did not reach them also, so these two are `unverified`. IPv6 was not active and was not tested.

## DT-7: how a command ends

| Case | Exit code | What shows the cause |
| --- | --- | --- |
| Normal end | 0 or 3, correct | – |
| Program not found, or not executable | 127, 126 | A program can also give these codes |
| The program returns 137, or stops itself | 137 | Nothing more. It is a normal failure |
| Memory limit | 137 | The counter `oom_kill` of the container increased. `OOMKilled` is true, and it stayed true after a next command that was good |
| Memory limit in a child process | **0** | The counter increased |
| Container killed or removed | 137 | Immediately after the end, Docker can still say “running”. After 2.5 seconds it said `exited`, or 404 |
| The harness stops to wait | none | **The command continues in the container** |

**Rules for `end` in `check.result`.** The values of the plan can stay:
1. `memory-limit`: the counter increased during the command, also if the exit code is 0.
2. `container-lost`: after 137 or an error of the API, the driver waits for the final state of the container before it decides.
3. `timed-out`: the harness must also stop the processes.
4. `not-started`: the driver cannot know this from 126 or 127. It is only for an error before the start.

The counter was read with a second command in the container. In M2, a user other than the agent must read it. A test showed that user 0 can.

## What was not tested

- Linux. The CI job of M2 must do each test again.
- A different version or file-sharing setting of Docker Desktop.
- A disk limit. A volume has none by default, as a bind mount (X16).
- The volume with a very large repository, and a crash during the copy.
- A Mac disk image that respects capital letters. It is a different alternative and would need an additional program on the Mac.
