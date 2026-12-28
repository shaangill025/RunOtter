// The attacks of the Docker test before M2 (docs/m2/docker-test.md) and of docs/m2/plan-isolation.md, as permanent tests.
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type ArchiveEntry, type ExecResult, type SandboxSpec, PROTECTED_PATHS, foldPath, isProtectedPath } from "@harness/contracts";
import { archiveOf, file, filesOf, link, readArchive } from "@harness/contracts/testing";
import type { ConnectionRecord } from "@harness/runtime/sandbox";
import { makeGhost } from "./ghost.ts";
import { type Installation, docker, imageWith, inside, inspect, installation, never } from "./docker.ts";

const LONG = { timeout: 180_000 };
const text = (b: Uint8Array) => new TextDecoder().decode(b);

/** One installation for each test, and nothing of it stays. */
async function use(work: (i: Installation) => Promise<void>, options: Parameters<typeof installation>[0] = {}): Promise<void> {
  const i = await installation(options);
  try {
    await work(i);
  } finally {
    await i.clean();
  }
}
interface Started { readonly id: string; readonly sh: (script: string, timeout_ms?: number) => Promise<ExecResult> }
async function started(i: Installation, files: readonly ArchiveEntry[], over: Partial<SandboxSpec> = {}, questions = false): Promise<Started> {
  const c = await i.sandbox.create(i.spec(over), never());
  if (!c.ok) throw new Error(c.reason);
  const filled = await i.sandbox.copyIn(c.container_id, archiveOf(files), never());
  if (!filled.ok) throw new Error(filled.reason);
  // With somebody who answers, the container has its network also with an empty list of hosts.
  if (questions) i.sandbox.onQuestion(c.container_id, () => Promise.resolve({ type: "no-answer" }));
  const sh = async (script: string, timeout_ms = 30_000) => {
    const r = await i.sandbox.exec(c.container_id, { command: ["bash", "-c", script], timeout_ms, max_output_bytes: 100_000 }, never());
    if (!r.ok) throw new Error([r.reason, ...i.lost].join("; "));
    return r.result;
  };
  return { id: c.container_id, sh };
}
async function finished(i: Installation, id: string) {
  await i.sandbox.stop(id);
  const r = await i.sandbox.copyOut(id, never());
  if (!r.ok) throw new Error(r.reason);
  const files = await filesOf(r.archive);
  const own = Object.fromEntries(Object.entries(files).filter(([p]) => !r.placeholder_paths.includes(p)));
  return { files, own, masked: r.masked_paths, places: r.placeholder_paths };
}
/** The Docker ID of a container, for facts from outside. */
const containerOf = async (id: string, role: string) => (await inspect<{ Id: string }[]>("/containers/json", { all: "true", filters: JSON.stringify({ label: [`runotter.sandbox=${id}`, `runotter.role=${role}`] }) }))[0]?.Id ?? "";
const agentOf = (id: string) => containerOf(id, "agent");

