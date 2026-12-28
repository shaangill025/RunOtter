import { expect, it } from "vitest";
import { guardNetwork } from "./tools/guard.ts";

guardNetwork();

// This test makes the entry points of the package visible to the tools. A stream can replace it.
it("the entry points of the package load", async () => {
  expect(await import("@harness/gateway")).toBeDefined();
});
