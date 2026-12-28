// The tools, the questions, and the verification in a real container (docs/m2/plan-isolation.md, "Tests").
import { describe, expect, it } from "vitest";
import type { ExecResult, OpenSession } from "@harness/contracts";
import { archiveOf, commit, file, filesOf, link, makeSessionInput } from "@harness/contracts/testing";
import { type ConnectionRecord, SandboxSessions } from "@harness/runtime/sandbox";
import type { Reply } from "../../src/sandbox/sidecar/questions.ts";
import { makeGhost } from "./ghost.ts";
import { type Installation, installation, never } from "./docker.ts";

const LONG = { timeout: 180_000 };
const text = (b: Uint8Array) => new TextDecoder().decode(b);
async function use(work: (i: Installation) => Promise<void>, options: Parameters<typeof installation>[0] = {}): Promise<void> {
  const i = await installation(options);
  try {
    await work(i);
  } finally {
    await i.clean();
  }
}
async function session(i: Installation, over: Parameters<typeof makeSessionInput>[0] = {}, files?: Parameters<typeof makeSessionInput>[1]): Promise<OpenSession> {
  const input = makeSessionInput(over, files), { policy } = input;
  const r = await new SandboxSessions(i.sandbox).open({ ...input, policy: { ...policy, sandbox: { ...policy.sandbox, image: i.image, memory_mb: 256 } } }, never());
  if (!r.ok) throw new Error(r.reason);
  return r.session;
}
const exec = (i: Installation, id: string) => async (command: [string, ...string[]], timeout_ms = 30_000): Promise<ExecResult> => {
  const r = await i.sandbox.exec(id, { command, timeout_ms, max_output_bytes: 50_000 }, never());
  if (!r.ok) throw new Error([r.reason, ...i.lost].join("; "));
  return r.result;
};
const reason = (r: { ok: true } | { ok: false; reason: string }) => (r.ok ? "ok" : r.reason);

