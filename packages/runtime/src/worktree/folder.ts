// @req SBX-10
import { isUtf8 } from "node:buffer";
import { type BigIntStats, constants } from "node:fs";
import { lstat, open, readdir, readlink } from "node:fs/promises";
import { join } from "node:path";
import { type Archive, type ArchiveEntry, MAX_FILE_BYTES } from "@harness/contracts";

const SLASH = Buffer.from("/");
/** A form for messages. Each byte that is not a visible ASCII character becomes `\xNN`. */
const visible = (name: Buffer) => [...name].map((b) => (b > 0x20 && b < 0x7f ? String.fromCharCode(b) : `\\x${b.toString(16).padStart(2, "0")}`)).join("");
/** A file system can give the number of a deleted file to a new file immediately, so the time of the last change is necessary too. */
const isSame = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino && a.ctimeNs === b.ctimeNs;

/**
 * The content of a folder of the host, in the form of the archive of a volume. It follows no link. No other process must
 * write to the folder. If an entry changes between the list and the read, the reader stops with an error.
 *
 * On macOS, a folder cannot show two names that differ only by capital letters. The archive of the volume shows both.
 */
export async function* archiveOfFolder(root: string): Archive {
  yield* walk(Buffer.from(root), "");
}

async function* walk(folder: Buffer, at: string): Archive {
  const before = await lstat(folder, { bigint: true });
  if (!before.isDirectory()) throw new Error(`${at === "" ? "the worktree" : at} is not a folder`);
  const names = (await readdir(folder, { encoding: "buffer" })).sort((a, b) => Buffer.compare(a, b));
  const found: { file: Buffer; name: Buffer; stats: BigIntStats }[] = [];
  for (const name of names) {
    const file = Buffer.concat([folder, SLASH, name]);
    found.push({ file, name, stats: await lstat(file, { bigint: true }) });
  }
  if (!isSame(before, await lstat(folder, { bigint: true }))) throw new Error(`${at} changed while the harness read it`);
  for (const { file, name, stats } of found) {
    const isText = isUtf8(name), path = join(at, isText ? name.toString("utf8") : visible(name));
    const refused = (reason: Extract<ArchiveEntry, { type: "refused" }>["reason"]): ArchiveEntry => ({ type: "refused", path, reason });
    if (!isText) yield refused("name-not-utf8");
    else if (name.includes("\\")) yield refused("name-with-backslash");
    else if (stats.isDirectory()) {
      yield { type: "folder", path };
      yield* walk(file, path);
    } else if (stats.isSymbolicLink()) {
      const target = await readlink(file, { encoding: "buffer" });
      yield isUtf8(target) ? { type: "link", path, target: target.toString("utf8") } : refused("name-not-utf8");
    } else if (!stats.isFile()) yield refused("special-file");
    else if (stats.size > MAX_FILE_BYTES) yield refused("file-too-large");
    else yield { type: "file", path, executable: (stats.mode & 0o100n) !== 0n, content: await contentOf(file, path, stats) };
  }
}

async function contentOf(file: Buffer, path: string, expected: BigIntStats): Promise<Uint8Array> {
  // O_NONBLOCK: a pipe that replaced the file must not stop the harness for all time.
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const now = await handle.stat({ bigint: true });
    if (!now.isFile() || !isSame(now, expected)) throw new Error(`${path} changed while the harness read it`);
    const content = await handle.readFile();
    if (BigInt(content.length) !== expected.size) throw new Error(`${path} changed while the harness read it`);
    return content;
  } finally {
    await handle.close();
  }
}
