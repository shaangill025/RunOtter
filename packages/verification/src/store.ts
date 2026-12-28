// @req VER-4, VER-7, VER-11
import { randomUUID } from "node:crypto";
import { type FileHandle, link, mkdir, open, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type EvidenceItem, type EvidenceMeta, type EvidencePort, hashBytes, zEvidenceItem, zId } from "@harness/contracts";

/** The content of a stored file does not agree with its hash. */
export class DamagedEvidenceError extends Error {
  override readonly name = "DamagedEvidenceError";
}

const hasCode = (e: unknown, code: string) => e instanceof Error && "code" in e && e.code === code;
async function unlessAbsent<T>(p: Promise<T>): Promise<T | undefined> {
  try {
    return await p;
  } catch (e) {
    if (hasCode(e, "ENOENT")) return undefined;
    throw e;
  }
}

/** IDs with different letters must stay different on a file system that ignores capital letters. `~` is not in an ID. */
function nameOf(id: string): string {
  const small = id.toLowerCase();
  return small === id ? id : `${small}~${hashBytes(new TextEncoder().encode(id)).slice(7, 23)}`;
}

/**
 * Layout: `objects/<hash>` and `orgs/<org>/<run>/items/<id>.json`. A file gets its final name only when it is complete,
 * so a stop at any time leaves no incomplete item.
 */
export class FileEvidenceStore implements EvidencePort {
  readonly #root: string;
  readonly #graceMs: number;

  /** `graceMs`: a file with no item stays for this time, because a different process can be about to write its item. */
  constructor(root: string, graceMs = 600_000) {
    this.#root = root;
    this.#graceMs = graceMs;
  }

  runFolder(orgId: string, runId: string): string {
    return join(this.#root, "orgs", nameOf(zId.parse(orgId)), nameOf(zId.parse(runId)));
  }

  async put(meta: EvidenceMeta, content: Uint8Array): ReturnType<EvidencePort["put"]> {
    const bytes = Uint8Array.from(content);
    const parsed = zEvidenceItem.safeParse({ ...meta, schema_version: 1, content_hash: hashBytes(bytes), size_bytes: bytes.length });
    if (!parsed.success) return { ok: false, reason: "invalid" };
    const item = parsed.data;
    const file = join(this.runFolder(item.org_id, item.run_id), "items", `${nameOf(item.id)}.json`);
    if ((await unlessAbsent(stat(file))) !== undefined) return { ok: false, reason: "duplicate-id" };
    await this.#write(this.#object(item.content_hash), bytes, "replace");
    const made = await this.#write(file, new TextEncoder().encode(`${JSON.stringify(item, null, 2)}\n`), "new");
    return made ? { ok: true, item } : { ok: false, reason: "duplicate-id" };
  }

  async list(orgId: string, runId: string): Promise<readonly EvidenceItem[]> {
    if (!zId.safeParse(orgId).success || !zId.safeParse(runId).success) return [];
    const items = await this.#items(this.runFolder(orgId, runId));
    return items.map((i) => i.item).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || (a.id < b.id ? -1 : 1));
  }

  async read(orgId: string, runId: string, evidenceId: string): Promise<Uint8Array | undefined> {
    const item = (await this.list(orgId, runId)).find((i) => i.id === evidenceId);
    if (item === undefined) return undefined;
    const bytes = await unlessAbsent(readFile(this.#object(item.content_hash)));
    if (bytes === undefined || hashBytes(bytes) !== item.content_hash) throw new DamagedEvidenceError(`the file of the evidence item ${evidenceId} is absent or changed`);
    return Uint8Array.from(bytes);
  }

  async removeBefore(orgId: string, time: string): Promise<number> {
    if (!zId.safeParse(orgId).success) return 0;
    const used = new Set<string>();
    let removed = 0;
    for (const org of await this.#names(join(this.#root, "orgs")))
      for (const run of await this.#names(join(this.#root, "orgs", org)))
        for (const { file, item } of await this.#items(join(this.#root, "orgs", org, run)))
          if (item.org_id === orgId && Date.parse(item.created_at) < Date.parse(time)) {
            await rm(file);
            removed++;
          } else used.add(item.content_hash.slice(7));
    for (const name of await this.#names(join(this.#root, "objects"))) {
      if (used.has(name)) continue;
      const file = join(this.#root, "objects", name);
      const s = await unlessAbsent(stat(file));
      if (s !== undefined && Date.now() - s.mtimeMs >= this.#graceMs) await rm(file, { force: true });
    }
    return removed;
  }

  #object(hash: string): string {
    return join(this.#root, "objects", hash.slice(7));
  }

  async #names(dir: string): Promise<string[]> {
    return ((await unlessAbsent(readdir(dir))) ?? []).filter((n) => !n.startsWith("."));
  }

  async #items(run: string): Promise<{ file: string; item: EvidenceItem }[]> {
    const dir = join(run, "items");
    const found = [];
    for (const n of await this.#names(dir)) {
      const text = await unlessAbsent(readFile(join(dir, n), "utf8"));
      if (text !== undefined) found.push({ file: join(dir, n), item: zEvidenceItem.parse(JSON.parse(text)) });
    }
    return found;
  }

  /** Writes a complete file, then gives it its name. For `new`, false if the name exists. */
  async #write(file: string, bytes: Uint8Array, mode: "new" | "replace"): Promise<boolean> {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const part = join(dirname(file), `.part-${randomUUID()}`);
    let handle: FileHandle | undefined;
    try {
      handle = await open(part, "wx", 0o600);
      await handle.writeFile(bytes);
      await handle.sync();
      await handle.close();
      handle = undefined;
      if (mode === "replace") await rename(part, file);
      else await link(part, file);
      return true;
    } catch (e) {
      if (mode === "new" && hasCode(e, "EEXIST")) return false;
      throw e;
    } finally {
      await handle?.close();
      await rm(part, { force: true });
    }
  }
}
