// "Crash" of docs/m2/plan-isolation.md: the harness stops after each operation of Docker that changes something.
import { mkdtempSync, rmSync } from "node:fs";
import { type Socket, connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { SandboxSpec } from "@harness/contracts";
import { archiveOf, commit, file, filesOf } from "@harness/contracts/testing";
import type { DockerSandbox } from "@harness/runtime/sandbox";
import { installation, never } from "./docker.ts";

const DOCKER = "/var/run/docker.sock";

/**
 * A socket in front of Docker. After the daemon answers operation `at`, each connection closes and no new one opens.
 * This is what Docker sees when the process of the harness stops.
 */
async function crashAfter(at: number) {
  const folder = mkdtempSync(join(tmpdir(), "rt-")), path = join(folder, "d.sock"), sockets = new Set<Socket>();
  const operations: string[] = [];
  let isDown = false;
  const server = createServer({ allowHalfOpen: true }, (client) => {
    if (isDown) { client.destroy(); return; }
    const daemon = connect({ path: DOCKER, allowHalfOpen: true });
    for (const s of [client, daemon]) sockets.add(s.on("error", () => undefined).on("close", () => { client.destroy(); daemon.destroy(); }));
    let isLast = false;
    client.on("data", (b) => {
      const line = /^(?:POST|PUT|DELETE) \S+/.exec(b.toString("latin1"));
      if (line !== null && operations.push(line[0]) === at) isLast = true;
      daemon.write(b);
    }).on("end", () => daemon.end());
    daemon.on("data", (b) => {
      if (!isLast) { client.write(b); return; }
      isDown = true;
      for (const s of sockets) s.destroy();
    }).on("end", () => client.end());
  });
  await new Promise<void>((done) => server.listen(path, done));
  return { path, operations, isDown: () => isDown, close: () => { for (const s of sockets) s.destroy(); server.close(); rmSync(folder, { recursive: true, force: true }); } };
}

/** Each part of the port one time. An error is the crash. */
async function life(s: DockerSandbox, spec: SandboxSpec): Promise<void> {
  const known = <T extends { ok: boolean }>(r: T) => { if (!r.ok) throw new Error(JSON.stringify(r)); return r as Extract<T, { ok: true }>; };
  const { container_id: id } = known(await s.create(spec, never()));
  known(await s.copyIn(id, archiveOf([file("a", "1")]), never()));
  if (spec.purpose === "verification") known(await s.copyIn(id, archiveOf([file("v", "1")]), never(), "verify"));
  known(await s.exec(id, { command: ["sh", "-c", "echo 2 > a; sleep 50 & exit 0"], timeout_ms: 20_000, max_output_bytes: 100 }, never()));
  known(await s.endProcesses(id));
  known(await s.setNetwork(id, []));
  known(await s.stop(id));
  await filesOf(known(await s.copyOut(id, never())).archive);
  await s.remove(id);
  known(await s.removeVolumes(spec.run_id));
}

describe.concurrent("a stop of the harness after each operation of Docker (SBX-1, RUN-12)", () => {
  it.each([
    ["implementation", {}], ["verification", { purpose: "verification", candidate_sha: commit("c") }],
  ] as const)("SBX-1 RUN-12 a new process finds and removes each object of the run: %s", { timeout: 280_000 }, async (_name, over) => {
    let next = 1, isComplete = false;
    const seen: number[] = [], counts: number[] = [];
    const worker = async () => {
      while (!isComplete) {
        const at = next++, i = await installation(), other = await i.again({ installation_id: `${i.id}-other` }).create(i.spec(), never());
        const point = await crashAfter(at);
        try {
          const failed = await life(i.again({ socket_path: point.path }), i.spec({ hosts: ["registry.npmjs.org"], ...over })).then(() => false, () => true);
          expect(failed || !point.isDown(), `operation ${at}: the crash gave no error`).toBe(true);
          if (point.isDown()) seen.push(at);
          else { expect(failed).toBe(false); isComplete = true; counts.push(point.operations.length); }
          // The new process knows only what Docker shows.
          const recovery = i.again();
          // Docker can still execute a request of the stopped process, so an object can come during the first recovery.
          // A recovery can then fail with a known cause. A later one must find each object and must have no error.
          let problem: unknown;
          for (let n = 0, clean = 0; n < 20 && clean < 2; n++) {
            problem = undefined;
            try {
              for (const c of await recovery.list()) { expect(c.run_id).toBe("0042"); await recovery.stop(c.container_id); await recovery.remove(c.container_id); }
              for (const r of await recovery.listVolumes()) expect(await recovery.removeVolumes(r)).toEqual({ ok: true });
              clean = (await i.rest()).length === 0 ? clean + 1 : 0;
            } catch (e) {
              problem = e;
              clean = 0;
            }
            if (!point.isDown()) break;
            await new Promise((done) => setTimeout(done, 250));
          }
          expect(problem).toBeUndefined();
          expect(await i.rest(), `after operation ${at}: ${point.operations[at - 1] ?? "none"}`).toEqual([]);
          expect(other.ok && (await i.again({ installation_id: `${i.id}-other` }).list()).map((c) => c.container_id)).toEqual([other.ok && other.container_id]);
        } finally {
          point.close();
          const rest = i.again({ installation_id: `${i.id}-other` });
          for (const c of await rest.list()) await rest.remove(c.container_id);
          for (const r of await rest.listVolumes()) await rest.removeVolumes(r);
          await i.clean();
        }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    // Each number was a crash, so no operation is without a test. One parallel operation more or less is possible.
    expect(seen.length).toBeGreaterThanOrEqual(Math.min(...counts) - 2);
    expect([...seen].sort((a, b) => a - b).slice(0, 20)).toEqual(Array.from({ length: 20 }, (_, n) => n + 1));
  });
});
