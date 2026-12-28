// @req POL-22
import type { PathResolution } from "./action.ts";

export const READ_EXCLUSION_KINDS = [
  "credential", "secret", "evaluation-restricted", "harness-private", "other-run", "unresolved-path",
] as const;
export type ReadExclusionKind = (typeof READ_EXCLUSION_KINDS)[number];

/** How the policy gate finds a resource of one kind. */
export type ExclusionMatch =
  | { by: "pattern"; patterns: readonly string[]; except: readonly string[] }
  | { by: "location"; locations: readonly Extract<PathResolution, { status: "resolved" }>["location"][] }
  | { by: "secret-scan" }
  | { by: "resolution-status"; status: "unresolved" };

export interface ReadExclusion {
  kind: ReadExclusionKind;
  match: ExclusionMatch;
}

/**
 * The mandatory baseline for `fs.read`. No policy layer can change it: an excluded resource gets the decision deny.
 * This is data. The policy gate and the sandbox of M2 apply it. A change needs a new `version`.
 */
export const BASELINE_READ_EXCLUSIONS: { readonly version: 1; readonly exclusions: readonly ReadExclusion[] } = {
  version: 1,
  exclusions: [
    {
      kind: "credential",
      match: {
        by: "pattern",
        patterns: [
          "**/.env", "**/.env.*", "**/*.env", "**/.npmrc", "**/.pypirc", "**/.netrc", "**/.git-credentials",
          "**/.ssh/**", "**/.aws/**", "**/.azure/**", "**/.config/gcloud/**", "**/.config/gh/**", "**/.kube/**",
          "**/.docker/config.json", "**/id_rsa", "**/id_ecdsa", "**/id_ed25519", "**/*.pem", "**/*.key", "**/*.p12",
          "**/*.pfx", "**/*.keystore", "**/credentials.json", "**/service-account*.json",
        ],
        except: ["**/.env.example", "**/.env.sample", "**/.env.template"],
      },
    },
    { kind: "secret", match: { by: "secret-scan" } },
    {
      // The full task folder: a list of only the verifiers is easy to get wrong.
      kind: "evaluation-restricted",
      match: { by: "pattern", patterns: [".harness/tasks/**"], except: [] },
    },
    { kind: "harness-private", match: { by: "pattern", patterns: [".git", ".git/**", "**/.git", "**/.git/**"], except: [] } },
    { kind: "harness-private", match: { by: "location", locations: ["harness"] } },
    { kind: "other-run", match: { by: "location", locations: ["other-run"] } },
    { kind: "unresolved-path", match: { by: "resolution-status", status: "unresolved" } },
  ],
};

export function exclusionRuleId(kind: ReadExclusionKind): string {
  return `baseline.fs.read.${kind}`;
}
