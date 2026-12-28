import type { Archive, ArchiveEntry } from "../src/index.ts";

export const text = (s: string): Uint8Array => new TextEncoder().encode(s);
export const fromText = (b: Uint8Array): string => new TextDecoder().decode(b);
export const file = (path: string, content = "", executable = false): ArchiveEntry => ({ type: "file", path, executable, content: text(content) });
export const link = (path: string, target: string): ArchiveEntry => ({ type: "link", path, target });

export async function* archiveOf(entries: Iterable<ArchiveEntry>): Archive {
  await Promise.resolve();
  yield* entries;
}

/** The entries by path. A second entry with the same path is an error. Folders are left out. */
export async function readArchive(archive: Archive): Promise<Map<string, ArchiveEntry>> {
  const all = new Map<string, ArchiveEntry>();
  for await (const e of archive) {
    if (e.type === "folder") continue;
    if (all.has(e.path)) throw new Error(`the archive has ${e.path} two times`);
    all.set(e.path, e);
  }
  return all;
}

/** The text of the files, for a comparison in a test. */
export async function filesOf(archive: Archive): Promise<Record<string, string>> {
  return Object.fromEntries([...(await readArchive(archive))].map(([p, e]) => [p, e.type === "file" ? fromText(e.content) : `(${e.type})`]));
}
