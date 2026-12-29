// @req RUN-5, SBX-6
import {
  type Action, type CommandResultText, type GateDecision, type PathResolution, type Phase, type RunContext, type ToolResult, ROOT_FOLDER, actionDigest, baseClass, hashData,
} from "@harness/contracts";
import { startOf } from "./cut.ts";
import type { Marks } from "./marks.ts";
import type { CallResult, ToolCall, ToolDefinition } from "./messages.ts";

interface Field { readonly type: "string" | "integer"; readonly description: string; readonly optional?: true; readonly can_be_empty?: true }
interface Tool { readonly description: string; readonly fields: Readonly<Record<string, Field>> }

const path: Field = { type: "string", description: "The path from the root of the repository, for example src/index.ts." };
const TOOLS = {
  read: {
    description: "Reads a text file, or lists the names in a folder. The path \".\" is the root of the repository. The sandbox can add empty files and folders for CI systems there, so read such a file before you conclude that the repository uses it.",
    fields: {
      path,
      first_line: { type: "integer", description: "The first line to read. The first line of a file is 1.", optional: true },
      max_lines: { type: "integer", description: "The maximum number of lines.", optional: true },
    },
  },
  write: { description: "Writes a full file. It replaces an existing file.", fields: { path, content: { type: "string", description: "The full contents.", can_be_empty: true } } },
  edit: {
    description: "Replaces one text in a file. The text must occur exactly one time.",
    fields: {
      path,
      old_text: { type: "string", description: "The exact text to replace, with its spaces and line ends." },
      new_text: { type: "string", description: "The new text.", can_be_empty: true },
    },
  },
  bash: { description: "Does a shell command in the root of the repository. It has a time limit, and its background processes end with it.", fields: { command: { type: "string", description: "The command." } } },
} as const satisfies Record<string, Tool>;
type ToolName = keyof typeof TOOLS;

/** In `planning`, only `read`: `shell.exec` has the class write (POL-20). */
const isAvailable = (name: string, phase: Phase): name is ToolName => Object.hasOwn(TOOLS, name) && (phase !== "planning" || name === "read");

export function toolsOf(phase: Phase): ToolDefinition[] {
  return Object.entries<Tool>(TOOLS).filter(([name]) => isAvailable(name, phase)).map(([name, { description, fields }]) => ({
    name, description,
    schema: {
      type: "object", properties: Object.fromEntries(Object.entries(fields).map(([n, f]) => [n, { type: f.type, description: f.description }])),
      required: Object.entries(fields).filter(([, f]) => f.optional === undefined).map(([n]) => n), additionalProperties: false,
    },
  }));
}

/** For the configuration identity (EVAL-9). A change of a description changes the version. */
export const TOOL_VERSIONS: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(TOOLS).map(([name, tool]) => [name, hashData(tool)]));

type Input = Readonly<Record<string, string | number>>;
/** The provider does not guarantee the schema, so the loop examines each field itself. */
function inputErrors(fields: Readonly<Record<string, Field>>, input: Readonly<Record<string, unknown>>): string[] {
  const unknown = Object.keys(input).filter((n) => !Object.hasOwn(fields, n)).map((n) => `the field ${JSON.stringify(startOf(n, 50).toWellFormed())} is not known`);
  return [...unknown, ...Object.entries(fields).flatMap(([name, f]) => {
    const v = Object.hasOwn(input, name) ? input[name] : undefined;
    if (v === undefined) return f.optional === undefined ? [`the field ${name} is necessary`] : [];
    if (f.type === "integer") return Number.isSafeInteger(v) && (v as number) > 0 ? [] : [`the field ${name} must be a positive integer`];
    if (typeof v !== "string" || !v.isWellFormed()) return [`the field ${name} must be a correct text`];
    return v === "" && f.can_be_empty === undefined ? [`the field ${name} is empty`] : [];
  })];
}

