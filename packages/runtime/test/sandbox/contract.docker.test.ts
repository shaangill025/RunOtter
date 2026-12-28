import { describe, it } from "vitest";
import { sandboxSuite } from "@harness/contracts/testing";
import { forSuite, installation } from "./docker.ts";

describe("the Docker driver has the rules of the port (SBX-1 to SBX-7, POL-16)", () => {
  it.concurrent.each(sandboxSuite.cases.map((c) => [c.name, c] as const))("%s", { timeout: 180_000 }, async (_name, c) => {
    const i = await installation();
    try {
      await c.run(forSuite(i.sandbox, i.image));
    } finally {
      await i.clean();
    }
  });
});
