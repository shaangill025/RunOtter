# 0015 Design of the first part of M1

**Status:** accepted in M1. **Requirements:** VER-7, VER-17, VER-18, VER-20, VER-22, REPO-12

| Decision | Reason | Alternative |
| --- | --- | --- |
| The harness reads the references and the location of the repository with file operations. git operates only in the private folder | A git process in the repository reads its configuration, which an agent can change | git with many safe options. Each new option of git is a new risk |
| The reader copies each necessary object through `index-pack` | git does not compare an object with its name, and it trusts the commit graph. The cross-model review used both to hide changes, and also a folder with the same name two times | Only switch off the commit graph. A changed object stays hidden |
| One function calculates the result, and the report schema calls it too | A report cannot state a success that its own commands do not show | The caller sets the result |
| Folders are compared by device and file number | A link, or capital letters in a name, do not hide that a folder is in a known folder of the repository | Comparison of names |
| The path comparison for protected files joins more names than a file system does | A decision that was not necessary costs less than a protected file that was not found | An exact comparison |
| The evidence store gives a file its name only when the file is complete | A stop at any time leaves no incomplete item | A database, which M2 brings |
| An unexpected error gives code 1 | A verification with no result is not a success (VER-18) | A different code |

**Evidence.** A test first shows that normal git executes a program from a harmful configuration in the same repository. The reader then does all its work there, and the program does not operate.
Six faults were put in the code on purpose, one at a time. The tests found each one.