/**
 * Only the text of the path. Links are not examined here: the runtime resolves the path again for its decision, and the
 * tool refuses a link in it. The gate and the tool get the same text. Only a read can name the root of the repository.
 */
function pathOf(asked: string, workspace: string, reads: boolean): { target: string; resolution: PathResolution } {
  const inside = `${asked}/`.startsWith(`${workspace}/`) ? asked.slice(workspace.length + 1) : asked;
  if (inside.startsWith("/")) return { target: asked, resolution: { status: "resolved", location: "outside" } };
  const parts = inside.split("/").filter((p) => p !== "" && p !== ".");
  // With a link, `a/..` can be a different folder.
  if (parts.includes("..")) return { target: asked, resolution: { status: "unresolved", reason: "ambiguous" } };
  if ((parts.length === 0 && !reads) || /[\\\0]/.test(inside)) return { target: asked, resolution: { status: "unresolved", reason: "error" } };
  const target = parts.join("/") || ROOT_FOLDER;
  return { target, resolution: { status: "resolved", location: "worktree", path: target } };
}

/** A tool did not end after its time limit or a stop. It can operate now, so the session cannot continue. */
export class ToolStillOperates extends Error {
  override readonly name = "ToolStillOperates";
}

/** Ends when the signal stops, also if the operation does not end. */
export function untilStop<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((done, fail) => {
    const stop = () => { fail(signal.reason as Error); };
    if (signal.aborted) stop();
    signal.addEventListener("abort", stop, { once: true });
    operation.then(done, fail).finally(() => { signal.removeEventListener("abort", stop); });
  });
}

/** The time for a tool to end after its own limit. */
export const GRACE_MS = 10_000;

export interface ToolRunner {
  readonly context: RunContext;
  readonly marks: Marks;
  readonly signal: AbortSignal;
  readonly emit: (event: { type: "action"; digest: string; result: "completed" | "failed"; duration_ms: number }) => void;
  readonly grace_ms?: number;
}

const MAX_RESULT = 60_000;
type Result = ToolResult | CommandResultText;

/** Waits for the end of the tool, also after a stop: only then it is known that it does not operate. */
async function operate({ context, signal, grace_ms = GRACE_MS }: ToolRunner, name: ToolName, input: Input, target: string): Promise<Result> {
  const limit = context.policy.limits.tool_seconds * 1000;
  const late = new AbortController();
  const both = AbortSignal.any([signal, late.signal]);
  const { tools } = context, text = (n: string) => String(input[n]);
  const start = (): Promise<Result> => {
    switch (name) {
      case "read": {
        const { first_line, max_lines } = input;
        return tools.read({ path: target, ...(typeof first_line === "number" ? { first_line } : {}), ...(typeof max_lines === "number" ? { max_lines } : {}) }, both);
      }
      case "write": return tools.write({ path: target, content: text("content") }, both);
      case "edit": return tools.edit({ path: target, old_text: text("old_text"), new_text: text("new_text") }, both);
      case "bash": return tools.bash({ command: target, timeout_ms: limit }, both);
    }
  };
  const timers: NodeJS.Timeout[] = [];
  // `bash` applies its limit itself, and then it needs time to end its processes.
  timers.push(setTimeout(() => { late.abort(new Error("the tool did not end in its time limit")); }, limit + (name === "bash" ? grace_ms : 0)));
  try {
    return await Promise.race([start(), new Promise<never>((_, fail) => {
      const stopped = () => { timers.push(setTimeout(() => { fail(new ToolStillOperates("a tool did not end after its stop, so its result is not known")); }, grace_ms)); };
      if (both.aborted) stopped();
      else both.addEventListener("abort", stopped, { once: true });
    })]);
  } finally {
    for (const t of timers) clearTimeout(t);
  }
}

