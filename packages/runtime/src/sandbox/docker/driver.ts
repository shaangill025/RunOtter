// @req SBX-1, SBX-2, SBX-3, SBX-4, SBX-5, SBX-6, SBX-7, SBX-10, POL-5, POL-16, POL-17, POL-22, VER-1, VER-3, VER-12, RUN-12, RUN-13
import { createHash, randomBytes } from "node:crypto";
import type { Socket } from "node:net";
import { Readable } from "node:stream";
import {
  type Archive, type ArchiveEntry, type ContainerInfo, type ExecRequest, type ExecResult, type SandboxPort, type SandboxPurpose, type SandboxRefusal, type SandboxResult,
  type SandboxSpec, type WorkspaceCopy, SANDBOX_WORKSPACE, zSandboxSpec,
} from "@harness/contracts";
import type { ConnectionRecord } from "../sidecar/proxy.ts";
import type { Reply } from "../sidecar/questions.ts";
import { type CommandOutcome, type Interruption, runInContainer } from "./command.ts";
import { Demultiplexer, DockerEngine, hasStatus } from "./engine.ts";
import {
  EMPTY_FILE, EMPTY_FOLDER, type Kind, type Layout, type Place, STATE, STATE_FILE, TREE, VERIFY, type VolumeState, examinedPaths, layoutOf, maskedBy, placeOf, spellingsOf,
} from "./layout.ts";
import { SidecarLink } from "./link.ts";
import {
  AGENT_UID, LABEL, type Labels, VOLUME_PLACE, agentContainer, externalNetwork, internalNetwork, keeperContainer, readerContainer, meterContainer, sidecarContainer, MIN_FREE_BYTES,
} from "./settings.ts";
import { type Size, needsExact, readMeterLine } from "./meter.ts";
import { type TarFile, readTar, writeTar } from "./tar.ts";
import { Patience, Refusal, checkedFiles, noFiles, placeFiles, readWorkspace } from "./workspace.ts";

export interface DockerSandboxOptions {
  /** Each object has this ID. The driver never touches an object of a different installation. */
  readonly installation_id: string;
  /** The image of the sidecar, with its digest. It belongs to the harness, and no policy names it. */
  readonly sidecar_image: string;
  readonly socket_path?: string;
  /** What the proxy did. The content of a connection is not known. */
  readonly on_connection?: (runId: string, record: ConnectionRecord) => void;
  /** Why a container stopped with no request of the caller. The port says only `container-lost` or `stopped`. For the log. */
  readonly on_lost?: (runId: string, cause: string) => void;
}

type No = { readonly ok: false; readonly reason: SandboxRefusal };
const no = (reason: SandboxRefusal): No => ({ ok: false, reason });
const OK = { ok: true as const };
/** The first measurement can wait for the start of the container. After it, a meter with no size or no free space for this time is a failure. */
const FIRST_MEASURE_MS = 120_000, SILENT_METER_MS = 20_000;
/** After a crash, Docker can still execute the last requests. A recovery waits until no new object came for this time. */
const QUIET_MS = 4000, SETTLE_MS = 120_000;
/** A longer timer of Node ends immediately. The first process of the container still has the full limit. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** All the time for which one reading of the files can wait for Docker. */
const ARCHIVE_MS = 300_000, REST_MS = 60_000;
const short = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** The signal can change during each wait. */
const isAborted = (signal: AbortSignal): boolean => signal.aborted;

export interface ExecOptions {
  readonly folder?: string;
  /** Ends each process of the agent after the command, before a different operation can start. */
  readonly end_processes?: boolean;
}

/** As `Promise.all`, but an error waits for the others. An object that Docker makes later would have no owner. */
async function allSettled(work: readonly (Promise<unknown> | false)[]): Promise<void> {
  for (const r of await Promise.allSettled(work.filter((w) => w !== false))) if (r.status === "rejected") throw r.reason;
}

type Ask = (text: string, blocking: boolean) => Promise<Reply> | undefined;

/** One container of the port. In Docker it is a keeper, and after the first command also the agent container, a meter, a sidecar, and networks. */
interface Box {
  readonly id: string;
  readonly spec: SandboxSpec;
  readonly read_only: readonly Place[];
  readonly image: string;
  readonly volume: string;
  /** The protected paths of the files with a different spelling. */
  spellings: readonly Place[];
  keeper: string;
  agent: string | undefined;
  sidecar: string | undefined;
  external: string | undefined;
  link: SidecarLink | undefined;
  meter: Socket | undefined;
  hosts: readonly string[];
  filled: boolean;
  verifyFilled: boolean;
  layout: Extract<Layout, { ok: true }> | undefined;
  starting: Promise<void> | undefined;
  /** No command can operate again. `lost`: a limit of the container or an error stopped it, and not the caller. */
  ended: false | "stopped" | "lost";
  /** Completes when `ended` has a value. */
  readonly stopped: Promise<"stopped">;
  readonly end: () => void;
  /** Kills for too much memory until now, as the daemon reports them. */
  ooms: number;
  /** One operation in the agent container at a time: the end of the processes of one command would end a different one. */
  queue: Promise<unknown>;
  network: Promise<unknown>;
  /** The start of a command and a frozen container exclude each other: Docker starts nothing in a frozen container. */
  freezer: Promise<unknown>;
  /** Who answers. `undefined`: nobody, so the container needs no channel. */
  ask: Ask | undefined;
}

interface Summary { readonly Id: string; readonly Labels: Labels; readonly State: string }
interface Inspection { readonly State: { readonly Running: boolean; readonly Paused: boolean; readonly Pid: number; readonly OOMKilled: boolean } }

