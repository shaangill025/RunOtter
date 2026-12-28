# Rules for agents

The rules in this file are only rules that a check cannot apply. The commands and the procedures are here so that an agent can find them. [SPEC.md](SPEC.md) is the authoritative specification.

## Domain rules

- If the code and SPEC.md do not agree, stop and ask. Do not change a requirement to make the code correct.
- Do only the milestone that a person approved. Do not add a function that SPEC.md gives to a later milestone.
- A statement about a control must say what it does not protect. A full SHA does not show that a person gave a permission.
- Code that reads a repository must not trust it: not its files, its configuration, its names, or its folder `.git`.
- A result that is not known is a failure, never a success.
- Do not install a coding engine and do not call a model without a separate approval.
- Write documents and messages in simplified technical English, with short sentences and one meaning for each word.

## Commands

- `pnpm install --frozen-lockfile`
- `pnpm typecheck` builds the packages. Do it first.
- `pnpm lint`
- `pnpm test`
- `pnpm check:trace`, and `pnpm trace` to write the file again
- `pnpm check:boundaries`
- `pnpm acceptance` shows the acceptance conditions of M1 in a sample repository.

## Procedures

- implement-requirement: add or change the code of a requirement ID.
