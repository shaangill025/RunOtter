import { once } from "node:events";
import { type AddressInfo, type Socket, connect, createServer } from "node:net";
import { PassThrough } from "node:stream";
import { connect as tlsConnect } from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import { isGitServiceHost } from "@harness/contracts";
import { isPublicAddress } from "../../src/sandbox/sidecar/addresses.ts";
import { readClientHello } from "../../src/sandbox/sidecar/client-hello.ts";
import { type ConnectionRecord, Proxy, type ProxyParts } from "../../src/sandbox/sidecar/proxy.ts";

const u16 = (n: number) => Buffer.from([n >> 8, n & 255]);
const withSize = (b: Buffer) => Buffer.concat([u16(b.length), b]);
const extension = (type: number, value: Buffer) => Buffer.concat([u16(type), withSize(value)]);
const nameExtension = (...names: string[]) => extension(0, withSize(Buffer.concat(names.map((n) => Buffer.concat([Buffer.from([0]), withSize(Buffer.from(n))])))));
function hello(extensions: Buffer, parts = 1): Buffer {
  const body = Buffer.concat([Buffer.from([3, 3]), Buffer.alloc(32), Buffer.from([0]), withSize(Buffer.from([19, 1])), Buffer.from([1, 0]), withSize(extensions)]);
  const message = Buffer.concat([Buffer.from([1, 0]), u16(body.length), body]);
  const size = Math.ceil(message.length / parts);
  return Buffer.concat(Array.from({ length: parts }, (_, i) => Buffer.concat([Buffer.from([22, 3, 1]), withSize(message.subarray(i * size, (i + 1) * size))])));
}

const PUBLIC = "93.184.215.14";
const closers: (() => void)[] = [];
afterEach(() => { for (const c of closers.splice(0)) c(); });

/** A proxy with a false name service and a false host, which sends each byte back. */
async function proxy(over: Partial<ProxyParts> = {}) {
  const records: ConnectionRecord[] = [], lookups: string[] = [], connections: string[] = [];
  const host = createServer((s) => { s.on("error", () => undefined).pipe(s); });
  host.listen(0, "127.0.0.1");
  await once(host, "listening");
  const p = new Proxy({
    hosts: ["registry.example.com"], isGitService: isGitServiceHost, report: (r) => records.push(r),
    connect: (address) => { connections.push(address); return connect((host.address() as AddressInfo).port, "127.0.0.1"); },
    ...over,
    lookup: (h) => { lookups.push(h); return (over.lookup ?? (() => Promise.resolve([PUBLIC])))(h); },
  });
  p.server.listen(0, "127.0.0.1");
  await once(p.server, "listening");
  const sockets: Socket[] = [];
  closers.push(() => { for (const s of sockets) s.destroy(); host.close(); p.server.close(); p.server.closeAllConnections(); });
  const open = async (request: string) => {
    const s = connect((p.server.address() as AddressInfo).port, "127.0.0.1");
    sockets.push(s);
    s.on("error", () => undefined).write(`${request}\r\n\r\n`);
    const [first] = await once(s, "data") as [Buffer];
    return { socket: s, status: Number(first.toString("latin1").split(" ")[1]), text: first.toString("latin1") };
  };
  const recorded = (n = 1) => expect.poll(() => records.length).toBe(n).then(() => records[n - 1]);
  return { p, open, records, lookups, connections, recorded };
}
const to = (host: string, port: string | number = 443) => `CONNECT ${host}:${port} HTTP/1.1\r\nhost: ${host}:${port}`;

