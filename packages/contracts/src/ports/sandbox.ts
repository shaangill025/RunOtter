// @req SBX-1, SBX-2, SBX-3, SBX-4, SBX-7, POL-5, POL-22, VER-1, VER-12, RUN-13
import { z } from "zod";
import type { Sha256 } from "../formats/canonical.ts";
import { isGitServiceHost, isHostName } from "../formats/hosts.ts";
import { PROTECTED_PATHS } from "../formats/paths.ts";
import { zCommit, zId, zPathPattern, zPositive, zRepoPath } from "../schemas/common.ts";
import type { CommandEnd } from "../schemas/events.ts";
import { zImage } from "../schemas/policy.ts";
import type { Archive, WorkspaceCopy } from "./archive.ts";

/** The path of the worktree in each container. */
export const SANDBOX_WORKSPACE = "/workspace";
export const SANDBOX_VERIFY = "/verify";

const zHost = z.string().refine((h) => isHostName(h) && !isGitServiceHost(h), "a full host name that is not a Git service is necessary");

export const zSandboxSpec = z
  .strictObject({
    run_id: zId,
    /** A run has a maximum of one active container for each purpose. */
    purpose: z.enum(["implementation", "verification"]),
    /** Only for a verification: the container belongs to this commit, and its volume is always new (VER-1). */
    candidate_sha: zCommit.optional(),
    image: zImage,
    /** `false`: the agent can change no file (RUN-3). */
    writable: z.boolean(),
    read_only_paths: z.array(zPathPattern),
    /** The container sees an empty file or folder (POL-22). */
    masked_paths: z.array(zRepoPath),
    /** Hosts that the proxy permits. Empty: no network. There is no default, so the caller must decide. */
    hosts: z.array(zHost),
    limits: z.strictObject({ cpus: zPositive, memory_mb: zPositive, processes: zPositive, disk_mb: zPositive, seconds: zPositive }),
  })
  .refine((s) => PROTECTED_PATHS.every((p) => s.read_only_paths.includes(p)), "a protected path is not read-only")
  .refine((s) => (s.candidate_sha !== undefined) === (s.purpose === "verification"), "exactly a verification names its commit");
export type SandboxSpec = z.infer<typeof zSandboxSpec>;
export type SandboxPurpose = SandboxSpec["purpose"];

export interface ExecRequest {
  readonly command: readonly [string, ...string[]];
  /** Content of a file goes here and not in an argument. */
  readonly stdin?: Uint8Array;
  readonly timeout_ms: number;
  /** For each stream. The rest is dropped, and `truncated` shows it. */
  readonly max_output_bytes: number;
}

/** Each value comes from outside the container (VER-12). */
export interface ExecResult {
  readonly end: CommandEnd;
  /** Only if `end` is `exited`. */
  readonly exit_code?: number;
  readonly started_at: string;
  readonly duration_ms: number;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
  readonly truncated: boolean;
  /** Of `stdout` and then `stderr`, as they are here. */
  readonly output_hash: Sha256;
}

export type SandboxRefusal =
  | "invalid"
  | "run-has-container"
  | "unknown-container"
  | "link-in-path" // a protected or masked path, or a folder above it, is a link (SBX-2)
  | "already-started" // copyIn is only possible before the first command
  | "volume-has-content" // the volume of an earlier session has the files already
  | "not-stopped" // copyOut is only possible after the stop
  | "stopped"
  | "larger-network" // a host is not in the list of now
  | "volume-in-use"
  | "aborted"; // the signal stopped the operation. It has no result

export type SandboxResult<T> = ({ readonly ok: true } & T) | { readonly ok: false; readonly reason: SandboxRefusal };

export interface ContainerInfo {
  readonly container_id: string;
  readonly run_id: string;
  readonly purpose: SandboxPurpose;
  readonly image: string;
}

export interface SandboxPort {
  /** `volume`: the implementation volume of the run stays for a repair and a recovery. `new`: it needs `copyIn`. */
  create(spec: SandboxSpec, signal: AbortSignal): Promise<SandboxResult<{ container_id: string; volume: "new" | "existing" }>>;
  /**
   * Stores a link as a link, and never follows it. `verify`: the verify scripts of the target commit go to
   * `SANDBOX_VERIFY`, outside the worktree and read-only, so no link of the candidate can change their place. Only for
   * a verification.
   */
  copyIn(containerId: string, files: Archive, signal: AbortSignal, place?: "worktree" | "verify"): Promise<SandboxResult<object>>;
  exec(containerId: string, request: ExecRequest, signal: AbortSignal): Promise<SandboxResult<{ result: ExecResult }>>;
  /** Replaces the list of hosts with an equal or smaller one. A connection to a removed host closes. */
  setNetwork(containerId: string, hosts: readonly string[]): Promise<SandboxResult<object>>;
  /** Ends all processes of the agent user. If one stays, the container starts again. */
  endProcesses(containerId: string): Promise<SandboxResult<object>>;
  /** Stops the full container. After it, no process can write to the volume. It can be repeated. */
  stop(containerId: string): Promise<SandboxResult<object>>;
  copyOut(containerId: string, signal: AbortSignal): Promise<SandboxResult<WorkspaceCopy>>;
  /** Stops and removes. The implementation volume stays. Also satisfactory if the container does not exist. */
  remove(containerId: string): Promise<void>;
  /** Only the containers of this installation, also from before a crash. */
  list(): Promise<readonly ContainerInfo[]>;
  /** The runs that have a volume. */
  listVolumes(): Promise<readonly string[]>;
  /** Removes all volumes of the run. Also satisfactory if there is none. */
  removeVolumes(runId: string): Promise<SandboxResult<object>>;
}
