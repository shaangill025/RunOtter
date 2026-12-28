import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { SandboxPort, SandboxSpec } from "@harness/contracts";
import { POLICY, makeSandboxSpec } from "@harness/contracts/testing";
import { vi } from "vitest";
import { DockerSandbox, type DockerSandboxOptions } from "@harness/runtime/sandbox";
import { DockerEngine } from "../../src/sandbox/docker/engine.ts";

// Each test has some containers, and up to four files operate at one time. More tests at one time overload a small computer.
vi.setConfig({ maxConcurrency: 2 });

const run = promisify(execFile);
const packages = fileURLToPath(new URL("../../../", import.meta.url));

/** Builds the two images from this repository. A second build uses the cache. The first one downloads the base image. */
async function build(target: "sandbox" | "sidecar"): Promise<string> {
  const args = ["build", "-q", "--provenance=false", "--label", "runotter.test=image", "--target", target, "-t", `runotter-test-${target}:1`, "-f", `${packages}runtime/images/Dockerfile`, packages];
  const { stdout } = await run("docker", args, { timeout: 280_000 });
  return `runotter-test-${target}@${stdout.trim()}`;
}
let images: Promise<{ sandbox: string; sidecar: string }> | undefined;
export const testImages = () => (images ??= Promise.all([build("sandbox"), build("sidecar")]).then(([sandbox, sidecar]) => ({ sandbox, sidecar })));

/** The sandbox image with one more line. */
export async function imageWith(line: string): Promise<string> {
  await testImages();
  const child = run("docker", ["build", "-q", "--provenance=false", "--label", "runotter.test=image", "-t", "runotter-test-other:1", "-"], { timeout: 100_000 });
  child.child.stdin?.end(`FROM runotter-test-sandbox:1\n${line}\n`);
  return `runotter-test-other@${(await child).stdout.trim()}`;
}

export const docker = new DockerEngine();
/** What a program in a container printed, also if it ended with an error. For our own containers. */
export const inside = (container: string, ...command: string[]): Promise<string> =>
  run("docker", ["exec", container, ...command]).then((r) => r.stdout, (e: unknown) => (e as { stdout: string }).stdout);
/** `docker` with a raw query, for facts that the port does not give. */
export const inspect = <T>(path: string, query: Record<string, string> = {}) => docker.json<T>("GET", path, { query });

/** One installation. At its end, it removes all its objects, and `rest` shows what stayed. */
export interface Installation {
  readonly id: string;
  readonly image: string;
  /** Each cause for which the driver stopped a container. */
  readonly lost: readonly string[];
  readonly sandbox: DockerSandbox;
  /** A second process of the same installation, for example after a crash. */
  readonly again: (options?: Partial<DockerSandboxOptions>) => DockerSandbox;
  readonly spec: (over?: Partial<SandboxSpec>) => SandboxSpec;
  readonly rest: () => Promise<string[]>;
  readonly clean: () => Promise<void>;
}
export async function installation(options: Partial<DockerSandboxOptions> = {}): Promise<Installation> {
  const { sandbox: image, sidecar } = await testImages();
  const id = `test-${randomBytes(6).toString("hex")}`;
  const lost: string[] = [];
  const again = (more: Partial<DockerSandboxOptions> = {}) => new DockerSandbox({ installation_id: id, sidecar_image: sidecar, on_lost: (_run, cause) => lost.push(cause), ...options, ...more });
  const sandbox = again();
  const rest = async () => {
    const filters = JSON.stringify({ label: [`runotter.installation=${id}`] });
    const [containers, networks, volumes] = await Promise.all([
      inspect<{ Names: string[] }[]>("/containers/json", { all: "true", filters }), inspect<{ Name: string }[]>("/networks", { filters }), inspect<{ Volumes: { Name: string }[] | null }>("/volumes", { filters }),
    ]);
    return [...containers.map((c) => `container ${c.Names.join()}`), ...networks.map((n) => `network ${n.Name}`), ...(volumes.Volumes ?? []).map((v) => `volume ${v.Name}`)];
  };
  const clean = async () => {
    for (const c of await sandbox.list()) await sandbox.remove(c.container_id);
    for (const r of await sandbox.listVolumes()) await sandbox.removeVolumes(r);
    const left = await rest();
    if (left.length > 0) throw new Error(`objects stay: ${left.join(", ")}`);
  };
  return { id, image, lost, sandbox, again, rest, clean, spec: (over = {}) => makeSandboxSpec({ image, limits: { cpus: 1, memory_mb: 256, processes: 64, disk_mb: 256, seconds: 300 }, ...over }) };
}

/**
 * The suite uses an image that does not exist and a command `write`. Only these two are different: the image of the
 * suite becomes the real one, and `write` becomes a shell command.
 */
export function forSuite(port: DockerSandbox, image: string): SandboxPort {
  const real = (s: string) => (s === POLICY.sandbox.image ? image : s);
  const over: Partial<SandboxPort> = {
    create: (spec, signal) => port.create({ ...spec, image: real(spec.image) }, signal),
    exec: (id, r, signal) => port.exec(id, r.command[0] === "write" ? { ...r, command: ["sh", "-c", 'printf %s "$2" > "$1"', ...r.command] } : r, signal),
    list: async () => (await port.list()).map((c) => ({ ...c, image: c.image === image ? POLICY.sandbox.image : c.image })),
  };
  return new Proxy(port, {
    get(target, key) {
      const value: unknown = Reflect.get(over, key) ?? Reflect.get(target, key, target);
      return typeof value === "function" ? (value.bind(target) as unknown) : value;
    },
  });
}
export const never = (): AbortSignal => new AbortController().signal;
