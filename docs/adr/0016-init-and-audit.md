# 0016 Design of init and audit

**Status:** accepted in M1. **Requirements:** REPO-1, REPO-6, REPO-11, REPO-13, VER-22

| Decision | Reason | Alternative |
| --- | --- | --- |
| The audit reads one commit, not the working files | git must not examine the working files (VER-22), and without git the harness cannot know which files are ignored, for example `node_modules` | Read the folder, with an own reader for `.gitignore` |
| init uses only the names of known scripts (`typecheck`, `lint`, `test`) and the target `test` of a Makefile | The person asked for commands that the repository contains. No text of the manifest goes into a file | A guess from the language, for example `cargo test` |
| With no check command, the check always fails | A check that always passes would look like a control | An empty list. The schema refuses it (REPO-2) |
| The policy contains only tier 0 | An action with no rule gets the decision deny (POL-19), so this is the most strict policy | Copy the example of SPEC.md, which permits actions |
| Only `CLAUDE.md` is a pointer file | Of the engines in SPEC.md, only `claude-code` reads a file with a different name | A pointer for each known tool |
| `init --target` refuses a submodule and a separate git folder | Their `.git` points to a different place, and the harness cannot show that this place belongs to the repository. `repo verify --target` operates there | An own rule for submodules |
| The scores have no effect on the exit code | They show that the content exists, not that it is good (REPO-6) | A minimum score as a check |