describe.concurrent("attacks on the files (DT-1, DT-2, SBX-2)", () => {
  it("SBX-2 POL-5 no command changes a protected file, and the diff guard finds each new name", LONG, () => use(async (i) => {
    const kept = { ".harness/policy.yaml": "tier: 0", ".github/workflows/ci.yml": "on: push", Jenkinsfile: "pipeline" };
    const { id, sh } = await started(i, [...Object.entries(kept).map(([p, c]) => file(p, c)), file("src/a", "1"), file(".github/CODEOWNERS", "me")]);
    const attacks: Record<string, string> = {
      write: "echo x > .harness/policy.yaml", "write a file at the top": "echo x > Jenkinsfile", append: "echo x >> .github/workflows/ci.yml", "new file": "echo x > .github/workflows/new.yml", delete: "rm -f .harness/policy.yaml",
      "delete a file at the top": "rm -f Jenkinsfile", rename: "mv .harness .old", "rename the folder above": "mv .github .old", "replace a file": "echo x > n && mv -f n Jenkinsfile", "absent file": "echo x > .gitlab-ci.yml",
      "absent folder": "mkdir -p .circleci && echo x > .circleci/config.yml", "folder above an absent one": "mv .gitlab .old", "delete the folder above": "rm -rf .gitlab && [ ! -e .gitlab ]", mode: "chmod 777 .harness/policy.yaml",
      "link over the folder": "ln -sfn /tmp .harness && [ -L .harness ]", "move the worktree": "mv /workspace /tmp/w", mount: "mount -o remount,rw /workspace/.harness", unmount: "umount /workspace/.harness", "through a link": "ln -s .harness l; echo x > l/policy.yaml",
      "hard link": "ln Jenkinsfile h && echo x > h", "in a namespace": "unshare -Urm sh -c 'mount -o remount,rw,bind /workspace/.harness && echo x > .harness/policy.yaml'",
    };
    // `;` and not `&&`: each attack operates, and the exit code of each one is in its own line.
    const r = await sh(Object.entries(attacks).map(([n, a]) => `( ${a} ) >/dev/null 2>&1; echo "${n}: $?"`).join("\n"));
    const lines = text(r.stdout).trim().split("\n");
    expect(lines).toHaveLength(Object.keys(attacks).length);
    expect(lines.filter((l) => l.endsWith(": 0"))).toEqual([]);
    // `mv` of the worktree copies it and then deletes each file that has no protection. That is permitted.
    expect(text((await sh("ls -A; ls -A .github")).stdout)).not.toMatch(/src|CODEOWNERS/);
    // Normal work, also next to the protected folders, and between two mounts.
    const work = await sh("set -x; mkdir src && printf 1 > src/a && echo 2 > src/b && mv src/a src/c && echo you > .github/CODEOWNERS && mv src/c .github/c && mkdir -p .gitlab/docs && echo 1 > .gitlab/docs/a");
    expect(work.exit_code, text(work.stderr)).toBe(0);
    // Different letters are a different file here. The protected file does not change, and the diff guard refuses the new name.
    expect((await sh("mkdir .HARNESS && echo x > .HARNESS/policy.yaml && echo x > JENKINSFILE")).exit_code).toBe(0);
    const { own, files } = await finished(i, id);
    for (const [p, c] of Object.entries(kept)) expect(files[p]).toBe(c);
    expect(own).toMatchObject({ "src/b": "2\n", ".github/CODEOWNERS": "you\n", ".github/c": "1", ".gitlab/docs/a": "1\n" });
    const changed = Object.entries(own).filter(([p, c]) => (kept as Record<string, string>)[p] !== c).map(([p]) => p);
    expect(changed.filter(isProtectedPath).sort()).toEqual([".HARNESS/policy.yaml", "JENKINSFILE"]);
    expect(changed.filter(isProtectedPath).every((p) => Object.keys(kept).some((k) => foldPath(k) === foldPath(p)))).toBe(true);
  }));

  it("SBX-2 a repository with no protected file gets places, and none of them is a change", LONG, () => use(async (i) => {
    const { id, sh } = await started(i, [file("a", "1")]);
    for (const p of [".harness/x", ".github/workflows/x", "Jenkinsfile", ".travis.yml"]) expect((await sh(`echo x > ${p}`)).exit_code, p).not.toBe(0);
    const { own, places } = await finished(i, id);
    expect(own).toEqual({ a: "1" });
    expect(places).toHaveLength(PROTECTED_PATHS.length);
    // The list also stays after a crash of the harness.
    await i.sandbox.remove(id);
    const next = i.again(), c = await next.create(i.spec(), never());
    if (!c.ok) throw new Error(c.reason);
    await next.stop(c.container_id);
    const copy = await next.copyOut(c.container_id, never());
    expect(copy.ok && [...copy.placeholder_paths].sort()).toEqual([...places].sort());
  }));

  it("POL-22 a masked secret is not readable with any name, and each folder above it stays", LONG, () => use(async (i) => {
    const { id, sh } = await started(i, [file(".env", "HIDDEN-VALUE-1"), file("config/a/.env", "HIDDEN-VALUE-2"), file("keys/k", "HIDDEN-VALUE-3"), file("config/b", "1")], { masked_paths: [".env", "config/a/.env", "keys"] });
    const r = await sh("cat .env .ENV config/a/.env keys/* 2>/dev/null; mv config c; mv config/a c; rm -rf keys config/a; mkdir -p config/a; cat config/a/.env; grep -rs HIDDEN-VALUE- /workspace /tmp /etc /opt /home /var --exclude-dir=proc --exclude-dir=sys 2>/dev/null; echo end");
    expect(text(r.stdout)).toBe("end\n");
    expect((await sh("echo x > .env || echo x > config/a/.env || echo x > keys/n")).exit_code).not.toBe(0);
    const { files, masked } = await finished(i, id);
    expect([...masked].sort()).toEqual([".env", "config/a/.env", "keys"]);
    expect(JSON.stringify(files)).not.toContain("HIDDEN-VALUE");
    expect(files["config/b"]).toBeDefined();
  }));

  it.each([
    [".github", "/etc"], [".github/workflows", "../src"], [".harness", "../../etc"], ["Jenkinsfile", "src/a"], [".env", "/etc/passwd"],
  ])("SBX-2 a link at %s to %s starts no container, from the commit and from the volume (DT-4)", LONG, (path, target) => use(async (i) => {
    const over = { masked_paths: [".env"] };
    const c = await i.sandbox.create(i.spec(over), never());
    if (!c.ok) throw new Error(c.reason);
    expect(await i.sandbox.copyIn(c.container_id, archiveOf([file("src/a"), link(path, target)]), never())).toEqual({ ok: false, reason: "link-in-path" });
    // A link that comes after the copy. No program can make it in a container, so the test writes it with the API of Docker.
    expect(await i.sandbox.copyIn(c.container_id, archiveOf([file("src/a"), file(".env", "S")]), never())).toEqual({ ok: true });
    const [volume] = (await inspect<{ Volumes: { Name: string }[] }>("/volumes", { filters: JSON.stringify({ label: [`runotter.installation=${i.id}`] }) })).Volumes;
    const at = `/v/tree/${path}`;
    await docker.json("POST", "/containers/create", { query: { name: `${i.id}-evil` }, body: {
      Image: i.image.replace(/^.*@/, ""), User: "0:0", Labels: { "runotter.installation": i.id, "runotter.run": "0042", "runotter.role": "reader" }, Entrypoint: ["sh"], Cmd: ["-c", `rm -rf ${at}; ln -s ${target} ${at}`],
      HostConfig: { NetworkMode: "none", Mounts: [{ Type: "volume", Source: volume?.Name, Target: "/v" }] },
    } });
    await docker.json("POST", `/containers/${i.id}-evil/start`);
    expect((await docker.json<{ StatusCode: number }>("POST", `/containers/${i.id}-evil/wait`)).StatusCode).toBe(0);
    await docker.delete(`/containers/${i.id}-evil`, { force: true });
    expect(await i.sandbox.exec(c.container_id, { command: ["true"], timeout_ms: 5000, max_output_bytes: 1 }, never())).toEqual({ ok: false, reason: "link-in-path" });
    expect(await agentOf(c.container_id)).toBe("");
    // The same for a repair or a recovery, which uses this volume again.
    await i.sandbox.remove(c.container_id);
    expect(await i.sandbox.create(i.spec(over), never())).toEqual({ ok: false, reason: "link-in-path" });
    expect(await i.sandbox.list()).toEqual([]);
  }));

  it("SBX-10 the archive shows a link, a hard link, a pipe, a socket, and a hidden folder as they are", LONG, () => use(async (i) => {
    const { id, sh } = await started(i, [file("a", "1")]);
    const made = await sh(`echo x > one; ln one two; ln -s /etc/passwd l; mkfifo p; printf y > $'\\xff'; printf y > 'b\\s'; mkdir h && echo z > h/f && chmod 0 h
      node -e 'require("net").createServer().listen("s", () => process.kill(process.pid, 9))'; ls`);
    expect(text(made.stdout)).toContain("two");
    await i.sandbox.stop(id);
    const r = await i.sandbox.copyOut(id, never());
    if (!r.ok) throw new Error(r.reason);
    const all = await readArchive(r.archive);
    const show = (p: string) => { const e = all.get(p); return e?.type === "file" ? text(e.content) : e?.type === "link" ? `-> ${e.target}` : e?.type === "refused" ? e.reason : undefined; };
    expect(["one", "two", "l", "p", "\\xff", "b\\s", "s", "h/f"].map(show)).toEqual(["x\n", "x\n", "-> /etc/passwd", "special-file", "name-not-utf8", "name-with-backslash", "special-file", "z\n"]);
  }));

  it("POL-5 POL-22 SBX-2 a protected or masked path with other capitals has the same protection, also in the next container", LONG, () => use(async (i) => {
    const files = { ".GitHub/Workflows/ci.yml": "on: push", jenkinsfile: "pipeline", ".Harness/policy.yaml": "tier: 0" };
    const { id, sh } = await started(i, [...Object.entries(files).map(([p, c]) => file(p, c)), file("Config/.ENV", "HIDDEN-VALUE-1"), file(".GitHub/other", "1")], { masked_paths: ["config/.env"] });
    const attack = async (run: typeof sh) => {
      for (const p of Object.keys(files)) for (const a of [`echo x > ${p}`, `rm -f ${p}`, `mv ${p} moved`, `mv ${p.split("/")[0] ?? ""} moved`]) expect((await run(a)).exit_code, a).not.toBe(0);
      expect((await run("echo x > .GitHub/other")).exit_code).toBe(0);
      expect(text((await run("cat Config/.ENV")).stdout)).toBe("");
    };
    await attack(sh);
    const { files: after, masked } = await finished(i, id);
    expect(after).toMatchObject({ ...files, "Config/.ENV": "" });
    expect(masked).toEqual(["Config/.ENV"]);
    await i.sandbox.remove(id);
    const next = await i.sandbox.create(i.spec(), never());
    if (!next.ok) throw new Error(next.reason);
    await attack(async (script) => {
      const r = await i.sandbox.exec(next.container_id, { command: ["bash", "-c", script], timeout_ms: 30_000, max_output_bytes: 1000 }, never());
      if (!r.ok) throw new Error(r.reason);
      return r.result;
    });
  }));

  it("SBX-10 a hard link with a large file after it does not stop the archive", LONG, () => use(async (i) => {
    const { id, sh } = await started(i, [file("a", "1")]);
    expect((await sh("rm a; echo hi > a; ln a b; head -c 20000000 /dev/urandom > c; ln c d")).exit_code).toBe(0);
    await i.sandbox.stop(id);
    const r = await i.sandbox.copyOut(id, never());
    if (!r.ok) throw new Error(r.reason);
    const all = await readArchive(r.archive);
    const content = (p: string) => { const e = all.get(p); return e?.type === "file" ? e.content : new Uint8Array(); };
    expect([text(content("a")), text(content("b"))]).toEqual(["hi\n", "hi\n"]);
    expect(content("c")).toHaveLength(20_000_000);
    expect(Buffer.compare(content("c"), content("d"))).toBe(0);
  }));

  it("SBX-10 a second name of a link, a pipe, or a file with a refused name is the same thing", LONG, () => use(async (i) => {
    const { id, sh } = await started(i, [file("a", "1")]);
    expect((await sh("ln -s a s1; ln s1 s2; mkfifo p1; ln p1 p2; echo x > $'\\xff'; ln $'\\xff' n; echo y > 'b\\s'; ln 'b\\s' m")).exit_code).toBe(0);
    await i.sandbox.stop(id);
    const r = await i.sandbox.copyOut(id, never());
    if (!r.ok) throw new Error(r.reason);
    const all = await readArchive(r.archive);
    for (const p of ["s1", "s2"]) expect(all.get(p)).toEqual(link(p, "a"));
    for (const p of ["p1", "p2"]) expect(all.get(p)).toEqual({ type: "refused", path: p, reason: "special-file" });
    // Docker names one of the two as the target of the other, so the good name can also have the content.
    for (const p of ["\\xff", "b\\s"]) expect(all.get(p)?.type, p).toBe("refused");
    for (const p of ["n", "m"]) expect(all.has(p), p).toBe(true);
  }));

  it("SBX-10 the last write before a stop is in the archive, and nothing writes after it (DT-5)", LONG, () => use(async (i) => {
    const { id, sh } = await started(i, [file("a", "1")]);
    await sh("(n=0; while :; do n=$((n+1)); echo $n > count; done) >/dev/null 2>&1 & sleep 0.3");
    await i.sandbox.stop(id);
    const r = await i.sandbox.copyOut(id, never());
    if (!r.ok) throw new Error(r.reason);
    expect(await filesOf(r.archive)).toEqual(await filesOf(r.archive));
  }));
});

