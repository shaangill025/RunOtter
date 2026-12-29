import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { dirname, join } from "node:path";
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import type { PersonClaims } from "@harness/contracts";
import { SUITE_ORGANIZATION, identitySuite, runSuite } from "@harness/contracts/testing";
import { ConfigurationError, LocalIdentity, MAX_SECONDS, SigningKey, VerifyingKey, readSigningKey, validateToken } from "../src/index.ts";
import { signToken } from "../src/identity/issuer.ts";
import { createSigningKey } from "../src/identity/key.ts";
import { knownKey, makeHome, tempFolder } from "./samples.ts";

const NOW = 1_800_000_000;
const PERSON: PersonClaims = { kind: "person", subject: "me", org_id: "my-co", team_ids: ["core"], roles: ["requester"], scope: ["run.start"], expires_at: NOW + 60 };
const key = (seed = 7) => new SigningKey(createPrivateKey(knownKey(seed)));
const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");

describe("the local token issuer", () => {
  it("IDN-1 IDN-3 SEC-2 passes the contract suite", async () => {
    const results = await runSuite(identitySuite, () => ({ identity: new LocalIdentity(key()), sign: (c) => signToken(key(), c) }));
    expect(results.length).toBe(identitySuite.cases.length);
    expect(results.filter((r) => !r.passed)).toEqual([]);
  });

  it("IDN-3 a header with a different algorithm, key ID, or form is refused, also with a correct signature", () => {
    const raw = createPrivateKey(knownKey());
    const signed = (header: unknown, body = encode(PERSON)) => { const d = `${encode(header)}.${body}`; return `${d}.${sign(null, Buffer.from(d), raw).toString("base64url")}`; };
    const good = { alg: "EdDSA", kid: key().id, typ: "JWT" };
    expect(validateToken(key(), signed(good), NOW)).toEqual({ ok: true, claims: PERSON });
    for (const h of [{ ...good, alg: "none" }, { ...good, alg: "HS256" }, { ...good, kid: key(8).id }, { ...good, jwk: {} }, { alg: "EdDSA", typ: "JWT" }, { typ: "JWT", kid: key().id, alg: "EdDSA" }])
      expect(validateToken(key(), signed(h), NOW), JSON.stringify(h)).toEqual({ ok: false, reason: "signature" });
    expect(validateToken(key(), `${encode({ ...good, alg: "none" })}.${encode(PERSON)}.`, NOW).ok).toBe(false);
    expect(validateToken(key(), signed(good, Buffer.from("not json").toString("base64url")), NOW)).toEqual({ ok: false, reason: "claims" });
  });

  it("IDN-3 a token of a different key, a changed claim, and a second form of the same signature are refused", () => {
    const token = signToken(key(), PERSON);
    const [h = "", b = "", s = ""] = token.split(".");
    expect(validateToken(key(8), token, NOW)).toEqual({ ok: false, reason: "signature" });
    expect(validateToken(key(), `${h}.${encode({ ...PERSON, roles: ["approver"] })}.${s}`, NOW)).toEqual({ ok: false, reason: "signature" });
    for (const other of [`${s}=`, `${s}!`, ` ${s}`, `${s}\n`, s.slice(0, -1), `${s}AA`, ""]) expect(validateToken(key(), `${h}.${b}.${other}`, NOW).ok, JSON.stringify(other)).toBe(false);
    for (const more of [`${token}.x`, `.${token}`, "x".repeat(20_000)]) expect(validateToken(key(), more, NOW)).toEqual({ ok: false, reason: "malformed" });
  });

  it("IDN-3 with a time that is not a number, no token is valid", () => {
    const token = signToken(key(), PERSON);
    for (const now of [Number.NaN, Number.POSITIVE_INFINITY]) expect(validateToken(key(), token, now).ok).toBe(false);
    expect(validateToken(key(), token, NOW + 60)).toEqual({ ok: false, reason: "expired" });
  });

  it("SEC-2 a person token has the roles of org.yaml, the requested scope, and a short life", async () => {
    const id = new LocalIdentity(key());
    const claims = async (r: Parameters<LocalIdentity["issuePersonToken"]>[1]) => { const v = await id.validate(id.issuePersonToken(SUITE_ORGANIZATION, r, NOW), NOW); return v.ok ? v.claims : v.reason; };
    expect(await claims({ subject: "me", scope: ["run.read"] })).toEqual({ ...PERSON, roles: ["requester", "approver"], scope: ["run.read"], expires_at: NOW + 300 });
    for (const subject of ["nobody", "constructor", "__proto__"]) expect(() => id.issuePersonToken(SUITE_ORGANIZATION, { subject, scope: [] }, NOW)).toThrow("is not in org.yaml");
    for (const seconds of [0, -1, 1.5, Number.NaN, MAX_SECONDS + 1]) expect(() => id.issuePersonToken(SUITE_ORGANIZATION, { subject: "me", scope: [], seconds }, NOW)).toThrow("the life of a token");
  });

  it("SEC-2 an agent token that is too old at its start is not made", async () => {
    const id = new LocalIdentity(key());
    expect(await id.issueAgentToken(signToken(key(), PERSON), { agent_id: "a", run_id: "1", team_ids: ["core"], roles: [], scope: [], expires_at: NOW }, NOW)).toEqual({ ok: false, reason: "claims" });
  });
});