/** Local Docker (I1). The design is in docs/m2/plan-isolation.md, and the README in packages/runtime/images has its limits. */
export class DockerSandbox implements SandboxPort {
  readonly #docker: DockerEngine;
  readonly #options: DockerSandboxOptions;
  readonly #boxes = new Map<string, Box>();
  readonly #images = new Map<string, Promise<string>>();
  #examined: Promise<void> | undefined;

  constructor(options: DockerSandboxOptions) {
    this.#options = options;
    this.#docker = new DockerEngine(options.socket_path);
  }

  // Names and labels.

  #labels(runId: string, purpose: SandboxPurpose, more: Labels = {}): Labels {
    return { [LABEL.installation]: this.#options.installation_id, [LABEL.run]: runId, [LABEL.purpose]: purpose, ...more };
  }
  #name(...parts: string[]): string {
    return `runotter-${short(this.#options.installation_id)}-${parts.join("-")}`;
  }
  async #find(...labels: [string, string][]): Promise<Summary[]> {
    const filters = JSON.stringify({ label: [[LABEL.installation, this.#options.installation_id], ...labels].map(([k, v]) => `${k}=${v}`) });
    return this.#docker.json("GET", "/containers/json", { query: { all: true, filters } });
  }
  async #findOther(kind: "networks" | "volumes", ...labels: [string, string][]): Promise<{ name: string; labels: Labels }[]> {
    const filters = JSON.stringify({ label: [[LABEL.installation, this.#options.installation_id], ...labels].map(([k, v]) => `${k}=${v}`) });
    const found = await this.#docker.json<{ Volumes?: { Name: string; Labels: Labels }[] | null } | { Id: string; Labels: Labels }[]>("GET", `/${kind}`, { query: { filters } });
    return Array.isArray(found) ? found.map((n) => ({ name: n.Id, labels: n.Labels })) : (found.Volumes ?? []).map((v) => ({ name: v.Name, labels: v.Labels }));
  }

  // The daemon and the images.

  /** The kernel must give the limits that the driver needs. A limit that is not known would be a false statement. */
  #examineDaemon(): Promise<void> {
    this.#examined ??= (async () => {
      const info = await this.#docker.json<{ CgroupVersion?: string; OSType?: string; SecurityOptions?: string[]; MemoryLimit?: boolean; SwapLimit?: boolean; PidsLimit?: boolean; CpuCfsQuota?: boolean }>("GET", "/info");
      const absent = [
        info.OSType !== "linux" && "Linux containers", info.CgroupVersion !== "2" && "cgroup version 2", info.SecurityOptions?.some((o) => o.includes("name=seccomp") && !o.includes("unconfined")) !== true && "seccomp",
        info.MemoryLimit !== true && "the memory limit", info.SwapLimit !== true && "the swap limit", info.PidsLimit !== true && "the process limit", info.CpuCfsQuota !== true && "the CPU limit",
      ].filter((x) => x !== false);
      if (absent.length > 0) throw new Error(`this Docker daemon does not have: ${absent.join(", ")}`);
    })();
    this.#examined.catch(() => { this.#examined = undefined; });
    return this.#examined;
  }

  /** The local image with exactly this digest (SBX-7). It never downloads an image. */
  #image(reference: string): Promise<string> {
    const known = this.#images.get(reference);
    if (known) return known;
    const found = (async () => {
      const digest = reference.slice(reference.indexOf("@") + 1);
      for (const name of [reference, digest]) {
        try {
          const image = await this.#docker.json<{ Id: string; RepoDigests?: string[] | null; Config?: { Volumes?: object | null } | null }>("GET", `/images/${name}/json`);
          if (image.Id !== digest && image.RepoDigests?.some((d) => d.endsWith(`@${digest}`)) !== true) continue;
          // Docker makes a writable volume for each one. It has no limit and no label.
          const volumes = Object.keys(image.Config?.Volumes ?? {});
          if (volumes.length > 0) throw new Error(`the image ${reference} has a VOLUME (${volumes.join(", ")}). The harness does not accept such an image`);
          return image.Id;
        } catch (e) {
          if (!hasStatus(e, 404)) throw e;
        }
      }
      throw new Error(`the image ${reference} is not on this computer. The harness does not download an image during a run`);
    })();
    this.#images.set(reference, found);
    found.catch(() => this.#images.delete(reference));
    return found;
  }

  // Creation.

  async create(input: SandboxSpec, signal: AbortSignal): Promise<SandboxResult<{ container_id: string; volume: "new" | "existing" }>> {
    if (signal.aborted) return no("aborted");
    const parsed = zSandboxSpec.safeParse(input);
    if (!parsed.success) return no("invalid");
    const spec = parsed.data, read_only = spec.read_only_paths.map(placeOf);
    // A pattern in the middle of a path needs the list of all files. A path that is not protected must not look protected.
    if (read_only.some((p) => p === undefined)) return no("invalid");
    await this.#examineDaemon();
    const [image] = await Promise.all([this.#image(spec.image), this.#image(this.#options.sidecar_image)]);
    const id = randomBytes(8).toString("hex");
    const volume = this.#name(short(spec.run_id), spec.purpose === "implementation" ? "tree" : id);
    let end: () => void = () => undefined;
    const stopped = new Promise<"stopped">((done) => { end = () => { done("stopped"); }; });
    const box: Box = {
      id, spec, image, volume, spellings: [], read_only: read_only.filter((p) => p !== undefined), keeper: "", agent: undefined, sidecar: undefined, external: undefined, link: undefined, meter: undefined,
      hosts: spec.hosts, filled: false, verifyFilled: false, layout: undefined, starting: undefined, ended: false, stopped, end, ooms: 0,
      queue: Promise.resolve(), network: Promise.resolve(), freezer: Promise.resolve(), ask: undefined,
    };
    // The name of the keeper is fixed, so two processes cannot make two containers for one run and purpose.
    if (!(await this.#makeKeeper(box))) return no("run-has-container");
    try {
      const state = await this.#readState(box);
      box.filled = state !== undefined;
      if (state === undefined && (await this.#kind(box, TREE)) !== undefined) {
        // A crash stopped the copy of the files. A part of the files must not look like the full worktree.
        if (!(await this.#renew(box))) return no("run-has-container");
      }
      if (state !== undefined) await this.#prepare(box);
      if (isAborted(signal)) throw new Refusal("aborted");
      this.#boxes.set(id, box);
      return { ok: true, container_id: id, volume: box.filled ? "existing" : "new" };
    } catch (e) {
      await this.remove(id);
      if (e instanceof Refusal) return no(e.reason);
      throw e;
    }
  }

  async #makeKeeper(box: Box): Promise<boolean> {
    const { spec } = box, image = await this.#image(this.#options.sidecar_image);
    const labels = this.#labels(spec.run_id, spec.purpose, { [LABEL.sandbox]: box.id, [LABEL.role]: "keeper", [LABEL.image]: spec.image });
    const volumeLabels = this.#labels(spec.run_id, spec.purpose, spec.purpose === "verification" ? { [LABEL.sandbox]: box.id } : {});
    try {
      const { Id } = await this.#docker.json<{ Id: string }>("POST", "/containers/create", {
        query: { name: this.#name(short(spec.run_id), spec.purpose) }, body: keeperContainer(image, box.volume, labels, volumeLabels),
      });
      box.keeper = Id;
      return true;
    } catch (e) {
      if (hasStatus(e, 409)) return false;
      throw e;
    }
  }

  /** An empty volume in the place of one with a part of the files. */
  async #renew(box: Box): Promise<boolean> {
    await this.#docker.delete(`/containers/${box.keeper}`, { force: true, v: true });
    await this.#docker.delete(`/volumes/${box.volume}`);
    return this.#makeKeeper(box);
  }

  // The volume, through the keeper.

  async #put(box: Box, files: AsyncIterable<TarFile> | Iterable<TarFile>, uid = AGENT_UID): Promise<void> {
    await this.#docker.json("PUT", `/containers/${box.keeper}/archive`, {
      query: { path: VOLUME_PLACE, noOverwriteDirNonDir: true }, tar: Readable.from(writeTar(files, uid, Math.floor(Date.now() / 1000)), { objectMode: false }), timeout_ms: 0,
    });
  }

  /** What is at one path of the volume. A link is not followed, if each folder above it was examined first. */
  async #kind(box: Box, path: string): Promise<Kind | undefined> {
    try {
      const r = await this.#docker.open("HEAD", `/containers/${box.keeper}/archive`, { query: { path: `${VOLUME_PLACE}/${path}` } });
      r.resume();
      const stat = JSON.parse(Buffer.from(String(r.headers["x-docker-container-path-stat"]), "base64").toString("utf8")) as { mode: number; linkTarget?: string };
      // The mode of Go: the highest bit is a folder, and bit 27 is a link.
      if ((stat.mode & 0x0800_0000) !== 0) return "link";
      return stat.mode >= 0x8000_0000 ? "folder" : "file";
    } catch (e) {
      if (hasStatus(e, 404)) return undefined;
      throw e;
    }
  }

  async #kinds(box: Box, paths: readonly string[]): Promise<Map<string, Kind>> {
    const kinds = new Map<string, Kind>();
    // From the top to the bottom: nothing below a link or a file is examined.
    const depth = (p: string) => p.split("/").length;
    for (let n = 1; paths.some((p) => depth(p) >= n); n++) {
      await Promise.all(paths.filter((p) => depth(p) === n).map(async (p) => {
        if (n > 1 && kinds.get(p.slice(0, p.lastIndexOf("/"))) !== "folder") return;
        const kind = await this.#kind(box, `${TREE}/${p}`);
        if (kind !== undefined) kinds.set(p, kind);
      }));
    }
    return kinds;
  }

  async #readState(box: Box): Promise<VolumeState | undefined> {
    let state: VolumeState | undefined;
    try {
      const r = await this.#docker.open("GET", `/containers/${box.keeper}/archive`, { query: { path: `${VOLUME_PLACE}/${STATE}` } });
      for await (const e of readTar(r, STATE)) if (e.type === "file" && e.path === STATE_FILE) state = JSON.parse(Buffer.from(e.content).toString("utf8")) as VolumeState;
    } catch (e) {
      if (!hasStatus(e, 404)) throw e;
    }
    return state;
  }

  /** Examines the volume of now, adds each place that is absent, and gives the mounts. A link refuses the start (SBX-2). */
  async #prepare(box: Box): Promise<Extract<Layout, { ok: true }>> {
    const before = await this.#readState(box);
    if (before === undefined) throw new Error("the volume of the run has no complete copy of the files");
    const input = { read_only: [...box.read_only, ...before.spellings], masked: [...new Set([...before.masked, ...box.spec.masked_paths])], places: before.places };
    const kinds = await this.#kinds(box, examinedPaths(input));
    const layout = layoutOf({ ...input, kinds, writable: box.spec.writable, verify: box.spec.purpose === "verification" });
    if (!layout.ok) throw new Refusal(layout.reason);
    const added = layout.places.slice(before.places.length);
    if (added.length > 0) await this.#put(box, placeFiles(added, (p) => kinds.has(p)));
    if (added.length > 0 || layout.masked.length !== before.masked.length) await this.#putState(box, { ...layout, spellings: before.spellings });
    box.layout = layout;
    return layout;
  }

  async #putState(box: Box, { places, masked, spellings }: Omit<VolumeState, "version">): Promise<void> {
    const state: VolumeState = { version: 1, places, masked, spellings };
    await this.#put(box, [{ type: "folder", path: STATE, uid: 0 }, { type: "file", path: `${STATE}/${STATE_FILE}`, content: Buffer.from(JSON.stringify(state)), uid: 0 }]);
  }

  async copyIn(containerId: string, files: Archive, signal: AbortSignal, place: "worktree" | "verify" = "worktree"): Promise<SandboxResult<object>> {
    return this.fill(containerId, files, signal, { place });
  }

  /** As `copyIn`. `maskOf` gives the masked path for a path of the files: the path itself or a folder above it. */
  async fill(containerId: string, files: Archive, signal: AbortSignal, { place = "worktree", maskOf = () => undefined }: { place?: "worktree" | "verify"; maskOf?: (path: string) => string | undefined } = {}): Promise<SandboxResult<object>> {
    const box = this.#boxes.get(containerId);
    if (box === undefined) return no("unknown-container");
    if (box.ended !== false) return no("stopped");
    if (box.starting !== undefined) return no("already-started");
    if (place === "verify" && box.spec.purpose !== "verification") return no("invalid");
    if (place === "verify" ? box.verifyFilled : box.filled) return no("volume-has-content");
    if (signal.aborted) return no("aborted");
    try {
      if (place === "verify") {
        await this.#put(box, checkedFiles(files, signal, VERIFY, new Map()), 0);
        box.verifyFilled = true;
      } else await this.#fillTree(box, files, signal, maskOf);
      return OK;
    } catch (e) {
      // A part of the files stays nowhere. The caller can try again.
      if (!(await this.#renew(box))) throw new Error("a different process took the container of the run", { cause: e });
      box.filled = box.verifyFilled = false;
      if (e instanceof Refusal) return no(e.reason);
      throw e;
    }
  }

  async #fillTree(box: Box, files: Archive, signal: AbortSignal, maskOf: (path: string) => string | undefined): Promise<void> {
    const kinds = new Map<string, Kind>(), { spec } = box;
    const masked = new Set(spec.masked_paths);
    const verify = spec.purpose === "verification";
    const list: Omit<VolumeState, "version"> = { places: [], masked: [], spellings: [] };
    const all = async function* (): AsyncGenerator<TarFile> {
      yield { type: "folder", path: "empty", uid: 0 };
      yield { type: "file", path: EMPTY_FILE, mode: 0o444, uid: 0 };
      yield { type: "folder", path: EMPTY_FOLDER, mode: 0o555, uid: 0 };
      if (verify && !box.verifyFilled) yield { type: "folder", path: VERIFY, uid: 0 };
      yield { type: "folder", path: TREE };
      yield* checkedFiles(files, signal, TREE, kinds, (path) => {
        const mask = maskOf(path) ?? maskedBy(spec.masked_paths, path);
        if (mask !== undefined) masked.add(mask);
        return mask;
      });
      const spellings = spellingsOf(box.read_only, kinds);
      const layout = layoutOf({ read_only: [...box.read_only, ...spellings], masked: [...masked], places: [], kinds, writable: spec.writable, verify });
      if (!layout.ok) throw new Refusal(layout.reason);
      Object.assign(list, { places: layout.places, masked: layout.masked, spellings });
      yield* placeFiles(layout.places, (p) => kinds.has(p));
    };
    await this.#put(box, all());
    // The volume is complete only with this list. A crash before it makes a new volume.
    await this.#putState(box, list);
    box.filled = true;
  }

  // The start: at the first command, because the mounts depend on the files.

  #start(box: Box): Promise<void> {
    box.starting ??= this.#startNow(box);
    return box.starting;
  }

  async #startNow(box: Box): Promise<void> {
    const { spec, id } = box;
    if (!box.filled) await this.#fillTree(box, noFiles(), new AbortController().signal, () => undefined);
    // Again, immediately before the start: only this shows a link that came after `create`.
    const { mounts } = await this.#prepare(box);
    const labels = (role: string) => this.#labels(spec.run_id, spec.purpose, { [LABEL.sandbox]: id, [LABEL.role]: role, [LABEL.image]: spec.image });
    // With no host and nobody who answers a question, the container needs no sidecar, and then it has no network at all.
    const hosts = box.hosts, withNetwork = box.ask !== undefined || hosts.length > 0;
    const internal = withNetwork ? this.#name(id, "internal") : undefined, external = hosts.length > 0 ? this.#name(id, "external") : undefined;
    await allSettled([
      internal !== undefined && this.#docker.json("POST", "/networks/create", { body: internalNetwork(internal, labels("internal")) }),
      external !== undefined && this.#docker.json("POST", "/networks/create", { body: externalNetwork(external, labels("external")) }),
    ]);
    box.external = external;
    await allSettled([
      (async () => {
        if (internal === undefined) return;
        box.sidecar = await this.#make(box, "sidecar", sidecarContainer(await this.#image(this.#options.sidecar_image), labels("sidecar"), internal, external));
        const socket = await this.#docker.hijack(`/containers/${box.sidecar}/attach`, { query: { stream: true, stdin: true, stdout: true, stderr: true } });
        box.link = new SidecarLink(socket, {
          question: (text, blocking) => box.ask?.(text, blocking),
          connection: (record) => { this.#options.on_connection?.(spec.run_id, record); },
        });
        await this.#docker.json("POST", `/containers/${box.sidecar}/start`);
        await box.link.start(hosts);
      })(),
      (async () => {
        box.agent = await this.#make(box, "agent", agentContainer({ spec, image: box.image, volume: box.volume, mounts, labels: labels("agent"), network: internal }));
        await this.#docker.json("POST", `/containers/${box.agent}/start`);
        await this.#measure(box);
      })(),
    ]);
    // The first process ends at the time limit too. A restart starts its time again, and this timer does not.
    const timer = setTimeout(() => { void this.#lose(box, "the time limit of the container"); }, Math.min(spec.limits.seconds * 1000, MAX_TIMER_MS));
    timer.unref();
    void box.stopped.then(() => { clearTimeout(timer); });
  }

  async #make(box: Box, role: string, body: object): Promise<string> {
    return (await this.#docker.json<{ Id: string }>("POST", "/containers/create", { query: { name: this.#name(box.id, role) }, body })).Id;
  }

  /**
   * Docker has no disk limit for a volume, so the meter measures it and the harness stops the container (SBX-4). The meter
   * ends with the first process of the agent container, so it starts again after each start. Returns after the first line.
   */
  async #measure(box: Box): Promise<void> {
    const { id, spec, agent = "" } = box, limit = spec.limits.disk_mb * 1024 * 1024;
    const old = box.meter;
    box.meter = undefined;
    old?.destroy();
    await this.#docker.delete(`/containers/${this.#name(id, "meter")}`, { force: true, v: true });
    const labels = this.#labels(spec.run_id, spec.purpose, { [LABEL.sandbox]: id, [LABEL.role]: "meter", [LABEL.image]: spec.image });
    const meter = await this.#make(box, "meter", meterContainer(await this.#image(this.#options.sidecar_image), box.volume, labels, agent, spec.limits.seconds + 60));
    const socket = await this.#docker.hijack(`/containers/${meter}/attach`, { query: { stream: true, stdin: true, stdout: true } });
    box.meter = socket;
    await new Promise<void>((done) => {
      let rest = "";
      const last: { exact?: Size; answer?: (() => void) | undefined } = {};
      const timers: { free?: NodeJS.Timeout; size?: NodeJS.Timeout } = {};
      // A size that is not known is not a small size.
      const lost = (cause: string) => {
        clearTimeout(timers.free);
        clearTimeout(timers.size);
        last.answer?.();
        if (box.meter === socket) void this.#lose(box, cause);
        done();
      };
      const wait = (what: "free" | "size", ms: number) => {
        clearTimeout(timers[what]);
        timers[what] = setTimeout(() => { lost(`the meter gave no line "${what}"`); }, ms);
      };
      const streams = new Demultiplexer((_s, part) => {
        const lines = (rest + part.toString("latin1")).split("\n");
        rest = lines.pop() ?? "";
        for (const line of lines) {
          if (box.meter !== socket) return;
          const m = readMeterLine(line);
          if (m === undefined || ("size" in m ? m.size > limit : m.free < MIN_FREE_BYTES)) {
            lost(`the disk: ${JSON.stringify(line.slice(0, 200))}, limit ${limit}`);
            return;
          }
          wait("size" in m ? "size" : "free", SILENT_METER_MS);
          if (!("size" in m)) continue;
          if (m.exact || last.exact === undefined) {
            // The first one is exact too: no command operates before it.
            last.exact = m;
            last.answer?.();
          } else if (last.answer === undefined && needsExact(last.exact, m, limit)) {
            const answer = new Promise<void>((end) => { last.answer = end; });
            this.#frozen(box, agent, async () => { socket.write("exact\n"); await answer; })
              .catch((e: unknown) => { lost(`the exact measurement: ${String(e)}`); }).finally(() => { last.answer = undefined; });
          }
          done();
        }
      });
      wait("free", FIRST_MEASURE_MS);
      wait("size", FIRST_MEASURE_MS);
      socket.on("data", (b) => { streams.add(b); }).on("error", (e) => { lost(`the meter: ${e.message}`); }).on("close", () => { lost("the meter ended"); });
      this.#docker.json("POST", `/containers/${meter}/start`).catch((e: unknown) => { lost(`the meter: ${String(e)}`); });
    });
  }

  /** The container is at a limit or it is not controlled any more. No command operates after this. */
  async #lose(box: Box, cause: string): Promise<void> {
    if (box.ended !== false) return;
    box.ended = "lost";
    this.#options.on_lost?.(box.spec.run_id, cause);
    if (box.agent !== undefined) await this.#kill(box.agent).catch(() => undefined);
    box.end();
  }

  // Commands.

  #serial<T>(box: Box, work: () => Promise<T>): Promise<T> {
    const result = box.queue.then(work);
    box.queue = result.catch(() => undefined);
    return result;
  }

  async exec(containerId: string, request: ExecRequest, signal: AbortSignal): Promise<SandboxResult<{ result: ExecResult }>> {
    return this.execWith(containerId, request, signal);
  }

  async execWith(containerId: string, request: ExecRequest, signal: AbortSignal, { folder = SANDBOX_WORKSPACE, end_processes = false }: ExecOptions = {}): Promise<SandboxResult<{ result: ExecResult }>> {
    const box = this.#boxes.get(containerId);
    if (box === undefined) return no("unknown-container");
    return this.#serial(box, async () => {
      if (box.ended !== false) return no("stopped");
      if (signal.aborted) return no("aborted");
      const refusal = await this.#started(box);
      if (refusal !== undefined) return refusal;
      const result = await this.#run(box, request, signal, folder);
      if (end_processes) await this.#endAll(box);
      return result;
    });
  }

  async #started(box: Box): Promise<No | undefined> {
    try {
      await this.#start(box);
      return box.ended !== false || box.agent === undefined ? no("stopped") : undefined;
    } catch (e) {
      box.ended = "lost";
      box.end();
      if (e instanceof Refusal) return no(e.reason);
      throw e;
    }
  }

  async #run(box: Box, request: ExecRequest, signal: AbortSignal, folder: string): Promise<SandboxResult<{ result: ExecResult }>> {
    const container = box.agent ?? "";
    let abort: () => void = () => undefined;
    const aborted = new Promise<Interruption>((done) => { abort = () => { done("aborted"); }; });
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    try {
      const r = await runInContainer(this.#docker, {
        container, folder, command: request.command, ...(request.stdin && { stdin: request.stdin }), timeout_ms: request.timeout_ms, max_output_bytes: request.max_output_bytes,
        interrupted: Promise.race([aborted, box.stopped]), start: (work) => this.#exclusive(box, work), isPaused: () => box.link?.hasOpenQuestion === true,
      });
      if (r.end === "aborted") {
        await this.#endAll(box);
        return no("aborted");
      }
      if (r.end === "stopped" && box.ended !== "lost") return no("stopped");
      return { ok: true, result: await this.#judge(box, container, r) };
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  /** The rules for DT-7: an exit code alone does not show a memory limit or a container that stopped. */
  async #judge(box: Box, container: string, { end, exit_code, output }: CommandOutcome): Promise<ExecResult> {
    const before = box.ooms, now = await this.#outOfMemory(container);
    if (now !== undefined) box.ooms = now;
    if (now !== undefined && now > before) {
      if (end === "timed-out") await this.#endAll(box);
      return { end: "memory-limit", ...output };
    }
    if (end === "timed-out") {
      await this.#endAll(box);
      return { end, ...output };
    }
    if (end === "not-started" && (await this.#operates(box, container))) return { end, ...output };
    // 137 is also the code of a process that stopped itself. Only a container that still operates shows this.
    if (end === "exited" && exit_code !== undefined && (exit_code !== 137 || (await this.#operates(box, container)))) return { end, exit_code, ...output };
    await this.#lose(box, `the container did not operate after a command: ${end} ${exit_code ?? ""}`);
    const memory = before === 0 && (await this.#inspect(container))?.State.OOMKilled === true;
    return { end: memory ? "memory-limit" : "container-lost", ...output };
  }

  async #inspect(container: string): Promise<Inspection | undefined> {
    try {
      return await this.#docker.json<Inspection>("GET", `/containers/${container}/json`);
    } catch (e) {
      if (hasStatus(e, 404)) return undefined;
      throw e;
    }
  }

  /** The counter of the kernel, read by the daemon outside the container. `undefined`: the container does not operate. */
  async #outOfMemory(container: string): Promise<number | undefined> {
    try {
      const s = await this.#docker.json<{ memory_stats?: { failcnt?: number; usage?: number } }>("GET", `/containers/${container}/stats`, { query: { stream: false, "one-shot": true } });
      return s.memory_stats?.usage === undefined ? undefined : (s.memory_stats.failcnt ?? 0);
    } catch (e) {
      if (hasStatus(e, 404, 409, 500)) return undefined;
      throw e;
    }
  }

  /** Docker can say "running" for a short time after the end. A command that ends well is a proof. */
  async #operates(box: Box, container: string): Promise<boolean> {
    const r = await runInContainer(this.#docker, {
      container, command: ["true"], folder: "/", timeout_ms: 5000, max_output_bytes: 0, start: (work) => this.#exclusive(box, work), interrupted: new Promise(() => undefined), isPaused: () => false,
    });
    return r.end === "exited" && r.exit_code === 0;
  }

  /**
   * The number of threads of the agent, as the daemon sees them from outside, while the container is frozen. A list of a
   * container that operates proves nothing: in a chain of forks, each process can end before the list comes to it. In a
   * frozen container, no process starts or ends, so the list is exact.
   * Not only the processes: if the first thread of a process ended, the process looks dead (Z) and its other threads operate.
   */
  async #agentThreads(box: Box, container: string): Promise<number> {
    return this.#frozen(box, container, async () => {
      const [inspection, top] = await Promise.all([
        this.#inspect(container), this.#docker.json<{ Processes: string[][] | null }>("GET", `/containers/${container}/top`, { query: { ps_args: "-eLo pid,uid,stat" } }),
      ]);
      const all = (top.Processes ?? []).map(([pid = "", uid = "", stat = ""]) => ({ pid, uid, stat }));
      // The first process has a different user than the agent.
      const first = all.find((p) => p.pid === String(inspection?.State.Pid));
      if (inspection?.State.Paused !== true || first === undefined) throw new Error("the processes of the container are not known");
      // A process of which each thread ended waits only for its parent. It cannot write.
      return all.filter((p) => p.uid !== first.uid && !p.stat.startsWith("Z")).length;
    });
  }

  #exclusive<T>(box: Box, work: () => Promise<T>): Promise<T> {
    const result = box.freezer.then(work);
    box.freezer = result.catch(() => undefined);
    return result;
  }
  #frozen<T>(box: Box, container: string, work: () => Promise<T>): Promise<T> {
    return this.#exclusive(box, async () => {
      await this.#docker.json("POST", `/containers/${container}/pause`);
      try {
        return await work();
      } finally {
        await this.#docker.json("POST", `/containers/${container}/unpause`);
      }
    });
  }

  /**
   * Ends each process of the agent. One `kill` of the kernel reaches all processes of the user at the same time, also a
   * fork that is in progress. But the agent can stop the program that calls it, so only the count is the proof.
   */
  async #endAll(box: Box): Promise<void> {
    const container = box.agent;
    if (container === undefined || box.ended !== false) return;
    try {
      for (let n = 0; n < 3; n++) {
        await runInContainer(this.#docker, {
          container, command: ["sh", "-c", "kill -9 -1"], folder: "/", timeout_ms: 2000, max_output_bytes: 0, start: (work) => this.#exclusive(box, work), interrupted: new Promise(() => undefined), isPaused: () => false,
        });
        if ((await this.#agentThreads(box, container)) === 0) return;
      }
      // One stayed, for example because it makes new processes faster than they end. The meter ends too.
      const meter = box.meter;
      box.meter = undefined;
      meter?.destroy();
      await this.#kill(container);
      await this.#prepare(box);
      await this.#docker.json("POST", `/containers/${container}/start`);
      box.ooms = 0;
      await this.#measure(box);
    } catch (e) {
      await this.#lose(box, `the processes did not end: ${String(e)}`);
    }
  }

  async endProcesses(containerId: string): Promise<SandboxResult<object>> {
    const box = this.#boxes.get(containerId);
    if (box === undefined) return no("unknown-container");
    return this.#serial(box, async () => {
      if (box.ended === false) await this.#endAll(box);
      return this.#isEnded(box) ? no("stopped") : OK;
    });
  }
  #isEnded(box: Box): boolean {
    return box.ended !== false;
  }

  // The network and the questions.

  async setNetwork(containerId: string, hosts: readonly string[]): Promise<SandboxResult<object>> {
    const box = this.#boxes.get(containerId);
    if (box === undefined) return no("unknown-container");
    const work = box.network.then(async () => {
      if (box.ended !== false) return no("stopped");
      if (hosts.some((h) => !box.hosts.includes(h))) return no("larger-network");
      box.hosts = [...hosts];
      // A start that operates now can have the old list, so the new one goes to the sidecar after it.
      await box.starting?.catch(() => undefined);
      const { sidecar, external, link } = box;
      if (sidecar === undefined || external === undefined) return OK;
      // A sidecar that does not confirm can still have the old list. With no sidecar, there is no way out.
      if (link === undefined || link.closed || !(await link.setHosts(hosts))) await this.#kill(sidecar);
      if (hosts.length === 0) {
        try {
          await this.#docker.json("POST", `/networks/${external}/disconnect`, { body: { Container: sidecar, Force: true } });
          box.external = undefined;
        } catch (e) {
          if (!hasStatus(e, 404, 409)) await this.#kill(sidecar);
        }
      }
      return OK;
    });
    box.network = work.catch(() => undefined);
    return work;
  }

  /** Who gets the questions of `harness ask` in this container. Call it before the first command. */
  onQuestion(containerId: string, ask: Ask): void {
    const box = this.#boxes.get(containerId);
    if (box !== undefined) box.ask = ask;
  }

  /** Starts the container before the first command, so that an error comes here. */
  async start(containerId: string, signal: AbortSignal): Promise<SandboxResult<object>> {
    const box = this.#boxes.get(containerId);
    if (box === undefined) return no("unknown-container");
    return this.#serial(box, async () => {
      if (box.ended !== false) return no("stopped");
      if (signal.aborted) return no("aborted");
      const refusal = await this.#started(box);
      return refusal ?? (isAborted(signal) ? no("aborted") : OK);
    });
  }

  // The end.

  /** Returns after the last process ended. */
  async #kill(container: string): Promise<void> {
    try {
      await this.#docker.json("POST", `/containers/${container}/kill`);
    } catch (e) {
      // 409: it does not operate.
      if (!hasStatus(e, 404, 409)) throw e;
    }
    for (let n = 0; n < 600; n++) {
      if ((await this.#inspect(container))?.State.Running !== true) return;
      await sleep(50);
    }
    throw new Error("the container did not stop");
  }

  async #finish(box: Box): Promise<void> {
    box.ended = "stopped";
    box.end();
    // Nothing of this process makes an object after this. Each command ends now, because `end` interrupts it.
    await Promise.all([box.starting?.catch(() => undefined), box.queue, box.network]);
    box.meter?.destroy();
    box.link?.close();
  }

  async stop(containerId: string): Promise<SandboxResult<object>> {
    const box = this.#boxes.get(containerId);
    if (box !== undefined) await this.#finish(box);
    // By label, so that this also operates for a container of a process that crashed.
    const all = await this.#find([LABEL.sandbox, containerId]);
    if (all.length === 0 && (await this.#findOther("networks", [LABEL.sandbox, containerId])).length === 0) return no("unknown-container");
    await Promise.all(all.filter((c) => c.Labels[LABEL.role] !== "keeper").map((c) => this.#kill(c.Id)));
    return OK;
  }

  async copyOut(containerId: string, signal: AbortSignal): Promise<SandboxResult<WorkspaceCopy>> {
    const box = this.#boxes.get(containerId);
    if (box === undefined) return no("unknown-container");
    if (box.ended !== "stopped") return no("not-stopped");
    if (signal.aborted) return no("aborted");
    if (!box.filled) await this.#fillTree(box, noFiles(), signal, () => undefined);
    let layout: Extract<Layout, { ok: true }>;
    try {
      // For a container with no command, the lists are not known yet. After a start they stay as they were.
      layout = box.starting !== undefined && box.layout !== undefined ? box.layout : await this.#prepare(box);
    } catch (e) {
      if (e instanceof Refusal) return no(e.reason);
      throw e;
    }
    return { ok: true, archive: this.#archive(box, layout.masked, signal), placeholder_paths: layout.places.map((p) => p.path), masked_paths: layout.masked };
  }

  /**
   * The content of the volume. Each reading makes a container that never starts, so it also operates after the removal
   * of the container of the run. It is an error if a next container of the run can change the files at the same time.
   */
  #archive(box: Box, masked: readonly string[], signal: AbortSignal): Archive {
    const { spec, volume } = box;
    const make = async (): Promise<string> => {
      const keepers = await this.#find([LABEL.run, spec.run_id], [LABEL.purpose, spec.purpose], [LABEL.role, "keeper"]);
      if (keepers.some((k) => k.Labels[LABEL.sandbox] !== box.id)) throw new Error("a different container of the run operates now, so its files can change");
      // Docker would make a new and empty volume in the place of one that was removed.
      if (!(await this.#findOther("volumes", [LABEL.run, spec.run_id])).some((v) => v.name === volume)) throw new Error("the volume of the run was removed");
      const labels = this.#labels(spec.run_id, spec.purpose, { [LABEL.role]: "reader", [LABEL.reads]: box.id });
      const body = readerContainer(await this.#image(this.#options.sidecar_image), volume, labels);
      return (await this.#docker.json<{ Id: string }>("POST", "/containers/create", { body })).Id;
    };
    const limits = { bytes: spec.limits.disk_mb * 1024 * 1024, wait_ms: ARCHIVE_MS, volume };
    const docker = this.#docker, socketsOf = (reader: string) => this.#sockets(reader);
    const read = async function* (): AsyncGenerator<ArchiveEntry> {
      const reader = await make();
      try {
        const open = async (path: string) => {
          const r = await docker.open("GET", `/containers/${reader}/archive`, { query: { path: `${VOLUME_PLACE}/${path}` }, signal });
          // From here, `readWorkspace` has the time limit. It does not count the time of the consumer.
          r.socket.setTimeout(0);
          return r as AsyncIterable<Buffer> & { destroy: () => unknown };
        };
        const { sockets, names } = await socketsOf(reader);
        yield* readWorkspace(open, masked, sockets, { ...limits, names });
      } finally {
        await docker.delete(`/containers/${reader}`, { force: true, v: true });
      }
    };
    return { [Symbol.asyncIterator]: read };
  }

  /** The sockets, and the number of all other names. The archive of Docker has no socket. */
  async #sockets(reader: string): Promise<{ sockets: ArchiveEntry[]; names: number }> {
    const socket = await this.#docker.hijack(`/containers/${reader}/attach`, { query: { stream: true, stdout: true } });
    const parts: Buffer[] = [];
    const streams = new Demultiplexer((_s, part) => parts.push(part));
    socket.on("data", (b) => { streams.add(b); });
    const ended = new Promise((done) => socket.on("close", done).on("end", done).on("error", done));
    await this.#docker.json("POST", `/containers/${reader}/start`);
    const { StatusCode } = await this.#docker.json<{ StatusCode: number }>("POST", `/containers/${reader}/wait`);
    await new Patience(REST_MS).wait(ended);
    socket.destroy();
    if (StatusCode !== 0) throw new Error("the list of the files is not complete");
    const names = Buffer.concat(parts).toString("utf8").split("\0").slice(0, -1), sockets = names.filter((n) => n !== "");
    return {
      sockets: sockets.map((n) => ({ type: "refused", path: n.slice(`${VOLUME_PLACE}/${TREE}/`.length), reason: "special-file" })),
      names: names.length - sockets.length,
    };
  }

  async remove(containerId: string): Promise<void> {
    const box = this.#boxes.get(containerId);
    if (box !== undefined) await this.#finish(box);
    const own: [string, string] = [LABEL.sandbox, containerId], isKeeper = (c: Summary) => c.Labels[LABEL.role] === "keeper";
    const deleteContainer = (c: Summary) => this.#docker.delete(`/containers/${c.Id}`, { force: true, v: true });
    /** Everything but the keeper. Gives the number of objects that existed. */
    const sweep = async (): Promise<number> => {
      // A reader of this process can still operate. The one of a process that crashed holds the volume.
      const readers = box === undefined ? await this.#find([LABEL.reads, containerId]) : [];
      const containers = [...(await this.#find(own)).filter((c) => !isKeeper(c)), ...readers];
      await Promise.all(containers.map(deleteContainer));
      const networks = await this.#findOther("networks", own);
      await Promise.all(networks.map((n) => this.#docker.delete(`/networks/${n.name}`)));
      return containers.length + networks.length;
    };
    const found = await sweep(), keepers = (await this.#find(own)).filter(isKeeper);
    // This process waited for each of its requests. A different process that crashed did not, so Docker can still make a
    // network or a container for it. The keeper stays until then, so a crash of this recovery loses nothing.
    if (box === undefined && found + keepers.length > 0) await this.#settle(sweep);
    // The keeper is last: while it exists, `list` shows the container.
    await Promise.all(keepers.map(deleteContainer));
    await Promise.all((await this.#findOther("volumes", own)).map((v) => this.#docker.delete(`/volumes/${v.name}`)));
    this.#boxes.delete(containerId);
  }

  async #settle(sweep: () => Promise<number>): Promise<void> {
    const start = performance.now();
    for (let last = start; performance.now() - last < QUIET_MS;) {
      await sleep(250);
      if ((await sweep()) > 0) last = performance.now();
      if (performance.now() - start > SETTLE_MS) throw new Error("Docker makes new objects for a container that was removed");
    }
  }

  /**
   * By each object and not only by the keeper: a request that Docker still executes when the harness crashes can make a
   * network or a container after a recovery removed the keeper.
   */
  async list(): Promise<readonly ContainerInfo[]> {
    const [containers, networks] = await Promise.all([this.#find(), this.#findOther("networks")]);
    const found = new Map<string, ContainerInfo>();
    for (const l of [...containers.map((c) => c.Labels), ...networks.map((n) => n.labels)]) {
      const container_id = l[LABEL.sandbox];
      // A reader belongs to a run and not to a container. `removeVolumes` removes it.
      if (container_id === undefined) continue;
      found.set(container_id, { container_id, run_id: l[LABEL.run] ?? "", purpose: l[LABEL.purpose] === "verification" ? "verification" : "implementation", image: l[LABEL.image] ?? "" });
    }
    return [...found.values()];
  }

  async listVolumes(): Promise<readonly string[]> {
    return [...new Set((await this.#findOther("volumes")).map((v) => v.labels[LABEL.run] ?? ""))];
  }

  async removeVolumes(runId: string): Promise<SandboxResult<object>> {
    const containers = await this.#find([LABEL.run, runId]);
    if (containers.some((c) => c.Labels[LABEL.role] !== "reader")) return no("volume-in-use");
    // Only a crash leaves a reader.
    await Promise.all(containers.map((c) => this.#docker.delete(`/containers/${c.Id}`, { force: true, v: true })));
    await Promise.all((await this.#findOther("volumes", [LABEL.run, runId])).map((v) => this.#docker.delete(`/volumes/${v.name}`)));
    return OK;
  }
}