describe("the proxy (SBX-3)", () => {
  it("SBX-3 connects only to a host of the list, and to the address that it examined", async () => {
    const x = await proxy();
    const { socket, status } = await x.open(to("registry.example.com"));
    expect(status).toBe(200);
    const sent = hello(nameExtension("registry.example.com"));
    socket.write(sent);
    const [back] = await once(socket, "data") as [Buffer];
    expect(back.equals(sent)).toBe(true);
    socket.destroy();
    expect(await x.recorded()).toEqual({ host: "registry.example.com", decision: "permitted", bytes_up: sent.length, bytes_down: sent.length });
    expect([x.lookups, x.connections]).toEqual([["registry.example.com"], [PUBLIC]]);
  });

  it.each([
    ["a host that is not in the list", to("other.example.com"), "not-permitted"],
    ["an IPv4 address", to(PUBLIC), "form"], ["an IPv6 address", to("[2606:2800::1]"), "form"], ["a number as an address", to("1572395022"), "form"],
    ["a dot at the end", to("registry.example.com."), "form"], ["capital letters", to("Registry.example.com"), "form"], ["a pattern", to("*.example.com"), "form"],
    ["a different port", to("registry.example.com", 80), "port"], ["no port", "CONNECT registry.example.com HTTP/1.1\r\nhost: a", "form"], ["a user name", to("a@registry.example.com"), "form"],
    ["a name below the host", to("a.registry.example.com"), "not-permitted"], ["plain HTTP", "GET http://registry.example.com/ HTTP/1.1\r\nhost: registry.example.com", "method"],
  ])("SBX-3 refuses %s, with no question to the name service", async (_n, request, cause) => {
    const x = await proxy();
    expect((await x.open(request)).status).toBeGreaterThanOrEqual(400);
    expect(await x.recorded()).toMatchObject({ decision: "refused", cause });
    expect([x.lookups, x.connections]).toEqual([[], []]);
  });

  it.each([
    ["169.254.169.254"], ["fd00:ec2::254"], ["10.0.0.1"], ["127.0.0.1"], ["::1"], ["::ffff:10.0.0.1"], ["100.100.100.200"], ["168.63.129.16"], ["192.168.65.254"], ["224.0.0.1"],
  ])("SBX-3 refuses a name with the address %s, also next to a good one", async (address) => {
    const x = await proxy({ lookup: () => Promise.resolve([PUBLIC, address]) });
    expect((await x.open(to("registry.example.com"))).status).toBe(403);
    expect(await x.recorded()).toMatchObject({ cause: "address" });
    expect(x.connections).toEqual([]);
  });

  it("SBX-3 a second and private answer of the name service has no effect", async () => {
    const answers = [[PUBLIC], ["10.0.0.1"]];
    const x = await proxy({ lookup: () => Promise.resolve(answers.shift() ?? []) });
    const { socket } = await x.open(to("registry.example.com"));
    socket.write(hello(nameExtension("registry.example.com")));
    await once(socket, "data");
    expect([x.lookups.length, x.connections]).toEqual([1, [PUBLIC]]);
  });

  it.each([
    ["a different server name", hello(nameExtension("evil.example.com")), "other-server-name"], ["no server name", hello(extension(10, Buffer.alloc(2))), "no-server-name"],
    ["a hidden server name", hello(Buffer.concat([nameExtension("registry.example.com"), extension(0xfe0d, Buffer.alloc(8))])), "hidden-server-name"],
    ["two server names", hello(nameExtension("registry.example.com", "evil.example.com")), "not-tls"], ["a text that is not TLS", Buffer.from("GET / HTTP/1.1\r\n\r\n"), "not-tls"],
  ])("SBX-3 closes a connection with %s before the host gets a byte", async (_n, data, cause) => {
    const x = await proxy();
    const { socket } = await x.open(to("registry.example.com"));
    socket.write(data);
    await once(socket, "close");
    expect(await x.recorded()).toMatchObject({ decision: "refused", cause });
    expect(x.connections).toEqual([]);
  });

  it("SBX-3 closes a connection that sends no complete first message", async () => {
    const x = await proxy({ limits: { start_ms: 50 } });
    const { socket } = await x.open(to("registry.example.com"));
    socket.write(hello(nameExtension("registry.example.com")).subarray(0, 30));
    await once(socket, "close");
    expect(x.connections).toEqual([]);
  });

  it("SBX-3 has a limit for connections and for bytes", async () => {
    const x = await proxy({ limits: { connections: 1, bytes: 1000 } });
    const { socket } = await x.open(to("registry.example.com"));
    expect((await x.open(to("registry.example.com"))).status).toBe(503);
    socket.write(hello(nameExtension("registry.example.com")));
    await once(socket, "data");
    socket.write(Buffer.alloc(2000));
    await once(socket, "close");
    expect(await x.recorded(2)).toMatchObject({ cause: "byte-limit" });
  });

  it("POL-17 VER-3 closes the connections of a removed host, and the list does not become larger", async () => {
    const x = await proxy({ hosts: ["registry.example.com", "b.example.com"] });
    const a = await x.open(to("registry.example.com")), b = await x.open(to("b.example.com"));
    a.socket.write(hello(nameExtension("registry.example.com")));
    b.socket.write(hello(nameExtension("b.example.com")));
    await Promise.all([once(a.socket, "data"), once(b.socket, "data")]);
    const waiting = await x.open(to("registry.example.com"));
    x.p.setHosts(["b.example.com", "new.example.com"]);
    await once(a.socket, "close");
    expect(await x.recorded()).toMatchObject({ host: "registry.example.com", cause: "removed" });
    // This one had an answer before the change, but no connection to the host yet.
    waiting.socket.write(hello(nameExtension("registry.example.com")));
    await once(waiting.socket, "close");
    b.socket.write("more");
    expect(String((await once(b.socket, "data"))[0])).toBe("more");
    for (const h of ["registry.example.com", "new.example.com"]) expect((await x.open(to(h))).status).toBe(403);
    x.p.setHosts([]);
    await once(b.socket, "close");
  });

  it("SBX-3 SBX-5 refuses a Git service that the policy names, and without this rule two accounts look the same", async () => {
    const withRule = await proxy({ hosts: ["github.com", "api.github.com"] });
    for (const h of ["github.com", "api.github.com"]) expect((await withRule.open(to(h))).status).toBe(403);
    expect(withRule.records.map((r) => r.cause)).toEqual(["git-service", "git-service"]);

    // The production program always gives the rule. Here the test turns it off, to show why it is necessary.
    const without = await proxy({ hosts: ["github.com"], isGitService: () => false });
    for (const account of ["owner", "attacker"]) {
      const { socket, status } = await without.open(to("github.com"));
      expect(status).toBe(200);
      socket.write(hello(nameExtension("github.com")));
      await once(socket, "data");
      socket.write(`push to ${account}`);
      await once(socket, "data");
      socket.destroy();
    }
    await without.recorded(2);
    expect(new Set(without.records.map((r) => `${r.host} ${r.decision}`))).toEqual(new Set(["github.com permitted"]));
  });

  it("SBX-3 a name with a control character closes the connection, and a record has a limit", async () => {
    const x = await proxy();
    const s = connect((x.p.server.address() as AddressInfo).port, "127.0.0.1");
    s.on("error", () => undefined).resume().write(`${to("a\u001b[2Jb")}\r\n\r\n`);
    await once(s, "close");
    expect((await x.open(to("a".repeat(3000)))).status).toBe(400);
    expect(await x.recorded()).toMatchObject({ host: "a".repeat(253), cause: "form" });
  });
});

