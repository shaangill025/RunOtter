import { type SandboxPort, type SandboxSpec, zSandboxSpec } from "../../src/index.ts";

/** Starts no process and no container. It gives no isolation: only the rules of the contract. */
export class FakeSandbox implements SandboxPort {
  readonly #containers = new Map<string, SandboxSpec>();
  #next = 1;

  create(spec: SandboxSpec): ReturnType<SandboxPort["create"]> {
    const parsed = zSandboxSpec.safeParse(spec);
    if (!parsed.success) return Promise.resolve({ ok: false, reason: "invalid" });
    if ([...this.#containers.values()].some((c) => c.run_id === spec.run_id)) return Promise.resolve({ ok: false, reason: "run-has-container" });
    const container_id = `fake-${this.#next++}`;
    this.#containers.set(container_id, parsed.data);
    return Promise.resolve({ ok: true, container_id });
  }

  exec(containerId: string, [program, ...args]: readonly [string, ...string[]], timeoutMs: number): ReturnType<SandboxPort["exec"]> {
    if (!this.#containers.has(containerId)) return Promise.resolve({ ok: false, reason: "unknown-container" });
    const end = (exit_code: number | null, stdout: string, stderr = "") =>
      Promise.resolve({ ok: true as const, result: { exit_code, stdout, stderr, timed_out: exit_code === null } });
    if (program === "echo") return end(0, `${args.join(" ")}\n`);
    if (program === "sleep") return end(Number(args[0]) * 1000 > timeoutMs ? null : 0, "");
    return end(127, "", `${program}: not found\n`);
  }

  remove(containerId: string): Promise<void> {
    this.#containers.delete(containerId);
    return Promise.resolve();
  }

  list(): ReturnType<SandboxPort["list"]> {
    return Promise.resolve([...this.#containers].map(([container_id, { run_id, image_digest }]) => ({ container_id, run_id, image_digest })));
  }
}
