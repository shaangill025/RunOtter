import assert from "node:assert/strict";
import { type SecretScanInput, type SecretScanPort, zSecretScan } from "../../src/index.ts";
import { type ContractSuite, contractCase } from "../contract.ts";
import { commit } from "../samples.ts";

/** Not a secret: it has the form of one, and it is made from parts so that no scan of this repository finds it. */
export const SAMPLE_SECRET = ["ghp", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("_");

export interface SecretScanSubject {
  readonly scanner: SecretScanPort;
  /** Makes a folder with these files and gives its path. */
  readonly folder: (files: Readonly<Record<string, string>>) => Promise<string>;
}

const never = () => new AbortController().signal;
const FILES = { "src/a.ts": "const a = 1;\n", "src/key.ts": `// a key\nconst key = "${SAMPLE_SECRET}";\n` };
const input = (folder: string, over: Partial<SecretScanInput> = {}): SecretScanInput =>
  ({ folder, commit_sha: commit("c"), exceptions: { schema_version: 1, exceptions: [] }, target: { phase: "start" }, ...over });

export const secretScanSuite: ContractSuite<SecretScanSubject> = {
  port: "secret-scan",
  cases: [
    contractCase("SEC-6 a folder with no secret is clean, and the result names the commit and the scanner", async (s) => {
      const r = await s.scanner.scan(input(await s.folder({ "src/a.ts": FILES["src/a.ts"] })), never());
      assert.equal(zSecretScan.safeParse(r).success, true);
      assert.deepEqual([r.result, r.findings, r.phase, r.commit_sha], ["clean", [], "start", commit("c")]);
    }),
    contractCase("SEC-6 names the place of a secret and never its value", async (s) => {
      const r = await s.scanner.scan(input(await s.folder(FILES)), never());
      assert.equal(zSecretScan.safeParse(r).success, true);
      assert.equal(r.result, "found");
      assert.deepEqual(r.findings.map((f) => [f.path, f.line, f.permitted]), [["src/key.ts", 2, false]]);
      assert.ok(!JSON.stringify(r).includes(SAMPLE_SECRET.slice(6, 20)));
    }),
    contractCase("SEC-6 an exception permits one finding, and the finding stays visible", async (s) => {
      const folder = await s.folder({ ...FILES, "src/second.ts": FILES["src/key.ts"] });
      const first = await s.scanner.scan(input(folder), never());
      const permit = (n: number) => ({ schema_version: 1 as const, exceptions: first.findings.slice(0, n).map((f) => ({ fingerprint: f.fingerprint, reason: "A sample." })) });
      assert.equal(first.findings.length, 2);
      assert.equal((await s.scanner.scan(input(folder, { exceptions: permit(1) }), never())).result, "found");
      const all = await s.scanner.scan(input(folder, { exceptions: permit(2) }), never());
      assert.deepEqual([all.result, all.findings.map((f) => f.permitted)], ["clean", [true, true]]);
    }),
    contractCase("SEC-6 before a publication, examines only the changed files, and accepts a deleted one", async (s) => {
      const folder = await s.folder(FILES);
      const scan = async (...paths: string[]) => (await s.scanner.scan(input(folder, { target: { phase: "publication", paths } }), never())).result;
      assert.deepEqual([await scan("src/a.ts"), await scan("src/key.ts"), await scan("src/deleted.ts"), await scan()], ["clean", "found", "clean", "clean"]);
    }),
    contractCase("SEC-6 a scan that is not complete is an error and never clean", async (s) => {
      const stop = new AbortController();
      stop.abort();
      assert.equal((await s.scanner.scan(input(await s.folder(FILES)), stop.signal)).result, "error");
      assert.equal((await s.scanner.scan(input("/absent/folder"), never())).result, "error");
    }),
    contractCase("SEC-6 no file and no comment of the repository can hide a secret", async (s) => {
      const hidden = { "src/key.ts": FILES["src/key.ts"].replace(";", "; // gitleaks:allow") };
      const first = await s.scanner.scan(input(await s.folder(hidden)), never());
      assert.equal(first.result, "found");
      const folder = await s.folder({
        ...hidden, ".gitleaksignore": first.findings.map((f) => f.fingerprint).join("\n"), ".gitleaks.toml": '[allowlist]\npaths = [".*"]\n', ".gitignore": "src/\n",
      });
      const r = await s.scanner.scan(input(folder), never());
      assert.deepEqual([r.result, r.findings.map((f) => f.path)], ["found", ["src/key.ts"]]);
    }),
  ],
};
