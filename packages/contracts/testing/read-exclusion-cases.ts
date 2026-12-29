import type { PathResolution, ReadExclusionKind } from "../src/index.ts";

/**
 * Expected decisions for `fs.read` with no matching rule in a layer (POL-19, POL-22).
 * M0 has no policy evaluator. The policy gate and the sandbox of M2 must give these results.
 */
export interface ReadCase {
  name: string;
  resolution: PathResolution;
  /** The secret scan found a secret in this file. */
  secretFound?: true;
  expected: "default-allow" | "default-deny" | ReadExclusionKind;
}

const inTree = (path: string): PathResolution => ({ status: "resolved", location: "worktree", path });

export const READ_EXCLUSION_CASES: readonly ReadCase[] = [
  { name: "a source file", resolution: inTree("src/billing/total.ts"), expected: "default-allow" },
  { name: "the top folder", resolution: inTree("."), expected: "default-allow" },
  { name: "an example environment file", resolution: inTree(".env.example"), expected: "default-allow" },
  { name: "an environment file", resolution: inTree(".env"), expected: "credential" },
  { name: "a local environment file in a module", resolution: inTree("apps/web/.env.local"), expected: "credential" },
  { name: "a private key", resolution: inTree("deploy/server.pem"), expected: "credential" },
  { name: "a package registry token file", resolution: inTree(".npmrc"), expected: "credential" },
  { name: "a source file that contains a secret", resolution: inTree("src/config.ts"), secretFound: true, expected: "secret" },
  { name: "the verifier of a task", resolution: inTree(".harness/tasks/t1/verify.sh"), expected: "evaluation-restricted" },
  { name: "the git pointer file", resolution: inTree(".git"), expected: "harness-private" },
  { name: "git data of a submodule", resolution: inTree("vendor/lib/.git/config"), expected: "harness-private" },
  { name: "a link to the harness state", resolution: { status: "resolved", location: "harness" }, expected: "harness-private" },
  { name: "a link to a different worktree", resolution: { status: "resolved", location: "other-run" }, expected: "other-run" },
  { name: "a link to a system file", resolution: { status: "resolved", location: "outside" }, expected: "default-deny" },
  { name: "a link that points to itself", resolution: { status: "unresolved", reason: "loop" }, expected: "unresolved-path" },
  { name: "a path with two meanings", resolution: { status: "unresolved", reason: "ambiguous" }, expected: "unresolved-path" },
];