describe("the signing key", () => {
  const file = (home: string) => join(home, "keys/signing.pem");
  /** No message contains a part of the key. */
  function refused(home: string, message: string | RegExp): void {
    const secret = knownKey().split("\n")[1] ?? "";
    expect(secret.length).toBeGreaterThan(40);
    try {
      readSigningKey(home);
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigurationError);
      expect((e as Error).message).toMatch(message);
      expect(inspect(e, { depth: 10 })).not.toContain(secret.slice(0, 20));
      return;
    }
    expect.fail("the key was accepted");
  }

  it("SEC-2 a correct key is read, and its object does not show it", () => {
    const k = readSigningKey(makeHome());
    expect(k.id).toBe(key().id);
    expect(inspect(k, { depth: 10, showHidden: true }) + JSON.stringify(k)).not.toMatch(/PRIVATE|302e02/);
    expect(new VerifyingKey(createPrivateKey(knownKey())).id).toBe(k.id);
  });

  it.each([0o644, 0o640, 0o604, 0o620, 0o602])("SEC-2 a key file with the mode %o is refused", (mode) => {
    const home = makeHome();
    chmodSync(file(home), mode);
    refused(home, "other users have a permission");
  });

  it.each([0o755, 0o710, 0o701])("SEC-2 a key folder with the mode %o is refused", (mode) => {
    const home = makeHome();
    chmodSync(join(home, "keys"), mode);
    refused(home, "other users have a permission");
  });

  it("SEC-2 a home folder that others can change is refused", () => {
    const home = makeHome();
    chmodSync(home, 0o777);
    refused(home, "other users can change");
  });

  it("SEC-2 a link is refused in the place of the file, of the key folder, and of the home folder", () => {
    for (const part of ["keys/signing.pem", "keys", ""]) {
      const home = makeHome(), other = join(tempFolder(), "moved");
      const path = join(home, part).replace(/\/$/, "");
      renameSync(path, other);
      symlinkSync(other, path);
      refused(home, /is a link|A link is not permitted/);
    }
  });

  it("SEC-2 a key in a repository is refused, also in a subfolder, a linked worktree, and a bare repository", () => {
    for (const make of [(d: string) => { mkdirSync(join(d, ".git")); }, (d: string) => { writeFileSync(join(d, ".git"), "gitdir: /x"); },
      (d: string) => { writeFileSync(join(d, "HEAD"), "x"); mkdirSync(join(d, "objects")); mkdirSync(join(d, "refs")); }]) {
      const home = makeHome();
      make(dirname(home));
      refused(home, "is in a git repository");
    }
  });

  it("SEC-2 a pipe, a folder, a different kind of key, and damaged text are refused", () => {
    const put = (make: (f: string) => void) => { const home = makeHome(); rmSync(file(home)); make(file(home)); return home; };
    refused(put((f) => { execFileSync("mkfifo", ["-m", "600", f]); }), "not a normal file");
    refused(put((f) => { mkdirSync(f, { mode: 0o700 }); }), "not a normal file");
    refused(put((f) => { writeFileSync(f, generateKeyPairSync("x25519").privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 }); }), "not an Ed25519 key");
    refused(put((f) => { writeFileSync(f, knownKey().replace("END", "EMD"), { mode: 0o600 }); }), "is not a private key");
    refused(put((f) => { writeFileSync(f, "", { mode: 0o600 }); }), "is not a private key");
    refused(put(() => undefined), "absent");
  });

  it("SEC-2 a new key has the mode 0600 also with an open umask, and an existing file or link never changes", () => {
    const home = join(tempFolder(), ".harness"), before = process.umask(0);
    try {
      mkdirSync(home, { mode: 0o700 });
      expect(createSigningKey(home)).toBe(true);
    } finally {
      process.umask(before);
    }
    expect([statSync(file(home)).mode & 0o777, statSync(join(home, "keys")).mode & 0o777]).toEqual([0o600, 0o700]);
    const text = readFileSync(file(home), "utf8");
    expect(createSigningKey(home)).toBe(false);
    expect(readFileSync(file(home), "utf8")).toBe(text);
    expect(readdirSync(join(home, "keys"))).toEqual(["signing.pem"]);
    const target = join(tempFolder(), "absent");
    rmSync(file(home));
    symlinkSync(target, file(home));
    expect(createSigningKey(home)).toBe(false);
    expect(existsSync(target)).toBe(false);
    refused(home, "is a link");
  });
});
