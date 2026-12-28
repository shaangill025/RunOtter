// @req QLT-7
// Checks the dependency rules of docs/architecture.md.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { tsFiles } from "./files.ts";

/** Permitted workspace dependencies, by package. docs/architecture.md gives the reasons. */
export const PERMITTED: Readonly<Record<string, readonly string[]>> = {
  contracts: [],
  "repo-harness": ["contracts", "verification"],
  verification: ["contracts"],
  "control-plane": ["contracts"],
  gateway: ["contracts"],
  engines: ["contracts"],
  runtime: ["contracts", "verification"],
  evaluations: ["contracts", "verification", "runtime"],
  cli: ["contracts", "repo-harness", "verification", "control-plane", "gateway", "engines", "runtime", "evaluations"],
};

export interface PackageJson {
  dependencies?: Record<string, string>;
}

const IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["']([^"']+)["']/g;

/**
 * The folders of `runtime`. They do not know each other, so different sessions can write them.
 * `control` connects them. The gate reads the log for the revocations.
 */
export const RUNTIME_FOLDERS: Readonly<Record<string, readonly string[]>> = {
  log: [], worktree: [], sandbox: [], "secret-scan": [], publication: [], context: [], gate: ["log"],
  control: ["log", "worktree", "sandbox", "secret-scan", "publication", "context", "gate"],
};
/** The only files that open a database, and the only files that start git. */
const SQLITE = /^(?:runtime\/src\/log|gateway\/src)\//;
const GIT = /^verification\/src\/(?:git|private-git)\.ts$/;
const STARTS_GIT = /\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync)\s*\(\s*["'`]git\b/;

/** Errors for one production file. `path` is relative to the package, for example `src/run/states.ts`. */
export function checkFile(pkg: string, path: string, text: string, dependencies: readonly string[]): string[] {
  const errors: string[] = [];
  const folder = pkg === "runtime" ? path.split("/")[1] ?? "" : undefined;
  if (folder !== undefined && !Object.hasOwn(RUNTIME_FOLDERS, folder)) errors.push(`packages/${pkg}/${path} is not in a folder of docs/architecture.md`);
  if (STARTS_GIT.test(text) && !GIT.test(`${pkg}/${path}`)) errors.push(`packages/${pkg}/${path} starts git: only private-git.ts can do this`);
  for (const m of text.matchAll(IMPORT)) {
    const spec = m[1] ?? "";
    const at = `packages/${pkg}/${path} imports ${spec}`;
    if (spec.startsWith(".")) {
      const target = join(path, "..", spec);
      if (!target.startsWith("src/")) errors.push(`${at}: production code must import only files in src`);
      const other = folder === undefined ? undefined : target.split("/")[1];
      if (folder !== undefined && other !== undefined && other !== folder && RUNTIME_FOLDERS[folder]?.includes(other) !== true)
        errors.push(`${at}: the folder ${folder} must not import the folder ${other}`);
    } else if (/^@harness\/[^/]+\/testing/.test(spec)) {
      errors.push(`${at}: production code must not import a testing entry point`);
    } else if (spec === "node:sqlite") {
      if (!SQLITE.test(`${pkg}/${path}`)) errors.push(`${at}: only the event log and the gateway open a database`);
    } else if (!spec.startsWith("node:")) {
      const name = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : (spec.split("/")[0] ?? "");
      if (!dependencies.includes(name)) errors.push(`${at}: it is not a production dependency of the package`);
    }
  }
  return errors;
}

const TEST_TOOLS = ["vitest", "fast-check", "eslint", "typescript-eslint"];

export function checkManifest(pkg: string, json: PackageJson): string[] {
  const permitted = PERMITTED[pkg.split("/")[0] ?? ""];
  if (permitted === undefined) return [`packages/${pkg} is not in the package table of docs/architecture.md`];
  return Object.keys(json.dependencies ?? {}).flatMap((d) => {
    if (TEST_TOOLS.includes(d)) return [`packages/${pkg}: ${d} is a test tool, not a production dependency`];
    const m = /^@harness\/(?:engine-.*|(.*))$/.exec(d);
    if (m === null) return [];
    return permitted.includes(m[1] ?? "engines") ? [] : [`packages/${pkg} must not depend on ${d}`];
  });
}

/** Each folder with a `package.json`, in `packages/` and in `packages/engines/`. */
export function findPackages(root: string): string[] {
  const folders = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  return folders.flatMap((d) => (d === "engines" ? readdirSync(join(root, d)).map((e) => `${d}/${e}`) : [d])).filter((d) => existsSync(join(root, d, "package.json")));
}

if (import.meta.main) {
  const root = join(import.meta.dirname, "../packages");
  const errors: string[] = [];
  let files = 0;
  for (const pkg of findPackages(root)) {
    const dir = join(root, pkg);
    const json = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as PackageJson;
    errors.push(...checkManifest(pkg, json));
    for (const f of tsFiles(join(dir, "src"))) {
      files++;
      errors.push(...checkFile(pkg, relative(dir, f), readFileSync(f, "utf8"), Object.keys(json.dependencies ?? {})));
    }
  }
  for (const e of errors) console.error(`boundaries: ${e}`);
  if (errors.length > 0) process.exitCode = 1;
  else console.log(`boundaries: ${files} production files obey the rules`);
}
