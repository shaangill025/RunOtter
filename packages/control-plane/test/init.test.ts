import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { ROLES } from "@harness/contracts";
import { START, commit, hash } from "@harness/contracts/testing";
import { type InitRequest, initOrganization, openControlPlane, readOrganization } from "../src/index.ts";
import { tempFolder } from "./samples.ts";

const FILES = ["keys/signing.pem", "policy/organization.yaml", "org.yaml"];
const request = (over: Partial<InitRequest> = {}): InitRequest => ({ home: join(tempFolder(), ".harness"), org: "my-co", team: "core", person: "me", now: START, ...over });
const content = (home: string) => FILES.map((f) => (existsSync(join(home, f)) ? readFileSync(join(home, f), "utf8") : undefined));

describe("initOrganization", () => {
  it("ORG-7 makes one organization, one team, one person with all roles, the waiver, the key, and a policy with each limit", async () => {
    const r = request({ image: `sandbox@${hash("image")}` });
    expect(initOrganization(r).created).toEqual(FILES.map((f) => join(r.home, f)));
    expect(readOrganization(r.home)).toEqual({
      schema_version: 1, org: "my-co", teams: [{ id: "core", members: ["me"] }], roles: { me: [...ROLES] }, repositories: [], profile: "local",
      exceptions: [{ rule: "approver-differs-from-requester", waived: true, owner: "me", expires: "2027-07-03" }],
    });
    expect([r.home, ...FILES.map((f) => join(r.home, f))].map((f) => statSync(f).mode & 0o777)).toEqual([0o700, 0o600, 0o600, 0o600]);
    const { client, personToken } = openControlPlane(r.home, () => START);
    const p = await client.compilePolicy(personToken({ subject: "me", scope: ["run.start"] }), { team_id: "core", repository: "billing", commit: commit("t"), policy_text: "schema_version: 2\nnetwork: { hosts: [a.example.com] }" });
    // The list of a repository alone never opens the network.
    expect(p).toMatchObject({ ok: true, value: { network: { hosts: [], check_hosts: [] }, server_tools: [] } });
  });

  it("ORG-7 without an image, the notes say so and no policy can be compiled", async () => {
    const r = request();
    expect(initOrganization(r).notes.join("\n")).toContain("has no sandbox.image");
    const { client, personToken } = openControlPlane(r.home, () => START);
    expect(await client.compilePolicy(personToken({ subject: "me", scope: ["run.start"] }), { team_id: "core", repository: "billing", commit: commit("t"), policy_text: "schema_version: 2" }))
      .toMatchObject({ ok: false, reason: "invalid", detail: expect.stringContaining("no value for sandbox.image.") as string });
  });

  it("ORG-7 changes no file that exists, and completes a part of the files", () => {
    const r = request();
    initOrganization(r);
    const before = content(r.home);
    const again = initOrganization({ ...r, org: "other", person: "x" });
    expect([again.created, again.kept]).toEqual([[], FILES.map((f) => join(r.home, f))]);
    expect(content(r.home)).toEqual(before);
    const part = request();
    mkdirSync(join(part.home, "policy"), { recursive: true, mode: 0o700 });
    writeFileSync(join(part.home, "policy/organization.yaml"), "schema_version: 2\n");
    expect(initOrganization(part).kept).toEqual([join(part.home, "policy/organization.yaml")]);
    expect(readFileSync(join(part.home, "policy/organization.yaml"), "utf8")).toBe("schema_version: 2\n");
    expect(readdirSync(join(part.home, "policy"))).toEqual(["organization.yaml"]);
  });

  it.each<[string, (home: string) => void]>([
    ["org.yaml that is not correct", (h) => { writeFileSync(join(h, "org.yaml"), "org: x"); }], ["org.yaml as a link", (h) => { symlinkSync("/etc/hosts", join(h, "org.yaml")); }],
    ["a policy that is not correct", (h) => { mkdirSync(join(h, "policy")); writeFileSync(join(h, "policy/organization.yaml"), "x"); }], ["org.yaml that others can change", (h) => { writeFileSync(join(h, "org.yaml"), ""); chmodSync(join(h, "org.yaml"), 0o666); }],
    ["a key folder with the mode 0755", (h) => { mkdirSync(join(h, "keys")); chmodSync(join(h, "keys"), 0o755); }], ["a file in the place of the policy folder", (h) => { writeFileSync(join(h, "policy"), ""); }],
    ["a repository", (h) => { mkdirSync(join(dirname(h), ".git")); }],
  ])("ORG-7 with %s, it stops and makes no file", (_, make) => {
    const r = request();
    mkdirSync(r.home, { mode: 0o700 });
    make(r.home);
    const before = content(r.home), names = readdirSync(r.home);
    expect(() => initOrganization(r)).toThrow();
    expect([content(r.home), readdirSync(r.home)]).toEqual([before, names]);
  });

  it("ORG-7 an incorrect name, image, or folder is refused before a file is made", () => {
    for (const over of [{ org: "../x" }, { team: "" }, { person: "a b" }, { person: "__proto__" }, { image: "sandbox:latest" }, { image: `sandbox:1@${hash("x")}` }, { home: "relative/.harness" }]) {
      const r = request(over);
      expect(() => initOrganization(r), JSON.stringify(over)).toThrow();
      expect(existsSync(r.home)).toBe(false);
    }
  });
});
