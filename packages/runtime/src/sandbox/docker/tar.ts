// @req SBX-2, SBX-10, VER-12
import { type ArchiveEntry, MAX_FILE_BYTES } from "@harness/contracts";

const BLOCK = 512;
const pad = (size: number) => (BLOCK - (size % BLOCK)) % BLOCK;

/** One entry that the harness writes. The path can start with a folder of the volume. */
export interface TarFile {
  readonly path: string;
  readonly type: "file" | "link" | "folder";
  readonly content?: Uint8Array;
  readonly target?: string;
  readonly mode?: number;
  readonly uid?: number;
}

function header(path: Buffer, type: string, size: number, mode: number, uid: number, target: Buffer, seconds: number): Buffer {
  const h = Buffer.alloc(BLOCK);
  const octal = (value: number, at: number, length: number) => h.write(`${value.toString(8).padStart(length - 1, "0")}\0`, at, "latin1");
  path.copy(h, 0, 0, 100);
  octal(mode, 100, 8);
  octal(uid, 108, 8);
  octal(uid, 116, 8);
  octal(size, 124, 12);
  octal(seconds, 136, 12);
  h.write("        ", 148, "latin1");
  h.write(type, 156, "latin1");
  target.copy(h, 157, 0, 100);
  h.write("ustar\0" + "00", 257, "latin1");
  h.write(`${h.reduce((a, b) => a + b, 0).toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return h;
}

/** A record of the pax format contains its own length. */
function paxRecord(key: string, value: string): string {
  const rest = ` ${key}=${value}\n`;
  const size = Buffer.byteLength(rest);
  let total = size + 1;
  while (total !== size + String(total).length) total = size + String(total).length;
  return `${total}${rest}`;
}

/** A tar archive with only files, folders, and links. A long name or a name that is not ASCII goes into a pax header. */
export async function* writeTar(files: AsyncIterable<TarFile> | Iterable<TarFile>, uid: number, seconds: number): AsyncGenerator<Buffer> {
  for await (const f of files) {
    const path = Buffer.from(f.type === "folder" ? `${f.path}/` : f.path), target = Buffer.from(f.target ?? "");
    const content = f.type === "file" ? Buffer.from(f.content ?? []) : Buffer.alloc(0);
    const special = (b: Buffer) => b.length > 100 || /[^\x00-\x7f]/.test(b.toString("utf8"));
    const records = (special(path) ? paxRecord("path", path.toString("utf8")) : "") + (special(target) ? paxRecord("linkpath", target.toString("utf8")) : "");
    const owner = f.uid ?? uid;
    if (records !== "") {
      const b = Buffer.from(records);
      yield Buffer.concat([header(Buffer.from("pax"), "x", b.length, 0o644, 0, Buffer.alloc(0), seconds), b, Buffer.alloc(pad(b.length))]);
    }
    const type = { file: "0", link: "2", folder: "5" }[f.type];
    yield header(path, type, content.length, f.mode ?? (f.type === "file" ? 0o644 : 0o755), owner, target, seconds);
    if (content.length > 0) {
      yield content;
      yield Buffer.alloc(pad(content.length));
    }
  }
  yield Buffer.alloc(2 * BLOCK);
}

/** Takes an exact number of bytes from a stream. */
class ByteReader {
  readonly #source: AsyncIterator<Buffer>;
  #parts: Buffer[] = [];
  #size = 0;

  constructor(source: AsyncIterable<Buffer>) {
    this.#source = source[Symbol.asyncIterator]();
  }

  async #fill(): Promise<void> {
    const r = await this.#source.next();
    if (r.done === true) throw new Error("the archive stops before its end");
    this.#parts.push(r.value);
    this.#size += r.value.length;
  }

  async take(size: number): Promise<Buffer> {
    while (this.#size < size) await this.#fill();
    const all = this.#parts.length === 1 ? (this.#parts[0] ?? Buffer.alloc(0)) : Buffer.concat(this.#parts);
    this.#parts = all.length > size ? [all.subarray(size)] : [];
    this.#size = all.length - size;
    return all.subarray(0, size);
  }

  /** Drops bytes with no copy, so a very large file uses no memory. */
  async skip(size: number): Promise<void> {
    let left = size;
    while (left > 0) {
      if (this.#size === 0) await this.#fill();
      left -= (await this.take(Math.min(left, this.#size))).length;
    }
  }

  async close(): Promise<void> {
    await this.#source.return?.();
  }
}

/** An entry with the raw form of its name. A hard link has the name of its target in the same archive. */
export type RawEntry = ArchiveEntry | { readonly type: "hard-link"; readonly path: string; readonly target: string; readonly executable: boolean };

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function decode(b: Buffer): string | undefined {
  try {
    return UTF8.decode(b);
  } catch {
    return undefined;
  }
}
/** Only for a message: each byte that is not a printable ASCII letter becomes `\xNN`. */
const visible = (b: Buffer) => [...b].map((c) => (c >= 0x20 && c < 0x7f ? String.fromCharCode(c) : `\\x${c.toString(16).padStart(2, "0")}`)).join("");

/** The name as `readTar` gives it: a name that a commit must not contain has its visible form. */
const nameOf = (b: Buffer) => { const text = decode(b); return text === undefined || text.includes("\\") ? visible(b) : text; };

function number(field: Buffer): number {
  // A first byte with the highest bit: the number is binary (GNU). Its sign bit is not used here.
  if (((field[0] ?? 0) & 0x80) !== 0) return Number(field.subarray(1).reduce((a, c) => a * 256n + BigInt(c), 0n));
  const text = field.toString("latin1").replace(/\0.*$/s, "").trim();
  if (!/^[0-7]*$/.test(text)) throw new Error("the archive has an invalid number");
  return text === "" ? 0 : Number.parseInt(text, 8);
}
const upToNull = (b: Buffer) => { const end = b.indexOf(0); return end < 0 ? b : b.subarray(0, end); };

function paxRecords(b: Buffer): Map<string, Buffer> {
  const all = new Map<string, Buffer>();
  for (let at = 0; at < b.length;) {
    const space = b.indexOf(0x20, at), size = Number(b.subarray(at, space).toString("latin1"));
    const record = b.subarray(space + 1, at + size - 1), equal = record.indexOf(0x3d);
    if (space < 0 || !Number.isInteger(size) || size <= 0 || at + size > b.length || equal < 0) throw new Error("the archive has an invalid pax record");
    all.set(record.subarray(0, equal).toString("latin1"), record.subarray(equal + 1));
    at += size;
  }
  return all;
}

/** The path below the root of the archive, with no `./` and no last `/`. The root itself gives an empty text. */
function below(path: Buffer, root: string | undefined): Buffer {
  const text = path.toString("latin1").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  if (root === undefined) return Buffer.from(text, "latin1");
  if (text === root) return Buffer.alloc(0);
  if (!text.startsWith(`${root}/`)) throw new Error(`the archive has a path outside its folder: ${visible(path)}`);
  return Buffer.from(text.slice(root.length + 1), "latin1");
}
const isUnsafe = (p: Buffer) => p.toString("latin1").split("/").some((s) => s === "" || s === "." || s === "..");

/**
 * Reads a tar archive as data (VER-12): it writes nothing and follows nothing. `root` is the folder at its start, if it has one.
 * An entry that a commit must not contain becomes `refused`. An archive that is not complete is an error.
 */
export async function* readTar(source: AsyncIterable<Buffer>, root?: string, maxFileBytes = MAX_FILE_BYTES): AsyncGenerator<RawEntry> {
  const r = new ByteReader(source);
  let pax = new Map<string, Buffer>();
  try {
    for (;;) {
      const h = await r.take(BLOCK);
      if (h.every((b) => b === 0)) return;
      const sum = h.reduce((a, b, i) => a + (i >= 148 && i < 156 ? 32 : b), 0);
      if (number(h.subarray(148, 156)) !== sum) throw new Error("the archive has an invalid header");
      const type = String.fromCharCode(h[156] ?? 0);
      const size = pax.has("size") && !"xgLK".includes(type) ? Number(pax.get("size")?.toString("latin1")) : number(h.subarray(124, 136));
      if (!Number.isSafeInteger(size) || size < 0) throw new Error("the archive has an invalid size");
      if ("xgLK".includes(type)) {
        if (size > 1_000_000) throw new Error("the archive has a header that is too large");
        const b = await r.take(size);
        await r.skip(pad(size));
        if (type === "x") pax = new Map([...pax, ...paxRecords(b)]);
        else if (type === "L" || type === "K") pax.set(type === "L" ? "path" : "linkpath", Buffer.from(upToNull(b)));
        continue;
      }
      const prefix = h.toString("latin1", 257, 263) === "ustar\0" ? upToNull(h.subarray(345, 500)) : Buffer.alloc(0);
      const name = upToNull(h.subarray(0, 100));
      const path = below(pax.get("path") ?? (prefix.length > 0 ? Buffer.concat([prefix, Buffer.from("/"), name]) : name), root);
      const target = pax.get("linkpath") ?? upToNull(h.subarray(157, 257));
      const executable = (number(h.subarray(100, 108)) & 0o100) !== 0;
      pax = new Map();
      const isFile = type === "0" || type === "\0";
      const text = decode(path), linked = decode(target);
      const refused = (reason: Extract<ArchiveEntry, { type: "refused" }>["reason"]): RawEntry => ({ type: "refused", path: visible(path), reason });
      let entry: RawEntry | undefined;
      if (path.length === 0) entry = undefined;
      else if (isUnsafe(path)) throw new Error(`the archive has a path with two meanings: ${visible(path)}`);
      else if (text === undefined) entry = refused("name-not-utf8");
      else if (text.includes("\\")) entry = refused("name-with-backslash");
      else if (isFile && size > maxFileBytes) entry = refused("file-too-large");
      else if (isFile) entry = { type: "file", path: text, executable, content: Uint8Array.from(await r.take(size)) };
      else if (type === "2") entry = linked === undefined ? refused("name-not-utf8") : { type: "link", path: text, target: linked };
      else if (type === "1") entry = { type: "hard-link", path: text, target: nameOf(below(target, root)), executable };
      else if (type === "5") entry = { type: "folder", path: text };
      else entry = refused("special-file");
      await r.skip((entry?.type === "file" ? 0 : size) + pad(size));
      if (entry !== undefined) yield entry;
    }
  } finally {
    await r.close();
  }
}
