// @req VER-12, SEC-3, REPO-3
import type { WorkspaceCopy } from "@harness/contracts";

/** The files that one verify script wrote to its evidence folder. */
export interface OutputFiles {
  readonly files: readonly { readonly name: string; readonly content: Uint8Array }[];
  /** Why the files are refused. Then `files` is empty, and the script failed. */
  readonly problem?: string;
}
export const FILE_LIMITS = { count: 200, file_bytes: 20 * 1024 * 1024, total_bytes: 100 * 1024 * 1024, name_length: 500 } as const;

/**
 * Reads the evidence folders from the archive of a stopped container, as data. Nothing is written to a folder of the
 * host. One entry that is not a normal file, or one limit, refuses all files of its folder: a part could look complete.
 * The archive is read to its end, because an error at the end makes each entry before it invalid.
 */
export async function readOutputFiles(archive: WorkspaceCopy["archive"], folders: readonly string[]): Promise<Map<string, OutputFiles>> {
  const found = new Map(folders.map((f) => [f, { files: [] as { name: string; content: Uint8Array }[], bytes: 0, problem: undefined as string | undefined }]));
  for await (const e of archive) {
    for (const [folder, own] of found) {
      const isFolder = e.path === folder || folder.startsWith(`${e.path}/`);
      if (!isFolder && !e.path.startsWith(`${folder}/`)) continue;
      if (e.type === "folder") continue;
      const name = e.path.slice(folder.length + 1), refuse = (problem: string) => {
        own.problem ??= problem;
        own.files = [];
      };
      if (isFolder) refuse("the evidence folder is not a folder now");
      else if (e.type !== "file") refuse(`${JSON.stringify(name.slice(0, 200))} is not a normal file`);
      else if (name.length > FILE_LIMITS.name_length || name.split("/").some((p) => p === "" || p === "." || p === "..")) refuse("the name of a file is not permitted");
      else if (e.content.length > FILE_LIMITS.file_bytes) refuse(`${JSON.stringify(name.slice(0, 200))} is larger than ${FILE_LIMITS.file_bytes} bytes`);
      else if ((own.bytes += e.content.length) > FILE_LIMITS.total_bytes) refuse(`the files are larger than ${FILE_LIMITS.total_bytes} bytes`);
      else if (own.files.length >= FILE_LIMITS.count) refuse(`there are more than ${FILE_LIMITS.count} files`);
      else if (own.problem === undefined) own.files.push({ name, content: e.content });
    }
  }
  return new Map([...found].map(([f, { files, problem }]) => [f, { files, ...(problem !== undefined && { problem }) }]));
}
