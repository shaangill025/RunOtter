// @req SBX-1, RUN-23
import type { CommandEnd } from "../schemas/events.ts";

/** `text` is data for the model. It cannot change a rule (POL-6). */
export type ToolResult =
  | { readonly ok: true; readonly text: string; readonly truncated: boolean }
  | { readonly ok: false; readonly reason: ToolRefusal; readonly text: string };
export type ToolRefusal =
  | "not-found" | "not-text" | "changed-path" // the real path is not the path of the decision
  | "no-match" | "more-than-one-match" | "read-only" | "stopped";
export type CommandResultText = { readonly ok: true; readonly end: CommandEnd; readonly exit_code?: number; readonly text: string; readonly truncated: boolean } | Extract<ToolResult, { ok: false }>;

/**
 * The four tools in the container. They make no decision: the caller asks the gate first, and `path` is then the
 * real path that the gate examined (`OpenSession.resolve`). A tool refuses a link in it.
 */
export interface ToolPort {
  /** The lines of a file, or the names in a folder. Only this tool accepts `ROOT_FOLDER`. */
  read(input: { path: string; first_line?: number; max_lines?: number }, signal: AbortSignal): Promise<ToolResult>;
  /** Writes a new file and then renames it. */
  write(input: { path: string; content: string }, signal: AbortSignal): Promise<ToolResult>;
  /** Replaces one exact text. Refuses zero matches, and more than one. */
  edit(input: { path: string; old_text: string; new_text: string }, signal: AbortSignal): Promise<ToolResult>;
  bash(input: { command: string; timeout_ms: number }, signal: AbortSignal): Promise<CommandResultText>;
}

/** Asks the person (RUN-23). The wait does not count for the time limit of a tool. `undefined`: no person answered. */
export type AskPerson = (question: { text: string; blocking: boolean }, signal: AbortSignal) => Promise<{ readonly answer: string | undefined }>;
