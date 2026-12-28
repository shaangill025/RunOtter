import { enableCompileCache, registerHooks } from "node:module";

enableCompileCache();

// A child process of a test uses the source of each package, as vitest.config.ts does. An old build can thus not give a wrong result.
const packages = new URL("../../../", import.meta.url);
registerHooks({
  resolve: (name, context, next) => {
    const m = /^@harness\/([a-z-]+)(?:\/([a-z-]+))?$/.exec(name);
    if (m === null) return next(name, context);
    // Only two files: the full entry point for tests makes the start of each process slow.
    if (m[2] === "testing") {
      const files = ["samples", "run-driver"].map((f) => `export * from ${JSON.stringify(new URL(`${m[1] ?? ""}/testing/${f}.ts`, packages).href)};`);
      return next(`data:text/javascript,${encodeURIComponent(files.join(""))}`, context);
    }
    return next(new URL(`${m[1] ?? ""}/src/${m[2] === undefined ? "" : `${m[2]}/`}index.ts`, packages).href, context);
  },
});
