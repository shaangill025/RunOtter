// @req RUN-5, RUN-3, RUN-12, RUN-23, SBX-1, SBX-2, SBX-3, SBX-8, POL-5, POL-17, POL-22
import {
  type OpenSession, type PathResolution, type SessionEnvironment, type SessionInput, type SessionQuestion, type SessionRefusal, type WorkspaceCopy,
  PROTECTED_PATHS, SANDBOX_WORKSPACE, effectiveNetwork, exclusionOf, zPathResolution,
} from "@harness/contracts";
import type { DockerSandbox } from "./docker/driver.ts";
import { parentsOf } from "./docker/layout.ts";
import type { Reply } from "./sidecar/questions.ts";
import { SandboxTools } from "./tools.ts";

const isExcluded = (path: string) => exclusionOf({ status: "resolved", location: "worktree", path }, false) !== undefined;

/**
 * The path that a mask must hide for this file, or undefined (POL-22). It is the highest folder of which each file is
 * excluded, for example `.harness/tasks`. A folder with a name such as `config.env` is not one: only its name matches.
 */
export function maskFor(path: string, findings: ReadonlySet<string>): string | undefined {
  const folder = parentsOf(path).find((p) => isExcluded(p) && isExcluded(`${p}/_`));
  return folder ?? (isExcluded(path) || findings.has(path) ? path : undefined);
}

/** The questions of one session. They wait here until the runtime reads them. */
class Questions implements AsyncIterable<SessionQuestion> {
  readonly #waiting: SessionQuestion[] = [];
  readonly #open = new Set<(r: Reply) => void>();
  #left: number;
  #ended = false;
  #wake: () => void = () => undefined;

  constructor(limit: number) {
    this.#left = limit;
  }

  /** `undefined`: above the limit of the policy, so the question is refused. */
  add(text: string, blocking: boolean): Promise<Reply> | undefined {
    if (this.#ended || this.#left <= 0) return undefined;
    this.#left--;
    return new Promise<Reply>((done) => {
      const finish = (r: Reply) => { this.#open.delete(finish); done(r); };
      this.#open.add(finish);
      this.#waiting.push({ text, blocking, answer: (a) => { finish(a === undefined ? { type: "no-answer" } : { type: "answer", text: a }); } });
      this.#wake();
    });
  }

  end(): void {
    this.#ended = true;
    for (const finish of this.#open) finish({ type: "no-answer" });
    this.#wake();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SessionQuestion> {
    for (;;) {
      const q = this.#waiting.shift();
      if (q !== undefined) yield q;
      else if (this.#ended) return;
      else await new Promise<void>((r) => { this.#wake = r; });
    }
  }
}

export interface SandboxSessionsOptions {
  /** The cause of `unavailable`, for the log of the process. It can contain a path of the host. */
  readonly on_error?: (error: unknown) => void;
}

/** The container of one engine session, with the files, the masks, the network, and the limits of the policy snapshot. */
export class SandboxSessions implements SessionEnvironment {
  readonly #sandbox: DockerSandbox;
  readonly #options: SandboxSessionsOptions;

  constructor(sandbox: DockerSandbox, options: SandboxSessionsOptions = {}) {
    this.#sandbox = sandbox;
    this.#options = options;
  }

  async open(input: SessionInput, signal: AbortSignal): Promise<{ ok: true; session: OpenSession } | { ok: false; reason: SessionRefusal }> {
    let refusal: string | undefined;
    try {
      const r = await this.#open(input, signal);
      if (typeof r !== "string") return { ok: true, session: r };
      refusal = r;
    } catch (e) {
      this.#options.on_error?.(e);
    }
    const isKnown = refusal === "run-has-container" || refusal === "link-in-path" || refusal === "aborted";
    return { ok: false, reason: isKnown ? refusal as SessionRefusal : "unavailable" };
  }

  /** A text is the cause of a refusal. Then no container of this call stays. */
  async #open({ run, phase, worktree, policy, revocations, permitted_findings }: SessionInput, signal: AbortSignal): Promise<OpenSession | string> {
    const { image, ...limits } = policy.sandbox, sandbox = this.#sandbox;
    // The time in which a person thinks is not active time of the run, but the container operates.
    const minutes = policy.limits.active_minutes + policy.waits.decision_minutes + policy.limits.questions * policy.waits.question_minutes;
    const created = await sandbox.create({
      run_id: run.run_id, purpose: "implementation", image, writable: phase !== "planning", read_only_paths: [...PROTECTED_PATHS], masked_paths: [...permitted_findings],
      hosts: effectiveNetwork(policy.network, revocations).hosts, limits: { ...limits, seconds: minutes * 60 },
    }, signal);
    if (!created.ok) return created.reason;
    const { container_id: id, volume } = created;
    const questions = new Questions(policy.limits.questions);
    const undo = async () => {
      questions.end();
      await sandbox.remove(id);
      // Only the empty volume of this call. The work of an earlier session stays.
      if (volume === "new") await sandbox.removeVolumes(run.run_id);
    };
    try {
      if (volume === "new") {
        const findings = new Set(permitted_findings);
        const filled = await sandbox.fill(id, worktree, signal, { maskOf: (path) => maskFor(path, findings) });
        if (!filled.ok) { await undo(); return filled.reason; }
      }
      sandbox.onQuestion(id, (text, blocking) => questions.add(text, blocking));
      const started = await sandbox.start(id, signal);
      if (!started.ok) { await undo(); return started.reason; }
    } catch (e) {
      await undo();
      throw e;
    }

    const tools = new SandboxTools(sandbox, id);
    let closing: Promise<WorkspaceCopy> | undefined;
    const close = async (): Promise<WorkspaceCopy> => {
      tools.stop();
      questions.end();
      const stopped = await sandbox.stop(id);
      if (!stopped.ok) throw new Error(`the container of the session did not stop: ${stopped.reason}`);
      const copy = await sandbox.copyOut(id, new AbortController().signal);
      if (!copy.ok) throw new Error(`the files of the session are not available: ${copy.reason}`);
      await sandbox.remove(id);
      const { archive, placeholder_paths, masked_paths } = copy;
      return { archive, placeholder_paths, masked_paths };
    };
    return {
      volume, workspace: SANDBOX_WORKSPACE, tools, questions,
      resolve: async (path): Promise<PathResolution> => {
        const parsed = zPathResolution.safeParse(await tools.resolve(path));
        return parsed.success ? parsed.data : { status: "unresolved", reason: "error" };
      },
      setNetwork: async (hosts) => {
        const r = await sandbox.setNetwork(id, hosts);
        // A container that stopped has no network.
        return r.ok || r.reason !== "larger-network" ? { ok: true } : { ok: false, reason: "larger-network" };
      },
      close: () => {
        closing ??= close();
        // After an error, the caller can try again.
        closing.catch(() => { closing = undefined; });
        return closing;
      },
    };
  }
}
