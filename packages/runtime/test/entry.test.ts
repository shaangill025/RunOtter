import { expect, it } from "vitest";

// This test makes the entry points of the package visible to the tools. A stream can replace it.
it("the entry points of the package load", async () => {
  expect(await import("@harness/runtime/log")).toBeDefined();
  expect(await import("@harness/runtime/worktree")).toBeDefined();
  expect(await import("@harness/runtime/sandbox")).toBeDefined();
  expect(await import("@harness/runtime/secret-scan")).toBeDefined();
  expect(await import("@harness/runtime/publication")).toBeDefined();
  expect(await import("@harness/runtime/context")).toBeDefined();
  expect(await import("@harness/runtime/gate")).toBeDefined();
  expect(await import("@harness/runtime/control")).toBeDefined();
});
