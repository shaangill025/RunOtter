// @req SBX-2, POL-5, POL-22, RUN-3
import { SANDBOX_VERIFY, SANDBOX_WORKSPACE } from "@harness/contracts";

/**
 * The folders of a volume. A container of the agent mounts only parts of `tree`, and the harness keeps its own data
 * next to it: `state` exists only if the copy of the files is complete.
 */
export const TREE = "tree", VERIFY = "verify", STATE = "state", STATE_FILE = "list.json", EMPTY_FILE = "empty/file", EMPTY_FOLDER = "empty/folder";

export type Kind = "file" | "folder" | "link";
export interface Place { readonly path: string; readonly kind: "file" | "folder" }
export interface VolumeState {
  readonly version: 1;
  /** Empty places for protected or masked paths that the files do not have. */
  readonly places: readonly Place[];
  /** Paths whose content never came into the volume. */
  readonly masked: readonly string[];
}
export interface Mount { readonly target: string; readonly source: string; readonly read_only: boolean }

/** The real place of a protected pattern. `undefined`: the driver cannot protect a pattern of this form, so it must refuse it. */
export function placeOf(pattern: string): Place | undefined {
  const folder = pattern.endsWith("/**");
  const path = folder ? pattern.slice(0, -3) : pattern;
  return /[*?]/.test(path) ? undefined : { path, kind: folder ? "folder" : "file" };
}

export const parentsOf = (path: string): string[] => path.split("/").slice(0, -1).map((_, i, all) => all.slice(0, i + 1).join("/"));
export const isBelow = (path: string, folder: string): boolean => path.startsWith(`${folder}/`);
export const covers = (folders: Iterable<string>, path: string): boolean => [...folders].some((f) => path === f || isBelow(path, f));

export interface LayoutInput {
  readonly read_only: readonly Place[];
  readonly masked: readonly string[];
  /** The places from before. A place stays a place: it is not a masked file of the commit. */
  readonly places: readonly Place[];
  /** The kind of each protected or masked path and of each folder above it, in the volume of now. */
  readonly kinds: ReadonlyMap<string, Kind>;
  readonly writable: boolean;
  readonly verify: boolean;
}
export type Layout =
  | { readonly ok: false; readonly reason: "link-in-path" }
  | { readonly ok: true; readonly mounts: readonly Mount[]; readonly places: readonly Place[]; readonly masked: readonly string[] };

/** All paths that `layoutOf` must know. */
export function examinedPaths(input: Pick<LayoutInput, "read_only" | "masked" | "places">): string[] {
  return [...new Set([...input.read_only, ...input.places].map((p) => p.path).concat(input.masked).flatMap((p) => [...parentsOf(p), p]))];
}

/**
 * The mounts of a container (M-1 and M-3 of the plan). A protected path is a read-only mount, a masked path is an empty
 * read-only mount, and each folder above them is a mount too, so the agent cannot rename it. A link in one of these
 * paths is refused: Docker follows a link inside a volume.
 */
export function layoutOf({ read_only, masked, places, kinds, writable, verify }: LayoutInput): Layout {
  if (examinedPaths({ read_only, masked, places }).some((p) => kinds.get(p) === "link")) return { ok: false, reason: "link-in-path" };
  const mounts = new Map<string, Mount>();
  const isPlace = (path: string) => places.some((p) => p.path === path);
  const added: Place[] = [], hidden: string[] = [];
  const mount = (path: string, source: string, readOnly: boolean) =>
    mounts.set(path, { target: `${SANDBOX_WORKSPACE}/${path}`, source, read_only: readOnly || !writable });
  /** False if a file is in the place of a folder above `path`: then this file is protected, and `path` cannot exist. */
  const parents = (path: string): boolean => {
    for (const p of parentsOf(path)) {
      if (kinds.get(p) === "file") {
        mount(p, `${TREE}/${p}`, true);
        return false;
      }
      if (!mounts.has(p)) mount(p, `${TREE}/${p}`, false);
    }
    return true;
  };
  for (const place of read_only) {
    if (!parents(place.path)) continue;
    if (!kinds.has(place.path)) added.push(place);
    mount(place.path, `${TREE}/${place.path}`, true);
  }
  for (const path of [...new Set(masked)].sort()) {
    if (covers(hidden, path) || !parents(path)) continue;
    const kind = kinds.get(path);
    if (isPlace(path) || kind === undefined) {
      if (kind === undefined && !added.some((p) => p.path === path)) added.push({ path, kind: "file" });
      mount(path, `${TREE}/${path}`, true);
      continue;
    }
    hidden.push(path);
    mount(path, kind === "folder" ? EMPTY_FOLDER : EMPTY_FILE, true);
  }
  // A place from an earlier container stays read-only, also if the specification does not name it now.
  for (const p of places) if (!mounts.has(p.path) && parents(p.path)) mount(p.path, `${TREE}/${p.path}`, true);
  // Nothing below a masked folder is visible, so a mount there would need a place in the empty folder.
  const visible = [...mounts].filter(([path]) => !hidden.some((h) => isBelow(path, h))).map(([, m]) => m);
  // In a read-only folder, a folder above a mask must not become writable again.
  const fixed = read_only.map((p) => `${SANDBOX_WORKSPACE}/${p.path}`);
  const final = visible.map((m) => (covers(fixed, m.target) ? { ...m, read_only: true } : m));
  return {
    ok: true,
    mounts: [
      { target: SANDBOX_WORKSPACE, source: TREE, read_only: !writable }, ...final,
      ...(verify ? [{ target: SANDBOX_VERIFY, source: VERIFY, read_only: true }] : []),
    ],
    places: [...places, ...added], masked: hidden,
  };
}
