#!/usr/bin/env node
import { main } from "./main.ts";

const stop = new AbortController();
for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(s, () => { stop.abort(); });
process.exitCode = await main(process.argv.slice(2), {
  out: (line) => { console.log(line); },
  err: (line) => { console.error(line); },
}, stop.signal);
