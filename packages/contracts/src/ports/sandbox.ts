// @req SBX-1, SBX-2, SBX-3, SBX-4, SBX-7, POL-5
import { z } from "zod";
import { zId, zPathPattern, zPositive, zSha256, zText } from "../schemas/common.ts";

/** The paths that an agent must never write (POL-5). A policy can add paths, but cannot remove these. */
export const PROTECTED_PATHS: readonly string[] = [".harness/**", ".github/workflows/**"];

export const zSandboxSpec = z
  .strictObject({
    run_id: zId,
    image_digest: zSha256,
    /** The only folder of the host that the container can see. */
    workspace: zText,
    read_only_paths: z.array(zPathPattern),
    /** Hosts that the proxy permits. Empty: no network. There is no default, so the caller must decide. */
    network_allowlist: z.array(z.string().regex(/^[a-z0-9.-]+$/)),
    limits: z.strictObject({ cpus: zPositive, memory_mb: zPositive, processes: zPositive, seconds: zPositive }),
  })
  .refine((s) => PROTECTED_PATHS.every((p) => s.read_only_paths.includes(p)), "a protected path is not read-only");
export type SandboxSpec = z.infer<typeof zSandboxSpec>;

export interface ExecResult {
  exit_code: number | null; // null: the time limit stopped the command
  stdout: string;
  stderr: string;
  timed_out: boolean;
}

export type SandboxRefusal = "invalid" | "run-has-container" | "unknown-container";

export interface SandboxPort {
  create(spec: SandboxSpec): Promise<{ ok: true; container_id: string } | { ok: false; reason: SandboxRefusal }>;
  exec(containerId: string, command: readonly [string, ...string[]], timeoutMs: number): Promise<{ ok: true; result: ExecResult } | { ok: false; reason: SandboxRefusal }>;
  /** Also satisfactory if the container does not exist: a stop command must be repeatable. */
  remove(containerId: string): Promise<void>;
  list(): Promise<readonly { container_id: string; run_id: string; image_digest: string }[]>;
}
