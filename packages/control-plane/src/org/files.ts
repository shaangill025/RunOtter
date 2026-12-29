// @req ORG-7, SEC-1
import { randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { ConfigurationError } from "../errors.ts";
import { MAX_FILE_BYTES } from "../yaml.ts";

/** `secret`: nobody else can read it. `own`: nobody else can change it. */
export type Protection = "secret" | "own";

const hasCode = (e: unknown, ...codes: string[]) => e instanceof Error && "code" in e && codes.includes(String(e.code));

/** Windows has no owner number and no such mode. It is not verified there. */
export function assertProtected(what: string, s: { readonly uid: number; readonly mode: number }, protection: Protection, user = process.getuid?.()): void {
  if (user !== undefined && s.uid !== user) throw new ConfigurationError(`${what} belongs to a different user`);
  if (protection === "secret" && (s.mode & 0o077) !== 0) throw new ConfigurationError(`other users have a permission for ${what}. Remove it with chmod go-rwx`);
  if ((s.mode & 0o022) !== 0) throw new ConfigurationError(`other users can change ${what}. Remove this permission with chmod go-w`);
}

/** `false` if the folder is absent. Each other problem is an error. */
export function examineFolder(folder: string, protection: Protection): boolean {
  const s = lstatSync(folder, { throwIfNoEntry: false });
  if (s === undefined) return false;
  if (!s.isDirectory()) throw new ConfigurationError(`${folder} is not a folder. A link is not permitted`);
  assertProtected(folder, s, protection);
  return true;
}

/**
 * The text of a small normal file, or undefined if it is absent. All conditions are examined on the open file, so a change
 * of the name after them has no effect. A link is not followed, and a pipe does not stop the harness.
 */
export function readProtected(file: string, protection: Protection): string | undefined {
  let handle: number;
  try {
    handle = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    if (hasCode(e, "ENOENT")) return undefined;
    if (hasCode(e, "ELOOP", "EMLINK")) throw new ConfigurationError(`${file} is a link. This is not permitted`);
    throw new ConfigurationError(`the harness cannot open ${file}: ${e instanceof Error && "code" in e ? String(e.code) : "unknown error"}`);
  }
  try {
    const s = fstatSync(handle);
    if (!s.isFile()) throw new ConfigurationError(`${file} is not a normal file`);
    assertProtected(file, s, protection);
    if (s.size > MAX_FILE_BYTES) throw new ConfigurationError(`${file} is too large`);
    return readFileSync(handle, "utf8");
  } finally {
    closeSync(handle);
  }
}

/** Makes the folder with the mode 0700, if it is absent, and examines it. Two processes can do this at the same time. */
export function ensureFolder(folder: string, protection: Protection): void {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (!examineFolder(folder, protection)) throw new ConfigurationError(`${folder} was removed`);
}

const PART = /^\.part-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const OLD_MS = 3_600_000;

/**
 * Removes the incomplete files of a process that stopped more than one hour ago. A file of a process that operates now is newer.
 * If a computer sleeps for an hour during the command, that command gives an error and makes no file.
 */
export function removeOldParts(folder: string): void {
  for (const name of readdirSync(folder)) {
    const file = join(folder, name);
    if (!PART.test(name)) continue;
    const s = lstatSync(file, { throwIfNoEntry: false });
    if (s?.isFile() === true && Date.now() - s.mtimeMs > OLD_MS) rmSync(file, { force: true });
  }
}

/**
 * Gives a complete file its name in one step, and never replaces a file. `false`: a file, a folder, or a link with this name
 * exists. Thus a second process sees the full file or no file.
 */
export function createFile(file: string, text: string): boolean {
  const part = join(dirname(file), `.part-${randomUUID()}`);
  try {
    const handle = openSync(part, "wx", 0o600);
    try {
      // The mode of `open` can lose bits because of the umask.
      fchmodSync(handle, 0o600);
      // It writes all bytes, or gives an error. `writeSync` can write only a part.
      writeFileSync(handle, text);
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
    try {
      linkSync(part, file);
    } catch (e) {
      if (hasCode(e, "EEXIST")) return false;
      throw e;
    }
    return true;
  } finally {
    rmSync(part, { force: true });
  }
}

/** True if the folder, or its nearest parent that exists, is in a git repository. An agent can change the files of a repository. */
export function isInRepository(folder: string): boolean {
  let at = folder;
  while (lstatSync(at, { throwIfNoEntry: false }) === undefined) at = dirname(at);
  for (let dir = realpathSync(at); ; dir = dirname(dir)) {
    if (lstatSync(join(dir, ".git"), { throwIfNoEntry: false }) !== undefined) return true;
    if (existsSync(join(dir, "HEAD")) && existsSync(join(dir, "objects")) && existsSync(join(dir, "refs"))) return true;
    if (dirname(dir) === dir) return false;
  }
}

/** The folder `~/.harness` with its conditions. `false`: it is absent. */
export function examineHome(home: string): boolean {
  if (!isAbsolute(home)) throw new ConfigurationError(`the folder of the harness needs a full path: ${home}`);
  if (isInRepository(home)) throw new ConfigurationError(`${home} is in a git repository. The configuration and the signing key must be outside`);
  return examineFolder(home, "own");
}
