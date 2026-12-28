// @req SBX-1, SBX-2, SBX-4, SBX-6, SBX-7, POL-16
import type { SandboxSpec } from "@harness/contracts";
import { PROXY_PORT, SIDECAR_HOST } from "../sidecar/questions.ts";
import { type Mount, TREE } from "./layout.ts";

/** The agent and its files. The first process of the container has a different user, so the agent cannot stop it. */
export const AGENT_UID = 1000;
const AGENT = `${AGENT_UID}:${AGENT_UID}`;
const MB = 1024 * 1024;
export const VOLUME_PLACE = "/volume";
/** For one process. It is also the most files that can be on the way in a socket, where no measurement sees them. */
const MAX_OPEN_FILES = 4096;

export const LABEL = {
  installation: "runotter.installation", run: "runotter.run", purpose: "runotter.purpose", sandbox: "runotter.sandbox", role: "runotter.role", image: "runotter.image",
  /** The container whose files a reader reads. It is a different label, because a reader can operate after the removal of this container. */
  reads: "runotter.reads",
} as const;
export type Labels = Readonly<Record<string, string>>;

/** What each container of the harness has, also the sidecar: no privilege, no file of the image that can change, and no log on the disk. */
const LOCKED = {
  ReadonlyRootfs: true, CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges:true"], Privileged: false, Init: true, IpcMode: "private", CgroupnsMode: "private",
  LogConfig: { Type: "none", Config: {} }, RestartPolicy: { Name: "no" },
};
const memory = (mb: number) => ({ Memory: mb * MB, MemorySwap: mb * MB });
const volume = (source: string, m: { target: string; read_only: boolean; path?: string }, labels: Labels = {}) => ({
  Type: "volume", Source: source, Target: m.target, ReadOnly: m.read_only,
  VolumeOptions: { NoCopy: true, Labels: labels, ...(m.path !== undefined && { Subpath: m.path }) },
});

export interface AgentInput {
  readonly spec: SandboxSpec;
  readonly image: string;
  readonly volume: string;
  readonly mounts: readonly Mount[];
  readonly labels: Labels;
  /** `undefined`: no network at all. */
  readonly network: string | undefined;
}

/** The container of the agent or of a verification. It mounts only parts of the volume: no folder of the host, no socket, and no variable. */
export function agentContainer({ spec, image, volume: source, mounts, labels, network }: AgentInput): object {
  const { limits } = spec, proxy = `http://${SIDECAR_HOST}:${PROXY_PORT}`;
  const env = ["HOME=/tmp", "TMPDIR=/tmp"];
  if (network !== undefined && spec.hosts.length > 0)
    env.push(...["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"].map((k) => `${k}=${proxy}`), `NO_PROXY=${SIDECAR_HOST}`, `no_proxy=${SIDECAR_HOST}`, "NODE_USE_ENV_PROXY=1");
  return {
    Image: image, User: "0:0", Hostname: "sandbox", WorkingDir: "/workspace", Env: env, Labels: labels, StopSignal: "SIGKILL",
    // The container stops itself at the time limit, also if the harness does not operate any more.
    Entrypoint: ["sleep"], Cmd: [String(limits.seconds)],
    HostConfig: {
      ...LOCKED, ...memory(limits.memory_mb), NanoCpus: limits.cpus * 1e9, PidsLimit: limits.processes, ShmSize: 64 * MB,
      NetworkMode: network ?? "none",
      Tmpfs: { "/tmp": `rw,nosuid,nodev,mode=1777,size=${Math.min(limits.disk_mb, 1024)}m` },
      // The volume has no limit of its own. One file cannot become larger than the limit before the harness measures it.
      Ulimits: [{ Name: "core", Soft: 0, Hard: 0 }, { Name: "fsize", Soft: limits.disk_mb * MB, Hard: limits.disk_mb * MB }, { Name: "nofile", Soft: MAX_OPEN_FILES, Hard: MAX_OPEN_FILES }],
      Mounts: mounts.map((m) => volume(source, { target: m.target, read_only: m.read_only, path: m.source })),
    },
  };
}

/** One command of the agent user, or a control command with the same user. */
export const agentExec = (command: readonly string[], stdin: boolean, folder: string): object => ({
  Cmd: command, User: AGENT, WorkingDir: folder, AttachStdin: stdin, AttachStdout: true, AttachStderr: true, Tty: false, Privileged: false,
});

/**
 * The keeper has the full volume. The harness gives files to it and reads files from it. Its name is the lock of the run.
 * It executes nothing: it does not start. It has no network and no program of the repository.
 */