function describe(name: ToolName, r: Result): { ok: boolean; line: string } {
  const cut = r.ok && r.truncated ? " The text is not complete." : "";
  if (!r.ok) return { ok: false, line: `${name} was refused: ${r.reason}.` };
  if (!("end" in r)) return { ok: true, line: `${name} is complete.${cut}` };
  if (r.end === "exited" && r.exit_code !== undefined) return { ok: r.exit_code === 0, line: `The command ended with the exit code ${r.exit_code}.${cut}` };
  return { ok: false, line: `The command did not end normally: ${r.end}.${cut}` };
}

/**
 * One call. It asks the gate, and only `allow` starts the tool. The loop never operates on a path outside of the
 * worktree, also if the gate permits it. An error comes back to the model as a result. A stop throws.
 */
export async function runCall(runner: ToolRunner, call: ToolCall): Promise<CallResult> {
  const { context, marks, signal, emit } = runner;
  const refused = (line: string): CallResult => ({ id: call.id, ok: false, text: line });
  signal.throwIfAborted();
  if (!isAvailable(call.name, context.phase)) return refused(`This tool is not available in the phase ${context.phase}. Available: ${toolsOf(context.phase).map((t) => t.name).join(", ")}.`);
  if ("invalid" in call) return refused("The arguments are not one correct JSON object, so the tool did not start. Send the call again.");
  const errors = inputErrors(TOOLS[call.name].fields, call.input);
  if (errors.length > 0) return refused(`The arguments are not correct, so the tool did not start: ${errors.slice(0, 5).join("; ")}.`);
  const input = call.input as Input;
  const kind = call.name === "bash" ? "shell.exec" : call.name === "read" ? "fs.read" : "fs.write";
  const place = call.name === "bash" ? { target: String(input["command"]) } : pathOf(String(input["path"]), context.workspace, kind === "fs.read");
  const { target } = place;
  const digest = actionDigest(kind, target, { tool: call.name, ...input, ...("resolution" in place ? { path: target } : {}) });
  const action: Action = { kind, class: baseClass(kind), target, digest, ...("resolution" in place ? { resolution: place.resolution } : {}) };
  let decision: GateDecision;
  try {
    // The wait for a person is here. It does not count for the time limit of the tool.
    decision = await untilStop(context.gate(action), signal);
  } catch {
    signal.throwIfAborted();
    emit({ type: "action", digest, result: "failed", duration_ms: 0 });
    return refused("There is no decision for this action, so it did not start.");
  }
  signal.throwIfAborted();
  const inWorktree = !("resolution" in place) || (place.resolution.status === "resolved" && place.resolution.location === "worktree");
  if (decision.decision !== "allow" || !inWorktree) {
    emit({ type: "action", digest, result: "failed", duration_ms: 0 });
    return refused(decision.decision !== "allow" ? `The action is not permitted. Rule: ${decision.rule_id}. Do not try to get the same effect in a different way.` : "The path is not in the repository, or it has a part that is not permitted. Use a path from the root of the repository, with no `..`.");
  }
  const began = performance.now();
  const end = (result: "completed" | "failed") => { emit({ type: "action", digest, result, duration_ms: Math.round(performance.now() - began) }); };
  let r: Result;
  try {
    r = await operate(runner, call.name, input, target);
  } catch (e) {
    end("failed");
    if (e instanceof ToolStillOperates) throw e;
    signal.throwIfAborted();
    return refused("The tool had an error, and its result is not known. Examine the condition of the files before you continue.");
  }
  const { ok, line } = describe(call.name, r);
  // A command with an exit code operated. The action is complete, and the result tells the code.
  end(r.ok && (!("end" in r) || r.end === "exited") ? "completed" : "failed");
  signal.throwIfAborted();
  const cut = r.text.length > MAX_RESULT ? " The harness removed the end of the text." : "";
  return { id: call.id, ok, text: `${line}${cut}\n${marks.data(call.name === "bash" ? "a command" : `${call.name} ${target}`, startOf(r.text, MAX_RESULT))}` };
}
