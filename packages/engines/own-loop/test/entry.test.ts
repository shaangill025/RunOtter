import { expect, it } from "vitest";

it("the entry points of the package load", async () => {
  const entry = await import("@harness/engine-own-loop");
  expect(Object.keys(entry).sort()).toEqual(["OwnLoop", "PROMPT_HASH", "TOOL_VERSIONS"]);
});