export const keeperContainer = (image: string, source: string, labels: Labels, volumeLabels: Labels): object =>
  ownContainer(image, source, labels, volumeLabels, ["sleep", "infinity"]);

/** Free space that Docker must keep for all others. Below it, the container stops. */
export const MIN_FREE_BYTES = 1024 * MB;

/**
 * The meter gives one line each second: the size of the files by their length, the size by their blocks, the number of
 * names, and the free space of the disk. A hard link counts for each name, because the archive has its content each time.
 * A file that has no name uses space while a process has it open or mapped, so the meter sees the processes of the agent.
 * It reads each thread: after the end of the first thread, the folder of the process itself is empty, and a thread can
 * have its own list of open files.
 * It has a different user than the agent, which can see it and cannot stop it. It prints no text of the agent.
 */
export function meterContainer(image: string, source: string, labels: Labels, agent: string, seconds: number): object {
  const threads = "for t in /proc/[0-9]*/task/[0-9]*; do echo /proc/${t##*/}/fd /proc/${t##*/}/map_files; done";
  const open = "find -L $(threads) -mindepth 1 -maxdepth 1 -type f -links 0 -printf '%s %b %D %i\\n'";
  const add = "NF == 2 { s += $1; b += $2; n++ } NF == 4 && $3 == dev && !seen[$4]++ { s += $1; b += $2; n++ } END { printf \"%.0f %.0f %d %.0f\\n\", s, b * 512, n, free * unit }";
  const measure = `dev=$(stat -c %d ${VOLUME_PLACE}); end=$(($(date +%s)+${seconds}))
    threads() { ${threads}; }
    while [ "$(date +%s)" -lt "$end" ]; do
      set -- $(stat -f -c '%a %S' ${VOLUME_PLACE})
      { find ${VOLUME_PLACE} -printf '%s %b\\n'; ${open}; } 2>/dev/null | awk -v dev="$dev" -v free="$1" -v unit="$2" '${add}'
      sleep 1
    done`;
  return ownContainer(image, source, labels, {}, ["sh", "-c", measure], { PidMode: `container:${agent}`, CapAdd: ["DAC_READ_SEARCH", "SYS_PTRACE", "CHECKPOINT_RESTORE"] }, true);
}
/** The names of all sockets, each with a zero at its end. After it, the container is only a way to the files. */
export const readerContainer = (image: string, source: string, labels: Labels): object =>
  ownContainer(image, source, labels, labels, ["find", `${VOLUME_PLACE}/${TREE}`, "-type", "s", "-print0"]);

function ownContainer(image: string, source: string, labels: Labels, volumeLabels: Labels, command: readonly string[], more: object = {}, read_only = false): object {
  return {
    Image: image, User: "0:0", WorkingDir: "/", Labels: labels, StopSignal: "SIGKILL", Entrypoint: command.slice(0, 1), Cmd: command.slice(1),
    HostConfig: {
      ...LOCKED, ...memory(256), CapAdd: ["DAC_READ_SEARCH"], PidsLimit: 32, NetworkMode: "none", ...more,
      Mounts: [volume(source, { target: VOLUME_PLACE, read_only }, volumeLabels)],
    },
  };
}

/** The sidecar gets the hosts on its standard input. When the harness stops, this input ends and the sidecar stops. */
export function sidecarContainer(image: string, labels: Labels, internal: string, external: string | undefined): object {
  return {
    Image: image, User: AGENT, Hostname: SIDECAR_HOST, Labels: labels, StopSignal: "SIGKILL",
    OpenStdin: true, StdinOnce: true, AttachStdin: true, AttachStdout: true, AttachStderr: true,
    HostConfig: { ...LOCKED, ...memory(256), PidsLimit: 64, NanoCpus: 1e9, NetworkMode: external ?? internal },
    NetworkingConfig: { EndpointsConfig: { [internal]: { Aliases: [SIDECAR_HOST] }, ...(external !== undefined && { [external]: {} }) } },
  };
}

/** `isolated`: the network has no address of the host. `Internal` alone keeps one (DT-6). */
export const internalNetwork = (name: string, labels: Labels): object => ({
  Name: name, Driver: "bridge", Internal: true, EnableIPv6: false, Labels: labels, Options: { "com.docker.network.bridge.gateway_mode_ipv4": "isolated" },
});
export const externalNetwork = (name: string, labels: Labels): object => ({ Name: name, Driver: "bridge", EnableIPv6: false, Labels: labels });
