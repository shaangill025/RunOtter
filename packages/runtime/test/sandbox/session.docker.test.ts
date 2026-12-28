import { describe, it } from "vitest";
import { sessionSuite } from "@harness/contracts/testing";
import type { SessionEnvironment } from "@harness/contracts";
import { SandboxSessions } from "@harness/runtime/sandbox";
import { installation, never } from "./docker.ts";

describe("the session environment has the rules of the port (RUN-5, RUN-23, SBX-8)", () => {
  it.concurrent.each(sessionSuite.cases.map((c) => [c.name, c] as const))("%s", { timeout: 180_000 }, async (_name, c) => {
    const errors: unknown[] = [];
    const i = await installation();
    const real = new SandboxSessions(i.sandbox, { on_error: (e) => errors.push(e) });
    // Only the image is different: the one of the suite does not exist.
    const environment: SessionEnvironment = { open: (input, signal) => real.open({ ...input, policy: { ...input.policy, sandbox: { ...input.policy.sandbox, image: i.image, memory_mb: 512 } } }, signal) };
    const ask = async (question: string, blocking: boolean) => {
      const id = (await i.sandbox.list()).find((x) => x.run_id === "0042")?.container_id ?? "";
      const r = await i.sandbox.exec(id, { command: ["harness", "ask", ...(blocking ? ["--blocking"] : []), question], timeout_ms: 20_000, max_output_bytes: 10_000 }, never());
      if (!r.ok) throw new Error(r.reason);
      if (r.result.exit_code === 3) return undefined;
      if (r.result.exit_code !== 0) throw new Error(new TextDecoder().decode(r.result.stderr));
      return new TextDecoder().decode(r.result.stdout).replace(/\n$/, "");
    };
    try {
      await c.run({ environment, ask });
      if (errors.length > 0) throw new AggregateError(errors, errors.map(String).join("; "));
    } catch (e) {
      throw new Error([e, ...errors, ...i.lost].map(String).join("; "), { cause: e });
    } finally {
      await i.clean();
    }
  });
});
