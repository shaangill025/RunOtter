// @req POL-5, VER-6, REPO-7
/**
 * Path patterns of the repository files. `*` and `?` do not match `/`. `**` as a full part matches zero or more parts,
 * so `a/**` also matches `a`. All other characters have no special meaning. Hidden files are not special.
 */
export function matchesPath(pattern: string, path: string): boolean {
  const want = pattern.split("/");
  const have = path.split("/");
  // reachable[i]: the pattern parts before the current one can match the first i path parts.
  let reachable = have.map((_, i) => i === 0).concat(false);
  for (const part of want) {
    const next = reachable.map(() => false);
    for (let i = 0; i < reachable.length; i++) {
      if (reachable[i] !== true) continue;
      if (part === "**") next.fill(true, i);
      else if (i < have.length && matchesPart(part, have[i] ?? "")) next[i + 1] = true;
    }
    reachable = next;
  }
  return reachable[have.length] === true;
}

/** Greedy search with one point of return, so the time is not exponential for a pattern such as `*a*a*a*b`. */
function matchesPart(pattern: string, text: string): boolean {
  let p = 0, t = 0, star = -1, from = 0;
  while (t < text.length) {
    if (pattern[p] === "*") {
      star = p++;
      from = t;
    } else if (p < pattern.length && (pattern[p] === "?" || pattern[p] === text[t])) {
      p++;
      t++;
    } else if (star >= 0) {
      p = star + 1;
      t = ++from;
    } else return false;
  }
  while (pattern[p] === "*") p++;
  return p === pattern.length;
}

/** Characters that HFS+ ignores in a file name. The list is the same as in git (utf8.c). */
const IGNORABLE = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/gu;

/**
 * One form for all names that a file system can use for the same file. It can join names that are different.
 * The first change to small letters is for U+1E9E: it has no capital form, but its small form \u00df has the capital form SS.
 */
export function foldPath(path: string): string {
  return path.replace(IGNORABLE, "").normalize("NFKC").toLowerCase().toUpperCase().toLowerCase().normalize("NFKC");
}

/** The policy, the checks, and the CI workflows. An agent must not change them. */
export const PROTECTED_PATHS: readonly string[] = [
  ".harness/**",
  ".github/workflows/**", ".github/actions/**",
  ".gitlab-ci.yml", ".gitlab/ci/**", ".circleci/**", ".buildkite/**",
  "azure-pipelines.yml", "bitbucket-pipelines.yml", "Jenkinsfile", ".travis.yml",
];

/**
 * True if a changed file, link, or submodule is on a protected path. A changed entry with the name of a parent folder,
 * for example `.github` as a link, replaces the protected folder, so it is protected too.
 */
export function isProtectedPath(path: string): boolean {
  const p = foldPath(path);
  return PROTECTED_PATHS.some((pattern) => {
    const q = foldPath(pattern);
    return matchesPath(q, p) || q.startsWith(`${p}/`);
  });
}

export const SENSITIVE_FILE_KINDS = ["lock-file", "package-manager-config", "test-config"] as const;
export type SensitiveFileKind = (typeof SENSITIVE_FILE_KINDS)[number];

/** The files of VER-6, in each folder. A manifest is not here: only some of its fields need a decision. */
export const SENSITIVE_FILES: Readonly<Record<SensitiveFileKind, readonly string[]>> = {
  "lock-file": [
    "**/package-lock.json", "**/npm-shrinkwrap.json", "**/pnpm-lock.yaml", "**/yarn.lock", "**/bun.lock", "**/bun.lockb",
    "**/deno.lock", "**/Cargo.lock", "**/poetry.lock", "**/uv.lock", "**/Pipfile.lock", "**/Gemfile.lock", "**/go.sum",
    "**/composer.lock", "**/Podfile.lock", "**/pubspec.lock", "**/mix.lock", "**/Package.resolved", "**/flake.lock", "**/gradle.lockfile", "**/packages.lock.json",
  ],
  "package-manager-config": [
    "**/.npmrc", "**/.pnpmfile.*", "**/pnpm-workspace.yaml", "**/.yarnrc", "**/.yarnrc.yml", "**/.yarn/**", "**/bunfig.toml",
    "**/.cargo/**", "**/pip.conf", "**/uv.toml", "**/.bundle/**",
  ],
  "test-config": [
    "**/vitest.config.*", "**/vitest.workspace.*", "**/vite.config.*", "**/jest.config.*", "**/playwright.config.*",
    "**/cypress.config.*", "**/.mocharc.*", "**/karma.conf.*", "**/ava.config.*", "**/pytest.ini", "**/.pytest.ini",
    "**/conftest.py", "**/tox.ini", "**/noxfile.py", "**/setup.cfg",
  ],
};

export function sensitiveFileKind(path: string): SensitiveFileKind | undefined {
  const p = foldPath(path);
  return SENSITIVE_FILE_KINDS.find((k) => SENSITIVE_FILES[k].some((q) => matchesPath(foldPath(q), p)));
}
