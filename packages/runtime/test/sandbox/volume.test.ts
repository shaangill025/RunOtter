import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { needsExact } from "../../src/sandbox/docker/meter.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type ArchiveEntry, PROTECTED_PATHS } from "@harness/contracts";
import { READ_EXCLUSION_CASES, archiveOf, file, link } from "@harness/contracts/testing";
import { type Kind, layoutOf, maskedBy, placeOf, spellingsOf } from "../../src/sandbox/docker/layout.ts";
import { type RawEntry, type TarFile, readTar, writeTar } from "../../src/sandbox/docker/tar.ts";
import { checkedFiles, readWorkspace } from "../../src/sandbox/docker/workspace.ts";
import { resolvePath } from "../../src/sandbox/inside/files.ts";
import { maskFor } from "../../src/sandbox/session.ts";
import { never } from "./docker.ts";

async function all<T>(x: AsyncIterable<T>): Promise<T[]> {
  const list: T[] = [];
  for await (const e of x) list.push(e);
  return list;
}
const tarOf = async (files: readonly TarFile[]) => Buffer.concat(await all(writeTar(files, 1000, 0)));
/** In parts of `size` bytes, so that no border of a block has an effect. */
async function* parts(b: Buffer, size = 700): AsyncGenerator<Buffer> {
  await Promise.resolve();
  for (let i = 0; i < b.length; i += size) yield b.subarray(i, i + size);
}
const read = (b: Buffer, root = "tree", max?: number) => all<RawEntry>(readTar(parts(b), root, max));
/** Changes one header, for an entry that the writer never makes. */
function change(b: Buffer, at: number, edit: (h: Buffer) => void): Buffer {
  const copy = Buffer.from(b), h = copy.subarray(at, at + 512);
  edit(h);
  h.write("        ", 148, "latin1");
  h.write(`${h.reduce((x, y) => x + y, 0).toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return copy;
}

describe("the archive of a volume (SBX-10, VER-12)", () => {
  it("SBX-10 gives back each byte, name, link, and mode", async () => {
    const long = `${"folder/".repeat(20)}é文.txt`, content = Uint8Array.from({ length: 1500 }, (_, i) => i % 256);
    const files: TarFile[] = [
      { type: "folder", path: "tree" }, { type: "file", path: `tree/${long}`, content, mode: 0o755 }, { type: "file", path: "tree/empty" },
      { type: "link", path: "tree/l", target: `../${"x".repeat(150)}` }, { type: "folder", path: "tree/d" },
    ];
    expect(await read(await tarOf(files))).toEqual([
      { type: "file", path: long, executable: true, content }, { type: "file", path: "empty", executable: false, content: new Uint8Array() },
      { type: "link", path: "l", target: `../${"x".repeat(150)}` }, { type: "folder", path: "d" },
    ]);
  });

  it("SBX-10 names an entry that a commit must not contain", async () => {
    const b = await tarOf([{ type: "file", path: "tree/a" }]);
    const one = async (edit: (h: Buffer) => void) => (await read(change(b, 0, edit)))[0];
    expect(await one((h) => { h[5] = 0xff; })).toEqual({ type: "refused", path: "\\xff", reason: "name-not-utf8" });
    expect(await one((h) => { h.write("\\", 5); })).toMatchObject({ type: "refused", reason: "name-with-backslash" });
    for (const type of ["3", "4", "6", "7", "S"]) expect(await one((h) => { h.write(type, 156); })).toEqual({ type: "refused", path: "a", reason: "special-file" });
    expect(await read(await tarOf([{ type: "file", path: "tree/big", content: Buffer.alloc(2000) }, { type: "file", path: "tree/b" }]), "tree", 1000))
      .toEqual([{ type: "refused", path: "big", reason: "file-too-large" }, { type: "file", path: "b", executable: false, content: new Uint8Array() }]);
  });

  it("VER-12 an archive with an unsafe path, a false header, or no end is an error", async () => {
    for (const path of ["tree/../x", "/etc/passwd", "other/a", "tree/a//b", "tree/./a"]) await expect(read(await tarOf([{ type: "file", path }])), path).rejects.toThrow();
    const b = await tarOf([{ type: "file", path: "tree/a", content: Buffer.alloc(600) }]);
    await expect(read(b.subarray(0, 900))).rejects.toThrow("stops before its end");
    await expect(read(b.subarray(0, 1536))).rejects.toThrow("stops before its end");
    const bad = Buffer.from(b);
    bad[0] = 0x78;
    await expect(read(bad)).rejects.toThrow("invalid header");
  });

  const workspace = (b: Buffer, masked: string[] = [], sockets: ArchiveEntry[] = []) => all(readWorkspace((p) => (p === "tree" ? Promise.resolve(parts(b)) : tarOf([{ type: "file", path: "x", content: Buffer.from(`content of ${p}`) }]).then((c) => parts(c))), masked, sockets, limits));
  const limits = { bytes: 1_000_000, wait_ms: 5000, volume: "v" };
  it("SBX-10 a hard link gets the content of its target, and a target that is absent is an error", async () => {
    const b = await tarOf([{ type: "file", path: "tree/a", content: Buffer.from("1") }, { type: "link", path: "tree/b", target: "tree/a" }]);
    const hard = change(b, 1024, (h) => { h.write("1", 156); });
    expect((await workspace(hard))[1]).toMatchObject({ type: "file", path: "b", content: Uint8Array.from(Buffer.from("content of tree/a")) });
    await expect(workspace(hard.subarray(1024))).rejects.toThrow("hard link");
  });

  it("SBX-10 reads a hard link after the end of the first archive, and has a limit for the time and the size", async () => {
    const b = await tarOf([{ type: "file", path: "tree/a", content: Buffer.from("1") }, { type: "link", path: "tree/b", target: "tree/a" }, { type: "file", path: "tree/c", content: Buffer.alloc(50_000) }]);
    const hard = change(b, 1024, (h) => { h.write("1", 156); });
    // As Docker does: the second archive waits for the end of the first one.
    let free: () => void = () => undefined;
    const first = new Promise<void>((r) => { free = r; });
    const locked = async (p: string) => {
      if (p !== "tree") { await first; return parts(await tarOf([{ type: "file", path: "a", content: Buffer.from("1") }])); }
      return (async function* () { try { yield* parts(hard); } finally { free(); } })();
    };
    expect((await all(readWorkspace(locked, [], [], { ...limits, wait_ms: 1000 }))).map((e) => e.path)).toEqual(["a", "c", "b"]);
    const silent = () => Promise.resolve((async function* () { yield hard.subarray(0, 100); await new Promise(() => undefined); })());
    await expect(all(readWorkspace(silent, [], [], { ...limits, wait_ms: 100 }))).rejects.toThrow("time limit");
    await expect(all(readWorkspace(() => new Promise(() => undefined), [], [], { ...limits, wait_ms: 100 }))).rejects.toThrow("time limit");
    // The content of a link counts each time, and each entry counts.
    const size = (bytes: number) => all(readWorkspace((p) => Promise.resolve(parts(p === "tree" ? hard : b.subarray(0, 1024))), [], [], { ...limits, bytes, wait_ms: 1000 }));
    await expect(size(50_002 + 3 * 512 - 1)).rejects.toThrow("disk limit");
    await expect(size(50_000)).rejects.toThrow("disk limit");
  });

  it("SBX-10 a hard link is the same thing as its target, and 100,000 of them need little time", async () => {
    const link = (path: string, target: string): TarFile => ({ type: "link", path, target });
    const some = await tarOf([link("tree/s1", "a"), link("tree/s2", "tree/s1"), { type: "file", path: "tree/p1" }, link("tree/p2", "tree/p1")]);
    const as = (type: string) => (h: Buffer) => { h.write(type, 156); };
    expect(await workspace(change(change(change(some, 512, as("1")), 1024, as("6")), 1536, as("1")))).toEqual([
      { type: "link", path: "s1", target: "a" }, { type: "refused", path: "p1", reason: "special-file" }, { type: "link", path: "s2", target: "a" }, { type: "refused", path: "p2", reason: "special-file" },
    ]);
    // A target with a refused name.
    const bad = await tarOf([{ type: "file", path: "tree/a" }, link("tree/b", "tree/a")]);
    expect(await workspace(change(change(bad, 0, (h) => { h[5] = 0xff; }), 512, (h) => { h.write("1", 156); h[162] = 0xff; }))).toEqual([
      { type: "refused", path: "\\xff", reason: "name-not-utf8" }, { type: "refused", path: "b", reason: "name-not-utf8" },
    ]);
    const many = change(await tarOf([{ type: "file", path: "tree/a" }, link("tree/b", "tree/a")]), 512, as("1"));
    const header = many.subarray(512, 1024), large = Buffer.concat([many.subarray(0, 512), ...Array<Buffer>(100_000).fill(header), Buffer.alloc(1024)]);
    const start = performance.now();
    const names = await all(readWorkspace((p) => Promise.resolve(parts(p === "tree" ? large : Buffer.concat([many.subarray(0, 512), Buffer.alloc(1024)]), 65_536)), [], [], { ...limits, bytes: 1e9 }));
    expect(names).toHaveLength(100_001);
    expect(performance.now() - start).toBeLessThan(5000);
  });

  it("SBX-10 an archive that does not have each name is an error", async () => {
    const b = await tarOf([{ type: "file", path: "tree/a" }, { type: "file", path: "tree/b" }]);
    const names = (n: number) => all(readWorkspace(() => Promise.resolve(parts(b)), ["b"], [], { ...limits, names: n }));
    expect(await names(2)).toHaveLength(2);
    await expect(names(3)).rejects.toThrow("has 2 of 3 names");
  });

  it("SBX-4 an exact measurement is necessary only if the lost space can be above the limit", () => {
    const at = (size: number, free: number) => ({ size, free, exact: false });
    expect([at(0, 1000), at(0, 901), at(0, 900), at(0, 899)].map((now) => needsExact(at(700, 1000), now, 800))).toEqual([false, false, false, true]);
    // Not for each byte of a different program.
    expect(needsExact(at(799, 1000), at(0, 950), 800)).toBe(false);
  });

  it("POL-22 the content of a masked path is not in the result, and a socket is", async () => {
    const b = await tarOf([{ type: "file", path: "tree/.env", content: Buffer.from("KEY=1") }, { type: "folder", path: "tree/s" }, { type: "file", path: "tree/s/k", content: Buffer.from("KEY=2") }]);
    expect(await workspace(b, [".env", "s"], [{ type: "refused", path: "x", reason: "special-file" }])).toEqual([
      { type: "file", path: ".env", executable: false, content: new Uint8Array() }, { type: "folder", path: "s" }, { type: "refused", path: "x", reason: "special-file" },
    ]);
  });
});

describe("the files that go into a volume (SBX-2)", () => {
  const checked = (entries: readonly ArchiveEntry[], maskOf?: (p: string) => string | undefined) => all(checkedFiles(archiveOf(entries), never(), "tree", new Map(), maskOf));
  it("SBX-2 makes each folder, and a link stays a link", async () => {
    expect((await checked([file("a/b/c", "1", true), link("l", "/etc/passwd")])).map((f) => [f.type, f.path, f.mode, f.target])).toEqual([
      ["folder", "tree/a", undefined, undefined], ["folder", "tree/a/b", undefined, undefined], ["file", "tree/a/b/c", 0o755, undefined], ["link", "tree/l", undefined, "/etc/passwd"],
    ]);
  });
  it.each<[string, ArchiveEntry[]]>([
    ["a path that leaves the folder", [file("../a")]], ["an absolute path", [file("/a")]], ["a path two times", [file("a"), file("a")]], ["a file below a link", [link("l", "/tmp"), file("l/a")]],
    ["a file below a file", [file("a"), file("a/b")]], ["a link in the place of a folder", [file("a/b"), link("a", "/tmp")]], ["a refused entry", [{ type: "refused", path: "a", reason: "special-file" }]],
    ["a link with no target", [link("a", "")]], ["a backslash", [file("a\\b")]],
  ])("SBX-2 refuses %s", async (_n, entries) => {
    await expect(checked(entries)).rejects.toThrow("invalid");
  });
  it("POL-22 the content of a masked file or folder does not go in", async () => {
    const files = await checked([file(".env", "KEY=1"), file(".harness/tasks/t/verify.sh", "KEY=2"), file("a", "1")], (p) => maskFor(p, new Set()));
    expect(files.map((f) => f.path)).toEqual(["tree/.env", "tree/.harness", "tree/.harness/tasks", "tree/a"]);
    expect(Buffer.concat(files.map((f) => Buffer.from(f.content ?? []))).toString()).toBe("1");
  });
});

describe("the mounts (SBX-2, POL-5, POL-22)", () => {
  const read_only = PROTECTED_PATHS.map((p) => placeOf(p)).filter((p) => p !== undefined);
  const layout = (kinds: Record<string, Kind>, masked: string[] = [], over = {}) => layoutOf({ read_only, masked, places: [], kinds: new Map(Object.entries(kinds)), writable: true, verify: false, ...over });
  const mounts = (l: ReturnType<typeof layout>) => { if (!l.ok) throw new Error(l.reason); return new Map(l.mounts.map((m) => [m.target.replace(/^\/workspace\/?/, ""), m])); };

  it("SBX-2 each protected path has a place, and each folder above is a mount", () => {
    expect(read_only).toHaveLength(PROTECTED_PATHS.length);
    const l = layout({ ".github": "folder", "Jenkinsfile": "file" }), m = mounts(l);
    for (const p of read_only) expect(m.get(p.path)?.read_only, p.path).toBe(true);
    for (const p of [".github", ".gitlab", ""]) expect(m.get(p)?.read_only, p).toBe(false);
    expect(l.ok && l.places.map((p) => p.path)).not.toContain("Jenkinsfile");
    expect(l.ok && l.places.map((p) => p.path)).toContain(".github/workflows");
  });
  it.each(["Jenkinsfile", ".harness", ".github", ".github/workflows", "config", "config/.env"])("SBX-2 a link at %s refuses the start", (path) => {
    expect(layout({ [path]: "link" }, ["config/.env"])).toEqual({ ok: false, reason: "link-in-path" });
  });
  it("POL-5 SBX-2 a different spelling of a protected path is protected, and a link with such a name refuses the start", () => {
    const kinds = (k: Record<string, Kind>) => new Map(Object.entries(k));
    const names = (k: Record<string, Kind>) => spellingsOf(read_only, kinds(k)).map((p) => p.path);
    expect(names({ ".GitHub": "folder", ".GitHub/Workflows": "folder", ".GitHub/Workflows/ci.yml": "file", ".GitHub/x": "file", jenkinsfile: "file", ".Harness": "folder", ".github": "folder", Jenkinsfile: "file", src: "folder" }))
      .toEqual([".GitHub/Workflows", "jenkinsfile", ".Harness"]);
    expect(names({ ".GitHub": "file" })).toEqual([".GitHub"]);
    for (const path of [".Harness", ".GitHub", "JENKINSFILE"]) {
      const k = kinds({ [path]: "link" });
      expect(layoutOf({ read_only: [...read_only, ...spellingsOf(read_only, k)], masked: [], places: [], kinds: k, writable: true, verify: false }), path).toEqual({ ok: false, reason: "link-in-path" });
    }
    expect([maskedBy(["config/.env", "Keys"], "Config/.ENV"), maskedBy(["Keys"], "keys/a"), maskedBy(["a"], "b/a")]).toEqual(["Config/.ENV", "keys", undefined]);
  });
  it("POL-22 a mask is an empty and read-only mount, and its folder cannot move", () => {
    const l = layout({ config: "folder", "config/a": "folder", "config/a/.env": "file", keys: "folder" }, ["config/a/.env", "keys", "keys/k", "absent.pem"]), m = mounts(l);
    expect(m.get("config/a/.env")).toMatchObject({ source: "empty/file", read_only: true });
    expect(m.get("keys")).toMatchObject({ source: "empty/folder", read_only: true });
    expect([m.has("config"), m.has("config/a"), m.has("keys/k")]).toEqual([true, true, false]);
    expect(l).toMatchObject({ masked: ["config/a/.env", "keys"] });
    expect(l.ok && l.places.some((p) => p.path === "absent.pem")).toBe(true);
  });
  it("POL-5 a mask in a protected folder does not make a part of it writable, and a file in the place of a folder is protected", () => {
    const m = mounts(layout({ ".harness": "folder", ".harness/x": "folder", ".harness/x/.env": "file", ".github": "file" }, [".harness/x/.env"]));
    expect([m.get(".harness/x")?.read_only, m.get(".github")?.read_only, m.has(".github/workflows")]).toEqual([true, true, false]);
  });
  it("RUN-3 with no write access, each mount is read-only", () => {
    expect([...mounts(layout({ config: "folder", "config/.env": "file" }, ["config/.env"], { writable: false })).values()].every((x) => x.read_only)).toBe(true);
  });
  it("SBX-2 a place stays a place for the next container", () => {
    const l = layout({ Jenkinsfile: "file", "a.pem": "file" }, ["a.pem"], { places: [{ path: "a.pem", kind: "file" }, { path: "Jenkinsfile", kind: "file" }] });
    expect(l).toMatchObject({ masked: [] });
    expect(mounts(l).get("a.pem")?.read_only).toBe(true);
  });
  it("SBX-2 a pattern that is not one place is not possible", () => {
    expect([placeOf("src/*.ts"), placeOf("**/a"), placeOf("a/**/b"), placeOf("a/**")]).toEqual([undefined, undefined, undefined, { path: "a", kind: "folder" }]);
  });
});

describe("the masks of a session (POL-22)", () => {
  const cases = READ_EXCLUSION_CASES.flatMap((c) => (c.resolution.status === "resolved" && c.resolution.location === "worktree" ? [{ ...c, path: c.resolution.path }] : []));
  it.each(cases)("POL-22 $name: $expected", ({ path, secretFound, expected }) => {
    expect(maskFor(path, new Set(secretFound ? [path] : [])) !== undefined).toBe(expected !== "default-allow");
  });
  it("POL-22 a full folder is one mask, but not a folder that only has the name of a file", () => {
    expect(maskFor(".harness/tasks/t/a", new Set())).toBe(".harness/tasks");
    expect(maskFor("home/.aws/credentials", new Set())).toBe("home/.aws");
    expect(maskFor("config.env/readme", new Set())).toBeUndefined();
  });
});

it("POL-22 finds the real path as the kernel does", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "runotter-resolve-")));
  try {
    const tree = join(root, "tree");
    mkdirSync(join(tree, "src"), { recursive: true });
    mkdirSync(join(tree, "deep"));
    writeFileSync(join(tree, "src/a.ts"), "");
    for (const [name, target] of [["to-src", "src"], ["deep/up", "../src"], ["loop", "loop"], ["out", "/etc"], ["back", join(tree, "src")], ["dead", "src/none"], ["to-top", "."]] as const) symlinkSync(target, join(tree, name));
    const inTree = (path: string) => ({ status: "resolved", location: "worktree", path });
    for (const [asked, real] of [
      ["src/a.ts", "src/a.ts"], ["to-src/a.ts", "src/a.ts"], ["deep/up/../src/a.ts", "src/a.ts"], ["back/a.ts", "src/a.ts"], ["src//./new/x", "src/new/x"], [join(tree, "to-src"), "src"], ["dead", "src/none"],
      [".", "."], ["./", "."], ["src/..", "."], ["deep/up/..", "."], [tree, "."], ["to-top", "."], ["to-top/src/a.ts", "src/a.ts"],
    ] as const) expect(resolvePath(tree, asked), asked).toEqual(inTree(real));
    for (const asked of ["out/passwd", "/etc", "../x", "src/../../x", `${tree}x/a`]) expect(resolvePath(tree, asked), asked).toEqual({ status: "resolved", location: "outside" });
    for (const [asked, reason] of [["loop", "loop"], ["loop/a", "loop"], ["src/none/../a.ts", "not-found"], ["src/a.ts/b", "not-found"], ["", "error"], ["a\0b", "error"]] as const)
      expect(resolvePath(tree, asked), asked).toEqual({ status: "unresolved", reason });
  } finally {
    rmSync(root, { recursive: true });
  }
});
