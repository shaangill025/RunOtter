# Implement a requirement

## When to use

You add or change code for a requirement ID of SPEC.md, for example VER-15.

## Steps

1. Read the requirement and each requirement that it names. Make sure that its milestone is approved.
2. Write a test with the ID at the start of its title. Make sure that it fails for the correct reason.
3. Write the code. Put the ID in the line `// @req` of the file.
4. If the design has an alternative that a person could select, add a decision record in `docs/adr/`.
5. If the change adds or removes a control, correct `docs/threat-model.md`.
6. Start `pnpm trace`, and then `pnpm verify`.
7. Make a PR. State what is not verified.