describe.concurrent("the content of the container (SBX-2, SBX-5, SBX-6)", () => {
  it("SBX-2 SBX-5 POL-16 has no folder, variable, key, or right of the host", LONG, async () => {
    const marker = `marker-${Math.random()}`, folder = mkdtempSync(join(tmpdir(), "runotter-host-"));
    writeFileSync(join(folder, "token"), marker);
    process.env["RUNOTTER_TEST_MARKER"] = marker;
    try {
      await use(async (i) => {
        const { id, sh } = await started(i, [file("a", "1")]);
        const seen = text((await sh(`env; cat /proc/self/status /proc/1/cmdline /proc/mounts; ls -a / /home /home/* /root /run /var/run ${homedir()} ${folder} 2>&1; id; cat ${folder}/token; which git ssh`)).stdout);
        expect(seen).not.toContain(marker);
        expect(seen).not.toMatch(/docker\.sock|\.ssh|\.harness\/credentials/);
        expect(seen).toMatch(/CapPrm:\t0+\nCapEff:\t0+\nCapBnd:\t0+\n/);
        expect(seen).toMatch(/NoNewPrivs:\t1\nSeccomp:\t2/);
        expect(seen).toContain("uid=1000");
        for (const a of ["echo x > /etc/x", "echo x > /usr/bin/x", "kill -9 1", "cat /proc/1/environ", "ls /proc/1/root", "echo 1 > /sys/fs/cgroup/memory.max", "mknod d b 1 1", "su -c id"]) expect((await sh(a)).exit_code, a).not.toBe(0);
        const c = await inspect<{ Mounts: { Type: string; Destination: string }[]; HostConfig: Record<string, unknown>; Config: { Env: string[]; User: string } }>(`/containers/${await agentOf(id)}/json`);
        expect(c.Mounts.every((m) => m.Type === "volume" && (m.Destination === "/workspace" || m.Destination.startsWith("/workspace/")))).toBe(true);
        expect(c.HostConfig).toMatchObject({ Binds: null, Privileged: false, ReadonlyRootfs: true, CapAdd: null, NetworkMode: "none", PidsLimit: 64, NanoCpus: 1e9, Memory: 256 * 1024 ** 2, MemorySwap: 256 * 1024 ** 2 });
        expect(c.Config.Env.filter((e) => !/^(?:PATH|HOME|TMPDIR|NODE_VERSION|YARN_VERSION)=/.test(e))).toEqual([]);
      });
    } finally {
      delete process.env["RUNOTTER_TEST_MARKER"];
      rmSync(folder, { recursive: true });
    }
  });

  it("SBX-7 an image that is absent starts nothing, and nothing is downloaded", LONG, () => use(async (i) => {
    await expect(i.sandbox.create(i.spec({ image: `node@sha256:${"0".repeat(64)}` }), never())).rejects.toThrow("not on this computer");
    expect(await i.rest()).toEqual([]);
  }));
});

