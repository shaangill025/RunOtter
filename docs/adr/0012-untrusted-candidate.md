# 0012 Data from the agent and from candidate code is not trusted on the host

**Status:** accepted before M1. **Requirements:** SBX-9, SBX-10, VER-12, VER-13, VER-14

**Evidence.** Tests in temporary repositories with git 2.56.0 and Node 26.10.0:

| Test | Result |
| --- | --- |
| `git status` in a worktree with a replaced `.git` | The command of the attacker operated |
| `git add` in the same condition, with no user configuration, no hooks, and no file monitor | The command of the attacker operated, through a filter |
| Git with an explicit private folder, and a replaced `.git` | Safe |
| Git with an explicit private folder, and a nested repository | `git status` executed the command of the attacker |
| A search for the name `.git`, and a nested repository with the name `.GIT` on macOS (found in the cross-model review) | The search found nothing. `git status` executed the command of the attacker |
| The harness lists the files and gives only the contents to git, for the same folder | Safe |
| A verify script that imports a changed file that stops with code 0 | Code 0, and a false proof file |
| `node --test` with the same file | Code 0 |
| A driver that starts the changed code as a different process | Found the incorrect result |

**Decisions.**
1. Git data stays in a private folder, and git never searches a worktree. The harness lists the files and gives only their contents to git. It also refuses names such as `.GIT`, but the protection does not depend on this list.
2. Each evidence item states who could have an effect on it. The label does not block a run: most unit tests import the changed code, so a strict rule would refuse them for small changes. A result from the host always has the origin `candidate`.
3. Before M2, the command must contain the full SHA of the commit that the host executes. This does not show that a person gave it.
4. `origin` and `environment` have no default. The version of the evidence schema stays 1, because no evidence was stored before this change.

**Result for the agent.** It cannot use `git diff` or `git log` in the sandbox. The engine experiment must show if each engine operates in a folder with no `.git`.

**Alternatives for 1.** Only safer git options, `--ignore-submodules=all`, or a search for `.git` before each use of git. The first and the third were not sufficient. The second depends on each git command that the harness uses.
