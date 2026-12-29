// @req RUN-5, RUN-3, POL-22, SBX-6
// This program operates in the container with the rights of the agent. It gives no permission: the container has the limits.
import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, renameSync, unlinkSync, writeFileSync } from "node:fs";

const { O_RDONLY, O_NOFOLLOW, O_DIRECTORY, O_NONBLOCK, O_WRONLY, O_CREAT, O_EXCL } = constants;
export const MAX_READ_BYTES = 262_144;
const MAX_EDIT_BYTES = 10_000_000;

export type FileRequest =
  | { readonly op: "resolve"; readonly path: string }
  | { readonly op: "read"; readonly path: string; readonly first_line: number; readonly max_lines: number }
  | { readonly op: "write"; readonly path: string; readonly content: string }
  | { readonly op: "edit"; readonly path: string; readonly old_text: string; readonly new_text: string };
export type FileRefusal = "not-found" | "not-text" | "changed-path" | "no-match" | "more-than-one-match" | "read-only";
export type FileResponse =
  | { readonly ok: true; readonly text: string; readonly truncated: boolean }
  | { readonly ok: false; readonly reason: FileRefusal; readonly text: string }
  | { readonly status: "resolved"; readonly location: "worktree"; readonly path: string }
  | { readonly status: "resolved"; readonly location: "outside" }
  | { readonly status: "unresolved"; readonly reason: "not-found" | "loop" | "ambiguous" | "error" };

class Refused extends Error {
  readonly reason: FileRefusal;
  constructor(reason: FileRefusal, text: string = reason) {
    super(text);
    this.reason = reason;
  }
}
const codeOf = (e: unknown) => (e instanceof Error && "code" in e ? String(e.code) : "");
const inFolder = (folder: number, name: string) => `/proc/self/fd/${folder}/${name}`;

/**
 * Opens each part of the path in the folder that is open already. No part is a link, also if a different process changes
 * the path at the same time, because each name is looked up in an open folder and is not followed.
 */
function openParent<T>(root: string, path: string, make: boolean, use: (folder: number, name: string) => T): T {
  const parts = path.split("/"), name = parts.pop() ?? "";
  if ([...parts, name].some((p) => p === "" || p === "." || p === "..")) throw new Refused("changed-path");
  let folder = openSync(root, O_RDONLY | O_DIRECTORY);
  try {
    for (const part of parts) {
      let next: number;
      try {
        next = openFolder(folder, part);
      } catch (e) {
        if (!make || codeOf(e) !== "ENOENT") throw e;
        mkdirSync(inFolder(folder, part));
        next = openFolder(folder, part);
      }
      closeSync(folder);
      folder = next;
    }
    return use(folder, name);
  } finally {
    closeSync(folder);
  }
}
function openFolder(folder: number, name: string): number {
  try {
    return openSync(inFolder(folder, name), O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  } catch (e) {
    if (["ELOOP", "ENOTDIR"].includes(codeOf(e)) && isLink(folder, name)) throw new Refused("changed-path");
    throw e;
  }
}
const isLink = (folder: number, name: string) => lstatSync(inFolder(folder, name), { throwIfNoEntry: false })?.isSymbolicLink() === true;

function openFile(folder: number, name: string): number {
  try {
    return openSync(inFolder(folder, name), O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (e) {
    if (codeOf(e) === "ELOOP") throw new Refused("changed-path");
    throw e;
  }
}
function textOf(b: Buffer): string {
  if (b.includes(0)) throw new Refused("not-text");
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b);
  } catch {
    throw new Refused("not-text");
  }
}

/** The lines of a file, or the names in a folder. Memory has a limit, also for a very large file. */
function read(root: string, { path, first_line, max_lines }: Extract<FileRequest, { op: "read" }>): FileResponse {
  // The top folder has no name in a folder above it.
  if (path === ".") {
    const top = openSync(root, O_RDONLY | O_DIRECTORY);
    try {
      return names(top, first_line, max_lines);
    } finally {
      closeSync(top);
    }
  }
  return openParent(root, path, false, (folder, name) => {
    const fd = openFile(folder, name);
    try {
      const stat = fstatSync(fd);
      if (stat.isDirectory()) return names(fd, first_line, max_lines);
      if (!stat.isFile()) throw new Refused("not-found", "not a file");
      const lines: string[] = [];
      let line = 1, size = 0, truncated = false, rest = Buffer.alloc(0);
      const chunk = Buffer.alloc(65_536);
      const add = (b: Buffer): boolean => {
        if (line++ < first_line) return true;
        if (lines.length >= max_lines || size + b.length > MAX_READ_BYTES) {
          // A single line above the limit shows its start.
          if (lines.length === 0) lines.push(new TextDecoder().decode(b.subarray(0, MAX_READ_BYTES)));
          truncated = true;
          return false;
        }
        size += b.length + 1;
        lines.push(textOf(b));
        return true;
      };
      for (;;) {
        const n = readSync(fd, chunk, 0, chunk.length, null);
        if (chunk.subarray(0, n).includes(0)) throw new Refused("not-text");
        rest = Buffer.concat([rest, chunk.subarray(0, n)]);
        for (let end = rest.indexOf(10); end >= 0; end = rest.indexOf(10)) {
          if (!add(rest.subarray(0, end))) return { ok: true, text: lines.join("\n"), truncated };
          rest = rest.subarray(end + 1);
        }
        if (n === 0 || rest.length > MAX_READ_BYTES) {
          add(rest);
          return { ok: true, text: lines.join("\n"), truncated };
        }
      }
    } finally {
      closeSync(fd);
    }
  });
}
/** The names in an open folder. A folder has a `/` at the end. */
function names(folder: number, first: number, max: number): FileResponse {
  const lines = readdirSync(`/proc/self/fd/${folder}`, { withFileTypes: true }).map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).sort().slice(first - 1);
  const shown = lines.slice(0, max);
  return { ok: true, text: shown.join("\n"), truncated: shown.length < lines.length };
}

