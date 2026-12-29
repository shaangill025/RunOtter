// @req SEC-6
import { constants } from "node:fs";
import { type FileHandle, lstat, open, readdir, readlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { zRepoPath } from "@harness/contracts";

const MAX_BYTES = 4 * 1024 ** 3, MAX_FILES = 500_000;
/** Some rules of gitleaks apply only to these names. No other part of a name gets into the copy. */
const NAME_OF_A_RULE = /(?:nuget\.config|\.(?:ya?ml|tf|hcl|php|p12|pfx))$/i;

/**
 * One line of the harness before each content. gitleaks ignores a file if its first bytes look like a binary format, and the
 * repository controls these bytes. The known signs are in the first 300 bytes, and at 32 to 37 KB for an ISO image.
 */
const LINE = `${"#".repeat(511)}\n`, LONG_LINE = `${"#".repeat(39_999)}\n`;
const LONG_FROM = 30_000;
/** The number of lines that the harness adds. */
export const ADDED_LINES = 1;

/**
 * A copy of files as data, for the scanner. Each name in it is a number, so no name, no folder, and no configuration of the
 * repository has an effect. It follows no link: the text of a link is the content of its file in the copy.
 *
 * It does not protect against a different program that changes the folder during the copy.
 */
export class ScanCopy {
  readonly #from: string;
  readonly #to: string;
  readonly #signal: AbortSignal;
  readonly #paths = new Map<string, string>();
  #bytes = 0;

  constructor(from: string, to: string, signal: AbortSignal) {
    this.#from = from;
    this.#to = to;
    this.#signal = signal;
  }

  /** The path in the repository for a file of the copy. */
  pathOf(file: string): string | undefined {
    return this.#paths.get(basename(file));
  }

  get paths(): readonly string[] {
    return [...this.#paths.values()];
  }

  async addAll(): Promise<void> {
    await this.#requireFolder();
    await this.#addFolder("");
  }

  /** A path that does not exist is a deleted file. */
  async addPaths(paths: readonly string[]): Promise<void> {
    await this.#requireFolder();
    for (const path of new Set(paths)) {
      if (!zRepoPath.safeParse(path).success) throw new Error("a changed path is not a path of a repository");
      if (await this.#exists(path)) await this.#add(path);
    }
  }

  /** A content of the harness, or the text of a link. */
  async addText(name: string, text: string): Promise<void> {
    const file = await open(join(this.#to, name), "wx", 0o600);
    try {
      await file.writeFile(LINE + text);
    } finally {
      await file.close();
    }
  }

  async #requireFolder(): Promise<void> {
    if (!(await lstat(this.#from)).isDirectory()) throw new Error("the folder for the scan is not a folder");
  }

  /** False also if a parent is a link: the commit then has no file with this path. */
  async #exists(path: string): Promise<boolean> {
    const parts = path.split("/");
    for (let n = 1; n <= parts.length; n++) {
      try {
        const stat = await lstat(join(this.#from, ...parts.slice(0, n)));
        if (n < parts.length && !stat.isDirectory()) return false;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw e;
      }
    }
    return true;
  }

  async #addFolder(folder: string): Promise<void> {
    for (const raw of await readdir(join(this.#from, folder), { encoding: "buffer" })) {
      const name = raw.toString("utf8");
      // With a replaced byte, the harness would read a different file.
      if (!Buffer.from(name).equals(raw)) throw new Error("a file name is not correct UTF-8");
      await this.#add(folder === "" ? name : `${folder}/${name}`);
    }
  }

  async #add(path: string): Promise<void> {
    this.#signal.throwIfAborted();
    const from = join(this.#from, path), stat = await lstat(from);
    if (stat.isDirectory()) return this.#addFolder(path);
    if (this.#paths.size >= MAX_FILES) throw new Error("there are too many files for a scan");
    const name = `${String(this.#paths.size + 1).padStart(7, "0")}${(NAME_OF_A_RULE.exec(path)?.[0] ?? ".txt").toLowerCase()}`;
    this.#paths.set(name, path);
    if (stat.isSymbolicLink()) return this.addText(name, `${await readlink(from)}\n`);
    // A pipe or a device could stop the harness for all time.
    if (!stat.isFile()) throw new Error("the folder contains an entry that is not a file, a folder, or a link");
    const source = await open(from, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await source.stat()).isFile()) throw new Error("a file changed during the scan");
      const target = await open(join(this.#to, name), "wx", 0o600);
      try {
        await this.#copy(source, target);
      } finally {
        await target.close();
      }
    } finally {
      await source.close();
    }
  }

  async #copy(source: FileHandle, target: FileHandle): Promise<void> {
    const buffer = Buffer.allocUnsafe(256 * 1024);
    for (let first = true; ; first = false) {
      this.#signal.throwIfAborted();
      const { bytesRead } = await source.read(buffer, 0, buffer.length, null);
      if (first) await target.appendFile(bytesRead > LONG_FROM ? LONG_LINE : LINE);
      if (bytesRead === 0) return;
      this.#bytes += bytesRead;
      if (this.#bytes > MAX_BYTES) throw new Error("the files are too large for a scan");
      await target.appendFile(buffer.subarray(0, bytesRead));
    }
  }
}
