// @req RUN-5, SBX-4, SBX-6, POL-22
import { type CommandResultText, type ExecRequest, type ExecResult, type ToolPort, type ToolRefusal, type ToolResult, ROOT_FOLDER, zRepoPath } from "@harness/contracts";
import type { DockerSandbox, ExecOptions } from "./docker/driver.ts";
import { type FileRequest, type FileResponse, MAX_READ_BYTES } from "./inside/files.ts";

/** The place of the program in the image. The image of an organization must start from the image of the harness. */
const FILES_PROGRAM = "/opt/harness/runtime/images/sandbox/files.mjs";
const FILE_MS = 60_000, BASH_OUTPUT_BYTES = 65_536;

const refuse = (reason: ToolRefusal, text: string = reason) => ({ ok: false as const, reason, text });

/**
 * The four tools in the container (I6). Each operation has the rights of the agent, so the mounts apply to it. After
 * each command, no process of the agent stays, so nothing can change a path between a decision and an operation.
 */
export class SandboxTools implements ToolPort {
  readonly #sandbox: DockerSandbox;
  readonly #id: string;
  #stopped = false;

  constructor(sandbox: DockerSandbox, containerId: string) {
    this.#sandbox = sandbox;
    this.#id = containerId;
  }

  stop(): void {
    this.#stopped = true;
  }

  async #run(request: ExecRequest, signal: AbortSignal, options?: ExecOptions): Promise<ExecResult | undefined> {
    if (this.#stopped || signal.aborted) return undefined;
    const r = await this.#sandbox.execWith(this.#id, request, signal, options);
    return r.ok ? r.result : undefined;
  }

  /** `undefined`: the operation has no result that is known. */
  async #file(request: FileRequest, signal: AbortSignal): Promise<FileResponse | undefined> {
    // The operation is short. A stop in the middle could leave a part of a new file, so only a stop of the container ends it.
    if (signal.aborted) return undefined;
    const r = await this.#run({
      command: ["node", FILES_PROGRAM], stdin: new TextEncoder().encode(JSON.stringify(request)), timeout_ms: FILE_MS, max_output_bytes: 8 * MAX_READ_BYTES,
    }, new AbortController().signal, { folder: "/" });
    if (r?.end !== "exited" || r.exit_code !== 0 || r.truncated) return undefined;
    try {
      return JSON.parse(new TextDecoder().decode(r.stdout)) as FileResponse;
    } catch {
      return undefined;
    }
  }

  async #tool(request: FileRequest, signal: AbortSignal): Promise<ToolResult> {
    if (!zRepoPath.safeParse(request.path).success && !(request.op === "read" && request.path === ROOT_FOLDER)) return refuse("changed-path");
    const r = await this.#file(request, signal);
    return r !== undefined && "ok" in r ? r : refuse("stopped", "the operation has no result");
  }

  async resolve(path: string): Promise<FileResponse | undefined> {
    return this.#file({ op: "resolve", path }, new AbortController().signal);
  }

  read({ path, first_line = 1, max_lines = 2000 }: Parameters<ToolPort["read"]>[0], signal: AbortSignal): Promise<ToolResult> {
    return this.#tool({ op: "read", path, first_line: Math.max(1, first_line), max_lines: Math.max(1, max_lines) }, signal);
  }

  write({ path, content }: Parameters<ToolPort["write"]>[0], signal: AbortSignal): Promise<ToolResult> {
    return this.#tool({ op: "write", path, content }, signal);
  }

  edit({ path, old_text, new_text }: Parameters<ToolPort["edit"]>[0], signal: AbortSignal): Promise<ToolResult> {
    return this.#tool({ op: "edit", path, old_text, new_text }, signal);
  }

  async bash({ command, timeout_ms }: Parameters<ToolPort["bash"]>[0], signal: AbortSignal): Promise<CommandResultText> {
    // One stream, so the text has the order in which the program wrote it.
    const r = await this.#run({ command: ["bash", "-c", `exec 2>&1\n${command}`], timeout_ms, max_output_bytes: BASH_OUTPUT_BYTES }, signal, { end_processes: true });
    if (r === undefined) return refuse("stopped");
    return { ok: true, end: r.end, ...(r.exit_code !== undefined && { exit_code: r.exit_code }), text: new TextDecoder().decode(r.stdout), truncated: r.truncated };
  }
}
