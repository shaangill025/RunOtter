import { enableCompileCache, registerHooks } from "node:module";

enableCompileCache();

// A child process of a test uses the source of each package, as vitest.config.ts does. An old build can thus not give a wrong result.
const packages = new URL("../../../", import.meta.url);
registerHooks({
  resolve: (name, context, next) => {
    const m = /^@harness\/([a-z-]+)(?:\/([a-z-]+))?$/.exec(name);
    if (m === null) return next(name, context);
    // A child needs only the samples. The full entry point makes the start of each process slow.
    const entry = m[2] === undefined ? "src/index.ts" : m[2] === "testing" ? "testing/samples.ts" : `src/${m[2]}/index.ts`;
    return next(new URL(`${m[1] ?? ""}/${entry}`, packages).href, context);
  },
});
