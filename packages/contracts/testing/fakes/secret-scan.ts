import { type Payload, type SecretScanInput, type SecretScanPort } from "../../src/index.ts";
import { SCANNER } from "../samples.ts";
import { SAMPLE_SECRET, type SecretScanSubject } from "../suites/secret-scan.ts";

/** Finds only `SAMPLE_SECRET`, in folders that exist in memory. */
export class FakeSecretScan implements SecretScanPort {
  readonly folders = new Map<string, Readonly<Record<string, string>>>();

  scan(input: SecretScanInput, signal: AbortSignal): Promise<Payload<"secret.scan">> {
    const { target, commit_sha } = input;
    const facts = { phase: target.phase, commit_sha, scanner: SCANNER };
    const folder = this.folders.get(input.folder);
    if (folder === undefined || signal.aborted) return Promise.resolve({ ...facts, result: "error", findings: [] });
    const paths = target.phase === "start" ? Object.keys(folder) : target.paths.filter((p) => Object.hasOwn(folder, p));
    const permitted = new Set(input.exceptions.exceptions.map((e) => e.fingerprint));
    const findings = paths.flatMap((path) =>
      (folder[path] ?? "").split("\n").flatMap((line, i) => {
        if (!line.includes(SAMPLE_SECRET)) return [];
        const fingerprint = `${path}:sample-key:${i + 1}`;
        return [{ rule: "sample-key", path, line: i + 1, fingerprint, permitted: permitted.has(fingerprint) }];
      }));
    return Promise.resolve({ ...facts, result: findings.every((f) => f.permitted) ? "clean" : "found", findings });
  }
}

export function makeFakeSecretScan(): SecretScanSubject {
  const scanner = new FakeSecretScan();
  return {
    scanner,
    folder: (files) => {
      const name = `/fake/${scanner.folders.size + 1}`;
      scanner.folders.set(name, files);
      return Promise.resolve(name);
    },
  };
}
