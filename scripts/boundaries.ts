// @req QLT-7
// Checks the dependency rules of docs/architecture.md.
import { readdirSync, readFileSync } from "node:fs";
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

/** Errors for one production file. `path` is relative to the package, for example `src/run/states.ts`. */
export function checkFile(pkg: string, path: string, text: string, dependencies: readonly string[]): string[] {
  const errors: string[] = [];
  for (const m of text.matchAll(IMPORT)) {
    const spec = m[1] ?? "";
    const at = `packages/${pkg}/${path} imports ${spec}`;
    if (spec.startsWith(".")) {
      const target = join(path, "..", spec);
      if (!target.startsWith("src/")) errors.push(`${at}: production code must import only files in src`);
    } else if (/^@harness\/[^/]+\/testing/.test(spec)) {
      errors.push(`${at}: production code must not import a testing entry point`);
    } else if (!spec.startsWith("node:")) {
      const name = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : (spec.split("/")[0] ?? "");
      if (!dependencies.includes(name)) errors.push(`${at}: it is not a production dependency of the package`);
    }
  }
  return errors;
}

const TEST_TOOLS = ["vitest", "fast-check", "eslint", "typescript-eslint", "yaml"];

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

if (import.meta.main) {
  const root = join(import.meta.dirname, "../packages");
  const errors: string[] = [];
  let files = 0;
  for (const pkg of readdirSync(root)) {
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
