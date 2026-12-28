# 0014 What `harness repo verify` can claim before M2

**Status:** accepted before M1. **Requirements:** REPO-12, VER-14, VER-15, VER-18 to VER-23

**Decisions.**
1. The static inspection is the default. The code operates only with an explicit argument, for a trusted commit, a fixture, or an isolated CI environment.
2. A full SHA selects a commit. It is not a proof that a person gave a permission. The report says this, and it names the basis and the decision record that the caller gave.
3. In CI, the workflow of a PR never accepts a protected change. A person starts a different workflow by hand, and its result is a separate status. The check of the PR stays failed.
4. Checks that a commit defines for itself give code 4, not success.
5. The base comes from the caller, the local configuration, or the remote. The commit cannot select it, because then it could select its own checks. The checks come from the newest commit of the target branch, not from the merge base: a commit can start from an old commit with weaker checks. No branch name is fixed.
6. Each failed check blocks. The origin of the evidence informs a person. It does not weigh one result against another.
7. Commands get a temporary `HOME` and a `PATH` that the harness makes.
8. The command reads commits only through a private git folder, because an agent can change the configuration of the repository.

**Source of 5 (merge base) and 8.** The cross-model review of PRs 2 and 3 found these gaps.

**Evidence for 7.** The installation and the 483 tests of this repository passed with a temporary `HOME` and a `PATH` of the system folders and the folder of Node and pnpm. In the same environment, a command could still read `~/.ssh` of the user by its full path. Thus this is a protection from accidents, not an isolation.

**Results.**
- The package manager starts with an empty cache, so the setup is slower. A private registry that needs the credentials of the user does not operate in M1.
- The first PR that adds the repo harness never gets code 0. A person merges it.
- An accepted change to a protected path has a failed check in the PR. A person merges in spite of it.
- On GitHub, a PR can change the workflow that examines it. Until the settings of VER-9 (M3), the result in a PR is information, not a control.

**Alternative for 4.** Code 0 with a warning. CI shows only success or failure, so the warning would be lost.