/** A new file, and then a rename. A stop between the two leaves the old content. */
function replace(folder: number, name: string, content: string, mode: number): void {
  const temporary = `.harness-write-${randomBytes(8).toString("hex")}`;
  const fd = openSync(inFolder(folder, temporary), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, mode);
  try {
    try {
      writeFileSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(inFolder(folder, temporary), inFolder(folder, name));
  } catch (e) {
    unlinkSync(inFolder(folder, temporary));
    throw e;
  }
}

function write(root: string, { path, content }: Extract<FileRequest, { op: "write" }>): FileResponse {
  return openParent(root, path, true, (folder, name) => {
    const before = lstatSync(inFolder(folder, name), { throwIfNoEntry: false });
    if (before?.isSymbolicLink() === true) throw new Refused("changed-path");
    if (before !== undefined && !before.isFile()) throw new Refused("not-found", "not a file");
    replace(folder, name, content, before === undefined ? 0o644 : before.mode & 0o777);
    return { ok: true, text: "written", truncated: false };
  });
}

function edit(root: string, { path, old_text, new_text }: Extract<FileRequest, { op: "edit" }>): FileResponse {
  return openParent(root, path, false, (folder, name) => {
    const fd = openFile(folder, name);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw new Refused("not-found", "not a file");
      if (stat.size > MAX_EDIT_BYTES) throw new Refused("not-text", "the file is too large for an edit");
      const parts = textOf(readFileSync(fd)).split(old_text);
      if (old_text === "" || parts.length < 2) throw new Refused("no-match");
      if (parts.length > 2) throw new Refused("more-than-one-match", `${parts.length - 1} matches`);
      replace(folder, name, parts.join(new_text), stat.mode & 0o777);
      return { ok: true, text: "changed", truncated: false };
    } finally {
      closeSync(fd);
    }
  });
}

/** Follows each link as the kernel does: `link/..` is the parent of the target. A part that is absent can only be at the end. */
export function resolvePath(root: string, asked: string): FileResponse {
  if (asked === "" || asked.includes("\0")) return { status: "unresolved", reason: "error" };
  const rest = asked.split("/");
  let at = asked.startsWith("/") ? [] : root.split("/").filter((p) => p !== "");
  let links = 0, absent = false;
  for (let part = rest.shift(); part !== undefined; part = rest.shift()) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (absent) return { status: "unresolved", reason: "not-found" };
      at.pop();
      continue;
    }
    at.push(part);
    if (absent) continue;
    let stat;
    try {
      stat = lstatSync(`/${at.join("/")}`, { throwIfNoEntry: false });
    } catch (e) {
      return { status: "unresolved", reason: codeOf(e) === "ENOTDIR" ? "not-found" : "error" };
    }
    if (stat === undefined) absent = true;
    else if (stat.isSymbolicLink()) {
      if (++links > 40) return { status: "unresolved", reason: "loop" };
      const target = readlinkSync(`/${at.join("/")}`);
      at = target.startsWith("/") ? [] : at.slice(0, -1);
      rest.unshift(...target.split("/"));
    } else if (!stat.isDirectory() && rest.some((p) => p !== "")) return { status: "unresolved", reason: "not-found" };
  }
  const real = `/${at.join("/")}`;
  if (real === root) return { status: "resolved", location: "worktree", path: "." };
  if (!real.startsWith(`${root}/`)) return { status: "resolved", location: "outside" };
  return { status: "resolved", location: "worktree", path: real.slice(root.length + 1) };
}

const READ_ONLY = ["EROFS", "EACCES", "EPERM", "EBUSY", "EXDEV"];

export function fileOperation(root: string, request: FileRequest): FileResponse {
  try {
    switch (request.op) {
      case "resolve": return resolvePath(root, request.path);
      case "read": return read(root, request);
      case "write": return write(root, request);
      case "edit": return edit(root, request);
    }
  } catch (e) {
    if (request.op === "resolve") return { status: "unresolved", reason: "error" };
    if (e instanceof Refused) return { ok: false, reason: e.reason, text: e.message };
    const code = codeOf(e);
    if (READ_ONLY.includes(code)) return { ok: false, reason: request.op === "read" ? "not-found" : "read-only", text: code };
    if (["ENOENT", "ENOTDIR", "EISDIR", "ENAMETOOLONG", "ENXIO"].includes(code)) return { ok: false, reason: "not-found", text: code };
    throw e;
  }
}
