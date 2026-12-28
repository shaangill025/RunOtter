// A process of a test uses the source of each package, as vitest does. Thus an old build cannot give a wrong result.
import { registerHooks } from "node:module";

const source = (path) => new URL(`../../../${path}`, import.meta.url).href;

registerHooks({
  resolve(name, context, next) {
    if (name === "@harness/contracts") return { url: source("contracts/src/index.ts"), shortCircuit: true };
    if (name === "@harness/contracts/testing") return { url: source("contracts/testing/index.ts"), shortCircuit: true };
    return next(name, context);
  },
});