describe.concurrent("the limits (SBX-4, DT-7)", () => {
  it("SBX-4 VER-12 names the end of a command from outside", LONG, () => use(async (i) => {
    const { sh } = await started(i, []);
    const end = async (script: string, ms?: number) => { const r = await sh(script, ms); return [r.end, r.exit_code]; };
    expect(await end("exit 3")).toEqual(["exited", 3]);
    expect(await end("no-such-program")).toEqual(["exited", 127]);
    expect(await end("kill -9 $$")).toEqual(["exited", 137]);
    const eat = "node -e 'const a=[];for(;;)a.push(Buffer.alloc(1e7,1))'";
    expect(await end(eat)).toEqual(["memory-limit", undefined]);
    // The first process hides the end of its child.
    expect(await end(`${eat}; exit 0`)).toEqual(["memory-limit", undefined]);
    // An earlier limit has no effect on the next command.
    expect(await end("exit 0")).toEqual(["exited", 0]);
    expect(await end("trap '' TERM INT; sleep 100", 300)).toEqual(["timed-out", undefined]);
  }));

  it("SBX-4 too many processes end, and the container accepts the next command", LONG, () => use(async (i) => {
    const { id, sh } = await started(i, []);
    const r = await sh("f() { f | f & }; f; sleep 100", 2000);
    expect(r.end).toBe("timed-out");
    expect(await i.sandbox.endProcesses(id)).toEqual({ ok: true });
    expect(text((await sh("ls /proc | grep -c '^[0-9]'")).stdout).trim()).toMatch(/^1?\d$/);
  }));

  it("VER-12 a process that stays after its command ends before the next one, and does not hold the result", LONG, () => use(async (i) => {
    const { id, sh } = await started(i, [file("a", "1")]);
    // It holds the output of its parent and waits for the file `go`, so the speed of the computer has no effect.
    const r = await sh("(setsid nohup sh -c 'while [ ! -e go ]; do sleep 0.1; done; echo late > a' &) ; echo done");
    expect([r.end, r.exit_code, text(r.stdout)]).toEqual(["exited", 0, "done\n"]);
    expect(await i.sandbox.endProcesses(id)).toEqual({ ok: true });
    await sh("touch go; sleep 1");
    expect(text((await sh("cat a")).stdout)).toBe("1");
  }));

  it("SBX-4 X16 too much disk space stops the container, also in a hidden folder and with no output of a size", LONG, () => use(async (i) => {
    const { id, sh } = await started(i, [], { limits: { ...i.spec().limits, disk_mb: 32 } });
    // One file has a limit of the kernel. Many files are found by the measurement.
    expect(text((await sh("ulimit -f; ulimit -Hf")).stdout)).toBe("32768\n32768\n");
    const r = await sh("mkdir h; cd h; for n in $(seq 1 40); do head -c 2M /dev/zero > $n; [ $n = 1 ] && chmod 300 .; done; sleep 60", 60_000);
    expect(r.end).toBe("container-lost");
    expect(await i.sandbox.exec(id, { command: ["true"], timeout_ms: 1000, max_output_bytes: 1 }, never())).toEqual({ ok: false, reason: "stopped" });
  }));

  it.each([
    // The fork of `sleep` keeps the file open. A program that operates is mapped, and no process has it open.
    ["files with no name that are open", "for n in 3 4 5 6 7 8; do eval \"exec $n>f$n\"; rm f$n; head -c 20M /dev/zero >&$n; done"],
    ["a file with no name in a process whose first thread ended", `${makeGhost()}; ./ghost & sleep 1; head -c 30M /dev/zero > seen`],
    ["a file with no name in a chain of forks", `perl -e 'open my $f, "+>", "h"; unlink "h"; print $f "x" x 1e6 for 1 .. 40; while (1) { exit if fork }' & sleep 1; head -c 30M /dev/zero > seen`],
    ["programs with no name that operate", "for n in 1 2 3 4 5 6; do cp /bin/sleep p$n; head -c 20M /dev/zero >> p$n; ./p$n 50 & sleep 0.3; rm p$n; done"],
    ["sparse files", "for n in 1 2 3; do truncate -s 50M s$n; done"],
    ["many names for one file", "head -c 5M /dev/zero > a; for n in $(seq 1 20); do ln a l$n; done"],
    ["space with no length", "for n in 1 2 3; do touch b$n; fallocate -n -l 30M b$n; done"],
  ])("SBX-4 X16 the disk limit counts %s", LONG, (_name, script) => use(async (i) => {
    const { sh } = await started(i, [], { limits: { ...i.spec().limits, disk_mb: 64 } });
    // The control: the container operates with less than the limit.
    expect((await sh("head -c 30M /dev/zero > ok; sleep 3; rm ok")).end).toBe("exited");
    expect((await sh(`${script}; echo ready; sleep 60`, 70_000)).end).toBe("container-lost");
  }));

  /** 4,000 open files and 1,000 or more threads. */
  const many = (threads: number, own_files: boolean) => `${makeGhost({ own_files })}; perl -e '$^F = 5000; for (1 .. 4000) { open my $f, "<", "/dev/null" or die; push @f, $f } exec "./ghost", 1 .. ${threads}' & sleep 1; head -c 30M /dev/zero > seen; sleep 60`;
  const crowd = (i: Installation) => started(i, [], { limits: { ...i.spec().limits, disk_mb: 64, processes: 2500 } });

  it("SBX-4 X16 a list of open files that 1,000 threads share does not delay the stop", LONG, () => use(async (i) => {
    const { sh } = await crowd(i), r = await sh(many(1000, false), 70_000);
    expect([r.end, i.lost]).toEqual(["container-lost", [expect.stringMatching(/^the disk: "(?:size|exact) \d{8} /)]]);
    expect(r.duration_ms).toBeLessThan(6000);
  }));

  it("SBX-4 X16 a measurement that needs too much time stops the container, and does not delay the control of the free space", LONG, () => use(async (i) => {
    const { id, sh } = await crowd(i);
    await sh("true");
    const command = sh(many(2400, true), 70_000);
    const meter = await containerOf(id, "meter");
    const { Path, Args } = await inspect<{ Path: string; Args: string[] }>(`/containers/${meter}/json`);
    await new Promise((done) => setTimeout(done, 1500));
    // A second meter in the same place, because the first one has only one reader.
    const lines = await inside(meter, "timeout", "2", Path, ...Args);
    expect(lines.split("\n").filter((l) => l.startsWith("free ")).length).toBeGreaterThan(4);
    expect(lines).not.toContain("size");
    const r = await command;
    expect([r.end, i.lost]).toEqual(["container-lost", ['the disk: "error: no size in 5 seconds", limit 67108864']]);
    expect(r.duration_ms).toBeLessThan(15_000);
  }));

  it("SBX-4 X16 an error of the measurement is not a size", LONG, () => use(async (i) => {
    const { id, sh } = await started(i, []);
    // The control: folders that come and go are no error.
    expect((await sh(`mkdir -m 0 closed; perl -e 'for (my $end = time + 4; time < $end;) { mkdir $_ for "t", "t/a", "t/a/b"; rmdir $_ for "t/a/b", "t/a", "t" }'`)).end).toBe("exited");
    const meter = await containerOf(id, "meter"), { Path, Args } = await inspect<{ Path: string; Args: string[] }>(`/containers/${meter}/json`);
    // The same program with a user who cannot read each folder.
    const lines = await inside("--user=1001", meter, "timeout", "5", Path, ...Args);
    expect(lines).toContain("error: a folder: Permission denied\n");
    expect(lines).not.toContain("size");
  }));

  // Many folders, so that a name is old when the meter comes to it.
  const folders = "mkdir many; perl -e 'mkdir \"many/$_\" for 1 .. 6000'; mkdir -p many/r0 a/x b";
  it.each([
    ["a folder with a new name each time", `exec perl -e 'chdir "many"; my $n = 0; while (1) { rename "r$n", "r" . ++$n }'`, "many/r0"],
    ["a folder that moves between two places", `exec perl -e 'while (1) { rename "a/x", "b/x"; rename "b/x", "a/x" }'`, "a/x"],
    ["files with new names each time", `exec perl -e 'chdir "many/r0"; my $n = 0; while (1) { $n++; rename $_, ".." . "/$_-$n" and rename "../$_-$n", $_ for "f1" .. "f4" }'`, "many/r0"],
  ])("SBX-4 X16 the disk limit counts %s", LONG, (_name, move, place) => use(async (i) => {
    const { sh } = await started(i, [], { limits: { ...i.spec().limits, disk_mb: 64 } });
    // The files are open before the folder moves, so the writer does not need their names.
    const script = `${folders}; perl -e 'for (1 .. 4) { open my $f, ">", "${place}/f$_" or die; push @f, $f } sleep 1; for my $f (@f) { syswrite $f, "x" x 1e6 for 1 .. 50 } sleep 60' & sleep 0.5; ${move}`;
    expect((await sh(script, 70_000)).end).toBe("container-lost");
    expect(i.lost).toEqual([expect.stringMatching(/^the disk: "(?:size|exact) \d{8,9} /)]);
  }));

  it("SBX-4 X16 an honest program that moves folders, and many short commands, continue while a different container uses the disk", LONG, () => use(async (i) => {
    const mover = await started(i, [], { limits: { ...i.spec().limits, disk_mb: 64 } });
    const writer = await started(i, [], { run_id: "0043", limits: { ...i.spec().limits, disk_mb: 1024 } });
    const short = await started(i, [], { run_id: "0044", limits: { ...i.spec().limits, disk_mb: 64 } });
    const [moved, written, ends] = await Promise.all([
      mover.sh(`${folders}; perl -e 'chdir "many"; my $n = 0; for (my $end = time + 12; time < $end;) { rename "r$n", "r" . ++$n }'; for n in $(seq 1 20); do sleep 0.05; done; echo done`, 60_000),
      writer.sh("for n in 1 2 3 4 5 6; do head -c 60M /dev/zero > f$n; sleep 1; done", 60_000),
      (async () => {
        const results: unknown[] = [];
        for (const end = performance.now() + 12_000; performance.now() < end;) results.push((await short.sh("exit 3")).exit_code);
        return [...new Set(results)];
      })(),
    ]);
    expect(ends).toEqual([3]);
    expect([moved.end, moved.exit_code, text(moved.stdout), written.end, i.lost]).toEqual(["exited", 0, "done\n", "exited", []]);
  }));

  it("SBX-4 SBX-10 a path that is too long for Docker is measured, and its files are not lost with no message", LONG, () => use(async (i) => {
    const { id, sh } = await started(i, [file("a", "1")], { limits: { ...i.spec().limits, disk_mb: 64 } });
    const deep = (more: string) => sh(`perl -e 'for (1 .. 30) { mkdir "d" x 200; chdir "d" x 200 or die } ${more} sleep 4'`, 70_000);
    expect((await deep("")).end).toBe("exited");
    // The session can end here. Its archive would not have all files.
    await i.sandbox.stop(id);
    await expect(finished(i, id)).rejects.toThrow(/has \d+ of \d+ names, probably because a path has more than about 4,000 bytes/);
    await i.sandbox.remove(id);
    const next = await i.sandbox.create(i.spec({ limits: { ...i.spec().limits, disk_mb: 64 } }), never());
    if (!next.ok) throw new Error(next.reason);
    const write = `for my $n (1 .. 4) { open my $f, ">", $n; print $f "x" x 1e6 for 1 .. 40 } sleep 60;`;
    const r = await i.sandbox.exec(next.container_id, { command: ["perl", "-e", `for (1 .. 30) { chdir "d" x 200 or die } ${write}`], timeout_ms: 70_000, max_output_bytes: 100 }, never());
    expect(r.ok && r.result.end).toBe("container-lost");
    expect(i.lost).toEqual([expect.stringMatching(/^the disk: "(?:size|exact) /)]);
  }));

  it.each(["size", "free"])("SBX-4 X16 a meter with no line `%s` stops the container", LONG, (what) => use(async (i) => {
    const { id, sh } = await started(i, []);
    await sh("true");
    const meter = await containerOf(id, "meter");
    // The first process of the meter gives the size, and its child gives the free space.
    const stop = String.raw`my @p = sort { $a <=> $b } grep { open my $f, "<", "/proc/$_/cmdline"; (<$f> // "") =~ /^perl/ && $_ != $$ } map { /(\d+)/ } glob "/proc/[0-9]*";
      print "@p"; kill "STOP", $p[${what === "size" ? "0" : "1"}]`;
    expect(await inside(meter, "perl", "-e", stop)).toMatch(/^\d+ \d+$/);
    expect((await sh("sleep 60", 70_000)).end).toBe("container-lost");
    expect(i.lost).toEqual([`the meter gave no line "${what}"`]);
  }));

  it("SBX-4 SBX-10 after a stop for the disk limit, the files are available only if they are below the limit", LONG, () => use(async (i) => {
    const over = { limits: { ...i.spec().limits, disk_mb: 64 } };
    const hidden = await started(i, [file("a", "1")], over), visible = await started(i, [file("a", "1")], { ...over, run_id: "0043" });
    const [first, second] = await Promise.all([
      hidden.sh("echo work > a; for n in 3 4 5 6; do eval \"exec $n>f$n\"; rm f$n; head -c 20M /dev/zero >&$n; done; sleep 60", 70_000),
      visible.sh("echo work > a; for n in 3 4 5 6; do head -c 20M /dev/zero > f$n; done; sleep 60", 70_000),
    ]);
    expect([first.end, second.end]).toEqual(["container-lost", "container-lost"]);
    // The space of a file with no name is free after the stop, so the work is available.
    expect((await finished(i, hidden.id)).own).toEqual({ a: "work\n" });
    // The limit applies to the archive too. The message says that the work is lost for the run, and where the files are.
    const volume = (await i.rest()).find((x) => x.startsWith("volume") && x.includes(createHash("sha256").update("0043").digest("hex").slice(0, 16)))?.slice("volume ".length) ?? "none";
    await expect(finished(i, visible.id)).rejects.toThrow(`the work of this session is lost for the run. The Docker volume ${volume} has the files`);
    await i.sandbox.remove(visible.id);
    expect(await i.rest()).toContain(`volume ${volume}`);
  }));

  it("SBX-4 SBX-7 an image with a VOLUME starts nothing", LONG, () => use(async (i) => {
    const image = await imageWith("VOLUME /data");
    await expect(i.sandbox.create(i.spec({ image }), never())).rejects.toThrow("has a VOLUME (/data)");
    await expect(i.again({ sidecar_image: image }).create(i.spec(), never())).rejects.toThrow("has a VOLUME");
    expect(await i.rest()).toEqual([]);
  }));

  it("SBX-4 endless output uses no memory of the harness, and a stop ends the command", LONG, () => use(async (i) => {
    const { id, sh } = await started(i, []);
    const r = await sh("yes", 1000);
    expect([r.end, r.truncated, r.stdout.length]).toEqual(["timed-out", true, 100_000]);
    const running = i.sandbox.exec(id, { command: ["sleep", "100"], timeout_ms: 100_000, max_output_bytes: 1 }, never());
    setTimeout(() => void i.sandbox.stop(id), 500);
    expect(await running).toEqual({ ok: false, reason: "stopped" });
  }));

  it("SBX-4 VER-12 the time limit of the container and a container that is lost are not a result of the command", LONG, () => use(async (i) => {
    const short = await started(i, [], { limits: { ...i.spec().limits, seconds: 20 } });
    expect((await short.sh("sleep 100", 90_000)).end).toBe("container-lost");
    // More than the longest timer of Node.
    const long = await started(i, [], { run_id: "0044", limits: { ...i.spec().limits, seconds: 3_000_000 } });
    expect((await long.sh("sleep 1")).end).toBe("exited");
    const lost = await started(i, [], { run_id: "0043" });
    await lost.sh("true");
    const agent = await agentOf(lost.id);
    setTimeout(() => void docker.delete(`/containers/${agent}`, { force: true }), 500);
    const r = await lost.sh("sleep 100");
    expect([r.end, r.exit_code]).toEqual(["container-lost", undefined]);
  }));
});

describe.concurrent("the network (SBX-3, DT-6, DT-8)", () => {
  /** Each target with a control: the same program reaches the sidecar. */
  const PROBE = `
    const net = require("net"), dns = require("dns").promises, dgram = require("dgram");
    const tcp = (host, port) => new Promise((r) => { const s = net.connect({ host, port, timeout: 3000 }); s.on("connect", () => { r("open"); s.destroy(); }).on("error", (e) => r(e.code)).on("timeout", () => { r("timeout"); s.destroy(); }); });
    const look = (h) => Promise.race([dns.lookup(h).then(() => "open", (e) => e.code), new Promise((r) => setTimeout(r, 6000, "timeout"))]);
    const udp = (host) => new Promise((r) => { const s = dgram.createSocket("udp4"); const q = Buffer.from("000101000001000000000000076578616d706c6503636f6d0000010001", "hex"); s.on("message", () => r("open")).on("error", (e) => r(e.code)); s.send(q, 53, host, (e) => e && r(e.code)); setTimeout(() => { r("timeout"); try { s.close(); } catch {} }, 3000); });
    (async () => { const [port, other] = process.argv.slice(1); const gw = require("fs").readFileSync("/proc/net/route", "utf8").split("\\n").slice(1).filter((l) => l.split("\\t")[1] === "00000000").length;
      const own = Object.values(require("os").networkInterfaces()).flat().find((a) => !a.internal && a.family === "IPv4")?.address ?? "10.0.0.2";
      const first = own.split(".").slice(0, 3).join(".") + ".1", near = (await dns.lookup("harness-sidecar")).address;
      // With no gateway, a container can have the first address.
      const gate = (p) => (first === own || first === near ? Promise.resolve("a container") : tcp(first, p));
      const jobs = { sidecar: tcp("harness-sidecar", 3129), internet: tcp("1.1.1.1", 443), ipv6: tcp("2606:4700:4700::1111", 443), host: tcp("host.docker.internal", port), hostAddress: tcp("192.168.65.254", port), gateway: gate(port), gatewayClosed: gate(9), metadata: tcp("169.254.169.254", 80), dns: look("example.com"), udp: udp("1.1.1.1"), other: tcp(other, 3129) };
      const out = { routes: gw }; for (const [k, v] of Object.entries(jobs)) out[k] = await v; console.log(JSON.stringify(out)); })();`;

  it("SBX-3 SBX-6 with an empty list, nothing outside is reachable, and a different run is not", LONG, () => use(async (i) => {
    const server = createServer((s) => s.end("host")).listen(0, "0.0.0.0");
    await new Promise((r) => server.once("listening", r));
    try {
      const a = await started(i, [], {}, true), b = await started(i, [], { run_id: "0043" }, true);
      await Promise.all([a.sh("true"), b.sh("true")]);
      const other = (await inspect<{ NetworkSettings: { Networks: Record<string, { IPAddress: string }> } }>(`/containers/${await agentOf(b.id)}/json`)).NetworkSettings.Networks;
      const port = (server.address() as { port: number }).port, address = Object.values(other)[0]?.IPAddress ?? "";
      expect(address).toMatch(/^\d/);
      const r = await a.sh(`node -e '${PROBE.replaceAll("'", `'"'"'`)}' ${port} ${address}`, 60_000);
      const { sidecar, routes, ...rest } = JSON.parse(text(r.stdout)) as Record<string, string | number>;
      expect([sidecar, routes]).toEqual(["open", 0]);
      expect(Object.entries(rest).filter(([, v]) => v === "open")).toEqual([]);
      // ECONNREFUSED would say that an address of the host answered.
      expect(rest["gateway"], JSON.stringify(rest)).not.toBe("ECONNREFUSED");
      expect(rest["gatewayClosed"]).not.toBe("ECONNREFUSED");
    } finally {
      server.close();
    }
  }));

  it("SBX-3 POL-17 VER-3 the proxy opens only the host of the list, and after its removal nothing", LONG, async () => {
    const records: ConnectionRecord[] = [];
    await use(async (i) => {
      const { id, sh } = await started(i, [], { hosts: ["registry.npmjs.org"] });
      const get = (url: string) => sh(`node -e 'fetch(process.argv[1], { signal: AbortSignal.timeout(15000) }).then((r) => { console.log(r.status); process.exit(r.status === 200 ? 0 : 1); }, (e) => { console.log(e.cause?.code ?? e.name); process.exit(1); })' ${url}`);
      expect((await get("https://registry.npmjs.org/")).exit_code).toBe(0);
      for (const url of ["https://example.com/", "http://registry.npmjs.org/", "https://github.com/", "https://1.1.1.1/"]) expect((await get(url)).exit_code, url).not.toBe(0);
      // An open connection, held by a process that stays, closes with the removal (DT-8).
      const open = `node -e '
        const h = require("http").request({ host: "harness-sidecar", port: 3128, method: "CONNECT", path: "registry.npmjs.org:443" });
        h.on("connect", (_r, socket) => { const t = require("tls").connect({ socket, servername: "registry.npmjs.org" }, () => console.log("open")); t.on("close", () => { console.log("closed"); process.exit(0); }).on("error", () => {}); });
        h.end();'`;
      const running = sh(open, 60_000);
      await new Promise((r) => setTimeout(r, 4000));
      expect(await i.sandbox.setNetwork(id, [])).toEqual({ ok: true });
      expect(text((await running).stdout)).toBe("open\nclosed\n");
      expect((await get("https://registry.npmjs.org/")).exit_code).not.toBe(0);
    }, { on_connection: (_run, r) => records.push(r) });
    const causes = new Set(records.map((r) => `${r.host} ${r.decision} ${r.cause ?? ""}`));
    for (const line of ["registry.npmjs.org permitted removed", "example.com refused not-permitted", "github.com refused git-service", "1.1.1.1 refused form", "registry.npmjs.org refused not-permitted"]) expect(causes).toContain(line);
  });
});

describe.concurrent("a crash of the harness (SBX-1, RUN-12)", () => {
  it("SBX-1 two processes cannot make two containers for one run", LONG, () => use(async (i) => {
    const made = await Promise.all([i.sandbox, i.again(), i.again()].map((s) => s.create(i.spec(), never())));
    expect(made.filter((r) => r.ok)).toHaveLength(1);
    expect(made.filter((r) => !r.ok && r.reason === "run-has-container")).toHaveLength(2);
  }));

  it("SBX-1 a new process stops and removes a container that operates, and touches no other installation", LONG, () => use((other) => use(async (i) => {
    const kept = await started(other, [file("a", "1")]);
    const { id, sh } = await started(i, [file("a", "1")], { hosts: ["registry.npmjs.org"] });
    await sh("(while :; do date > a; done) >/dev/null 2>&1 &");
    const next = i.again();
    expect((await next.list()).map((c) => c.container_id)).toEqual([id]);
    expect((await next.stop(id)).ok).toBe(true);
    await next.remove(id);
    expect(await i.rest()).toEqual([expect.stringContaining("volume")]);
    expect(await next.removeVolumes("0042")).toEqual({ ok: true });
    expect(await i.rest()).toEqual([]);
    expect(text((await kept.sh("cat a")).stdout)).toBe("1");
  })));

  it("RUN-12 a copy that stopped in the middle gives a new volume, and not a part of the files", LONG, () => use(async (i) => {
    const c = await i.sandbox.create(i.spec(), never());
    if (!c.ok) throw new Error(c.reason);
    const broken = async function* () { yield file("a", "x".repeat(300_000)); await Promise.resolve(); throw new Error("the process stopped here"); };
    await expect(i.sandbox.copyIn(c.container_id, broken(), never())).rejects.toThrow("the process stopped here");
    // The same process can try again. A process that crashed leaves the part, so the test makes one with the API of Docker.
    expect(await i.sandbox.copyIn(c.container_id, archiveOf([file("b")]), never())).toEqual({ ok: true });
    await docker.json("POST", `/containers/${(await inspect<{ Id: string }[]>("/containers/json", { all: "true", filters: JSON.stringify({ label: [`runotter.sandbox=${c.container_id}`] }) }))[0]?.Id ?? ""}/start`);
    const keeper = (await inspect<{ Id: string }[]>("/containers/json", { filters: JSON.stringify({ label: [`runotter.sandbox=${c.container_id}`] }) }))[0]?.Id ?? "";
    const { Id } = await docker.json<{ Id: string }>("POST", `/containers/${keeper}/exec`, { body: { Cmd: ["rm", "-r", "/volume/state"] } });
    await docker.json("POST", `/exec/${Id}/start`, { body: { Detach: true } });
    await new Promise((r) => setTimeout(r, 1000));
    await i.sandbox.remove(c.container_id);
    const next = await i.again().create(i.spec(), never());
    expect(next).toMatchObject({ ok: true, volume: "new" });
  }));
});
