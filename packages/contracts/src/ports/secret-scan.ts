// @req SEC-6
import type { Payload } from "../schemas/events.ts";
import type { SecretExceptions } from "../schemas/repo-files.ts";

export interface SecretScanInput {
  /** The folder with the files of `commit_sha`. The scanner executes nothing from it and reads no configuration of it. */
  readonly folder: string;
  readonly commit_sha: string;
  /** From the target commit, never from the examined commit. */
  readonly exceptions: SecretExceptions;
  /** `start`: the full worktree. `publication`: only the changed files of the candidate commit. */
  readonly target: { readonly phase: "start" } | { readonly phase: "publication"; readonly paths: readonly string[] };
}

export interface SecretScanPort {
  /** Always a result: `error` if the scan is not complete. It never contains the value of a secret. */
  scan(input: SecretScanInput, signal: AbortSignal): Promise<Payload<"secret.scan">>;
}
