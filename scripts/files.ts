import { readdirSync } from "node:fs";
import { join } from "node:path";

/** All .ts files below a folder, in a stable order. A folder that does not exist has no files. */
export function tsFiles(root: string): string[] {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .flatMap((e) => {
      const p = join(root, e.name);
      if (e.isDirectory()) return e.name === "node_modules" || e.name === "dist" ? [] : tsFiles(p);
      return e.name.endsWith(".ts") ? [p] : [];
    })
    .sort();
}