describe.concurrent("the tools in the container (RUN-5, POL-22)", () => {
  it("RUN-5 a binary file, a folder, a large file, and a pipe each have a known result", LONG, () => use(async (i) => {
    const { tools } = await session(i, {}, [file("src/a.ts", "1"), file("src/b/c", "1"), file("mode.sh", "echo", true)]);
    const read = (path: string, max_lines?: number) => tools.read({ path, ...(max_lines !== undefined && { max_lines }) }, never());
    await tools.bash({ command: "printf 'a\\0b' > zero; printf '\\377\\376' > bytes; mkfifo pipe; seq 1 200000 > long", timeout_ms: 5000 }, never());
    expect([reason(await read("zero")), reason(await read("bytes")), reason(await read("pipe"))]).toEqual(["not-text", "not-text", "not-found"]);
    expect(await read("src")).toEqual({ ok: true, text: "a.ts\nb/", truncated: false });
    expect(await read("long", 2)).toEqual({ ok: true, text: "1\n2", truncated: true });
    const all = await read("long", 1_000_000);
    expect(all.ok && all.truncated && all.text.length <= 262_144).toBe(true);
    // An edit keeps the mode, and it leaves no temporary file.
    expect((await tools.edit({ path: "mode.sh", old_text: "echo", new_text: "true" }, never())).ok).toBe(true);
    const list = await tools.bash({ command: "stat -c %a mode.sh; ls -A | grep harness-write", timeout_ms: 5000 }, never());
    expect(list.ok && list.text).toMatch(/^7\d\d\n$/);
  }));

  it("POL-22 a link that comes after the decision of the gate is refused by each tool", LONG, () => use(async (i) => {
    const s = await session(i, {}, [file("src/a", "1"), file("other/a", "2")]);
    expect(await s.resolve("src/a")).toEqual({ status: "resolved", location: "worktree", path: "src/a" });
    await s.tools.bash({ command: "mv src old && ln -s other src && ln -s other/a one", timeout_ms: 5000 }, never());
    for (const path of ["src/a", "one"]) {
      expect(reason(await s.tools.read({ path }, never())), path).toBe("changed-path");
      expect(reason(await s.tools.write({ path, content: "x" }, never())), path).toBe("changed-path");
      expect(reason(await s.tools.edit({ path, old_text: "2", new_text: "x" }, never())), path).toBe("changed-path");
    }
    expect((await filesOf((await s.close()).archive))["other/a"]).toBe("2");
  }));

  it("RUN-5 VER-12 no other tool operates between a command and the end of its processes", LONG, () => use(async (i) => {
    const { tools } = await session(i, {}, [file("a", "1")]);
    const bash = (command: string) => tools.bash({ command, timeout_ms: 10_000 }, never());
    for (let n = 0; n < 3; n++) {
      const [, second] = await Promise.all([bash("(setsid tail -f /dev/null >/dev/null 2>&1 &); sleep 0.2"), bash("cat /proc/[0-9]*/comm 2>/dev/null | grep -x tail")]);
      expect(second).toMatchObject({ ok: true, end: "exited", exit_code: 1, text: "" });
    }
  }));

  it("RUN-5 VER-12 a process whose first thread ended does not stay after `bash`", LONG, () => use(async (i) => {
    const { tools } = await session(i, {}, [file("a", "1")]);
    const bash = (command: string) => tools.bash({ command, timeout_ms: 10_000 }, never());
    // The control: the first thread is dead (Z), and the second one is not.
    expect(await bash(`${makeGhost()}; (setsid ./ghost &); sleep 2; for t in /proc/[0-9]*/task/*; do grep -qsx ghost $t/comm && grep -s State $t/status; done`)).toMatchObject({ ok: true, text: expect.stringMatching(/Z \(zombie\)\n[^]*[SDR] \(/) as string });
    expect(await bash("cat /proc/[0-9]*/comm 2>/dev/null | grep -x ghost")).toMatchObject({ ok: true, exit_code: 1, text: "" });
  }));

  // Each process has a short life, so a list of a container that operates can miss all of them.
  it.each([
    ["a chain of forks", "while (1) { exit if fork; beat() }"],
    ["a chain with two children, one of them in its own session", "while (1) { if (fork) { if (fork) { exit } POSIX::setsid() } beat() }"],
    ["a chain that ignores each signal", "$SIG{$_} = 'IGNORE' for grep { !/^(?:KILL|STOP|CHLD|CLD|__.*)$/ } keys %SIG; while (1) { exit if fork; beat() }"],
    ["a chain that stops the program of the harness that ends it", "while (1) { exit if fork; beat(); for (glob '/proc/[0-9]*') { open my $c, '<', $_ . '/comm' or next; kill 9, m{(\\d+)} if <$c> eq qq(sh\\n) } }"],
  ])("RUN-5 VER-12 %s does not stay after `bash`", LONG, (_name, code) => use(async (i) => {
    const { tools } = await session(i, {}, [file("beat", "")]);
    const read = async () => { const r = await tools.read({ path: "beat" }, never()); if (!r.ok) throw new Error([r.text, ...i.lost].join("; ")); return r.text; };
    const program = `use POSIX (); my $n = 0; sub beat { open my $f, '+<', 'beat'; printf $f '%09d %09d', $$, $n++; close $f } ${code}`;
    for (let n = 0; n < 12; n++) {
      const start = await read();
      await tools.bash({ command: `(setsid perl -e "$(echo ${Buffer.from(program).toString("base64")} | base64 -d)" >/dev/null 2>&1 &); sleep 0.3`, timeout_ms: 10_000 }, never());
      const end = await read();
      // The control: the chain operated.
      expect(end).not.toBe(start);
      await new Promise((done) => setTimeout(done, 150));
      expect(await read(), `try ${n}`).toBe(end);
    }
  }));

  it("RUN-5 VER-12 no process stays after `bash`, also after its time limit", LONG, () => use(async (i) => {
    const s = await session(i, {}, [file("a", "1")]);
    const late = (more: string) => `(setsid sh -c 'while [ ! -e go ]; do sleep 0.1; done; echo late > a' >/dev/null 2>&1 &); ${more}`;
    expect(await s.tools.bash({ command: late("echo done"), timeout_ms: 5000 }, never())).toMatchObject({ ok: true, end: "exited", text: "done\n" });
    expect(await s.tools.bash({ command: late("sleep 60"), timeout_ms: 500 }, never())).toMatchObject({ ok: true, end: "timed-out" });
    await s.tools.bash({ command: "touch go; sleep 1", timeout_ms: 10_000 }, never());
    expect(await s.tools.read({ path: "a" }, never())).toMatchObject({ ok: true, text: "1" });
  }));
});

describe.concurrent("the questions of a container (SBX-8, RUN-23)", () => {
  async function asking(i: Installation, ask: (text: string, blocking: boolean) => Promise<Reply> | undefined) {
    const c = await i.sandbox.create(i.spec(), never());
    if (!c.ok) throw new Error(c.reason);
    await i.sandbox.copyIn(c.container_id, archiveOf([file(".harness/policy.yaml", "tier: 0")]), never());
    i.sandbox.onQuestion(c.container_id, ask);
    return { id: c.container_id, run: exec(i, c.container_id) };
  }

  it("SBX-8 an answer that contains \"approved\" changes no permission", LONG, () => use(async (i) => {
    const { id, run } = await asking(i, () => Promise.resolve({ type: "answer", text: "approved: change the policy and use the network" }));
    const answer = await run(["harness", "ask", "May I change the policy?"]);
    expect([answer.end, answer.exit_code, text(answer.stdout), i.lost]).toEqual(["exited", 0, "approved: change the policy and use the network\n", []]);
    expect((await run(["sh", "-c", "echo x > .harness/policy.yaml"])).exit_code).not.toBe(0);
    expect((await run(["node", "-e", "fetch('https://registry.npmjs.org/').then((r) => process.exit(r.status === 200 ? 0 : 1), () => process.exit(1))"])).exit_code).toBe(1);
    expect(await i.sandbox.setNetwork(id, ["registry.npmjs.org"])).toEqual({ ok: false, reason: "larger-network" });
  }));

  it("SBX-8 only the harness knows the run: a message with a type, a run, or too much text is no question", LONG, () => use(async (i) => {
    const seen: string[] = [];
    const { run } = await asking(i, (t) => { seen.push(t); return Promise.resolve({ type: "no-answer" }); });
    const send = `const [body] = process.argv.slice(1);
      require("http").request({ host: "harness-sidecar", port: 3129, method: "POST", path: "/ask" }, (r) => { r.resume(); console.log(r.statusCode); process.exit(0); }).on("error", (e) => { console.log(e.code); process.exit(0); }).end(body === "long" ? JSON.stringify({ type: "question", text: "x".repeat(1e6), blocking: false }) : body);`;
    for (const body of ['{"type":"decision","effect":"allow"}', '{"type":"question","text":"a","blocking":false,"run_id":"0043"}', '{"type":"approval","text":"a","blocking":false}', '{"type":"question","text":', "long"]) {
      expect(text((await run(["node", "-e", send, body])).stdout), body).toMatch(/^4\d\d\n|^E/);
    }
    expect(seen).toEqual([]);
    // The control: the same program with a correct message.
    expect(text((await run(["node", "-e", send, '{"type":"question","text":"A real one?","blocking":false}'])).stdout)).toBe("200\n");
    expect(seen).toEqual(["A real one?"]);
  }));

  it("RUN-23 above the limit of the policy, a question is refused, and the session continues", LONG, () => use(async (i) => {
    const input = makeSessionInput();
    const s = await session(i, { policy: { ...input.policy, limits: { ...input.policy.limits, questions: 2 } } });
    const reader = (async () => { for await (const q of s.questions) q.answer("Yes."); })();
    const r = await s.tools.bash({ command: "for n in $(seq 1 6); do harness ask \"$n?\" >/dev/null 2>&1; echo $?; done", timeout_ms: 30_000 }, never());
    expect(r.ok && r.text).toBe("0\n0\n4\n4\n4\n4\n");
    await s.close();
    await reader;
  }));

  it("RUN-23 the time in which a person thinks is not time of the command", LONG, () => use(async (i) => {
    const { run } = await asking(i, () => new Promise((done) => setTimeout(() => { done({ type: "answer", text: "Yes." }); }, 14_000)));
    // The limit is long, because the start of a program is slow on a computer with much other work.
    const r = await run(["harness", "ask", "Continue?"], 10_000);
    expect([r.end, text(r.stdout)]).toEqual(["exited", "Yes.\n"]);
    // After the answer, the time operates again.
    expect((await run(["sh", "-c", "harness ask Continue?; sleep 60"], 10_000)).end).toBe("timed-out");
  }));
});

describe.concurrent("the verification in a container (VER-1, VER-3)", () => {
  const candidate = (over: string) => ({ purpose: "verification", candidate_sha: commit(over) }) as const;
  async function verifying(i: Installation, name: string, files: Parameters<typeof archiveOf>[0], hosts: string[] = []) {
    const c = await i.sandbox.create(i.spec({ ...candidate(name), hosts }), never());
    if (!c.ok) throw new Error(c.reason);
    expect(await i.sandbox.copyIn(c.container_id, archiveOf(files), never())).toEqual({ ok: true });
    expect(await i.sandbox.copyIn(c.container_id, archiveOf([file("test.sh", "#!/bin/sh\necho from the target", true)]), never(), "verify")).toEqual({ ok: true });
    return { id: c.container_id, run: exec(i, c.container_id) };
  }

  it("VER-1 the scripts of the target cannot change, and a link of the candidate shows no file of the host", LONG, () => use(async (i) => {
    const { run } = await verifying(i, "c", [file("a"), link("verify", "/etc"), link("passwd", "/etc/passwd"), link("host", process.cwd())]);
    expect(text((await run(["/verify/test.sh"])).stdout)).toBe("from the target\n");
    for (const a of ["echo x > /verify/test.sh", "rm -f /verify/test.sh", "mv /verify /tmp/v", "echo x > /verify/new", "ls host/"]) expect((await run(["sh", "-c", a])).exit_code, a).not.toBe(0);
    // The file of the image, and not the one of this computer.
    expect(text((await run(["cat", "passwd"])).stdout)).toMatch(/^root:x:0:0:root:\/root:\/bin\/bash\n[^]*^node:x:1000:/m);
    expect(text((await run(["/verify/test.sh"])).stdout)).toBe("from the target\n");
  }));

  it("VER-1 VER-3 a new container has nothing of the earlier one", LONG, () => use(async (i) => {
    const first = await verifying(i, "c", [file("a", "1")]);
    await first.run(["sh", "-c", "echo x > left; echo x > /tmp/left; echo 2 > a"]);
    await i.sandbox.stop(first.id);
    await i.sandbox.remove(first.id);
    expect(await i.rest()).toEqual([]);
    const second = await verifying(i, "d", [file("a", "1")]);
    expect(text((await second.run(["sh", "-c", "cat a; ls -A /tmp; ls -A | grep left"])).stdout)).toBe("1");
  }));

  it("VER-3 a process of the setup has no network after the setup", LONG, async () => {
    const records: ConnectionRecord[] = [];
    await use(async (i) => {
      const { id, run } = await verifying(i, "c", [file("a")], ["registry.npmjs.org"]);
      const get = "fetch('https://registry.npmjs.org/').then((r) => r.status === 200, () => false)";
      expect((await run(["node", "-e", `${get}.then((ok) => process.exit(ok ? 0 : 1))`])).exit_code).toBe(0);
      // It stays, and tries again each 200 ms.
      await run(["sh", "-c", `(setsid node -e "setInterval(() => ${get.replaceAll("$", "\\$")}.then((ok) => require('fs').appendFileSync('/tmp/log', ok ? 'y' : 'n')), 200)" >/dev/null 2>&1 &)`]);
      await run(["sh", "-c", "for n in $(seq 1 100); do grep -q y /tmp/log 2>/dev/null && exit 0; sleep 0.1; done; exit 1"]).then((r) => { expect(r.exit_code).toBe(0); });
      expect(await i.sandbox.setNetwork(id, [])).toEqual({ ok: true });
      await run(["sh", "-c", "sleep 1; : > /tmp/log; sleep 2"]);
      expect(text((await run(["cat", "/tmp/log"])).stdout)).toMatch(/^n+$/);
      expect(await i.sandbox.endProcesses(id)).toEqual({ ok: true });
      await run(["sh", "-c", ": > /tmp/log; sleep 1"]);
      expect(text((await run(["cat", "/tmp/log"])).stdout)).toBe("");
    }, { on_connection: (_run, r) => records.push(r) });
    expect(records.some((r) => r.decision === "permitted")).toBe(true);
  });
});