describe("the first message of a TLS client (SBX-3)", () => {
  it("SBX-3 reads the message of a real client, at each point where it can stop", async () => {
    const wire = new PassThrough();
    const client = tlsConnect({ socket: Object.assign(new PassThrough(), { write: (c: Buffer) => wire.write(c) }) as unknown as Socket, servername: "registry.example.com" });
    client.on("error", () => undefined);
    const [data] = await once(wire, "data") as [Buffer];
    client.destroy();
    for (let n = 0; n < data.length; n += 7) expect(readClientHello(data.subarray(0, n)).state).toBe("incomplete");
    expect(readClientHello(data)).toEqual({ state: "complete", server_name: "registry.example.com" });
  });

  it("SBX-3 reads a message in many records", () => {
    expect(readClientHello(hello(nameExtension("a.example.com"), 5))).toEqual({ state: "complete", server_name: "a.example.com" });
  });

  it("SBX-3 a message with false lengths is refused and gives no error", () => {
    const good = hello(nameExtension("a.example.com"));
    for (let i = 5; i < good.length; i++) {
      const bad = Buffer.from(good);
      bad[i] = 255;
      expect(() => readClientHello(bad)).not.toThrow();
    }
    expect(readClientHello(Buffer.concat([Buffer.from([22, 3, 1, 0, 4, 1, 255, 255, 255])])).state).toBe("refused");
  });
});

it("SBX-3 knows which addresses are public", () => {
  for (const a of [PUBLIC, "8.8.8.8", "2606:2800:21f:cb07::1"]) expect(isPublicAddress(a), a).toBe(true);
  for (const a of ["0.0.0.0", "255.255.255.255", "fe80::1%eth0", "64:ff9b::a00:1", "2002:a00:1::", "2001:db8::1", "::", "", "example.com", "010.0.0.1"]) expect(isPublicAddress(a), a).toBe(false);
});
