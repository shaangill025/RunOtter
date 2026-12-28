# 0012 Data from the agent and from candidate code is not trusted on the host

**Status:** accepted before M1. **Requirements:** SBX-9, SBX-10, VER-12, VER-13, VER-14

**Evidence.** Tests in temporary repositories with git 2.56.0 and Node 26.10.0:

| Test | Result |
| --- | --- |
| `git status` in a worktree with a replaced `.git` | The command of the attacker operated |
| `git add` in the same condition, with no user configuration, no hooks, and no file monitor | The command of the attacker operated, through a filter |
| Git with an explicit private folder, and a replaced `.git` | Safe |
| Git with an explicit private folder, and a nested repository | `git status` executed the command of the attacker |
| A verify script that imports a changed file that stops with code 0 | Code 0, and a false proof file |
| `node --test` with the same file | Code 0 |
| A driver that starts the changed code as a different process | Found the incorrect result |

**Decisions.**
1. Git data stays in a private folder, and the harness searches for `.git` entries before it starts git. Neither control is sufficient alone.
2. Each evidence item states who could have an effect on it. The label does not block a run: most unit tests import the changed code, so a strict rule would refuse them for small changes. A policy can be stricter.
3. Before M2, a person must give the full SHA of the commit that the host executes.
4. `origin` and `environment` have no default. The version of the evidence schema stays 1, because no evidence was stored before this change.

**Result for the agent.** It cannot use `git diff` or `git log` in the sandbox. The engine experiment must show if each engine operates in a folder with no `.git`.

**Alternative for 1.** Only safer git options, or only `--ignore-submodules=all`. The first was not sufficient. The second was safe in one test, but it depends on each git command that the harness uses.
