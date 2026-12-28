#!/usr/local/bin/node
// The command `harness` in the container. It has only `ask`.
import { askCommand } from "../../src/sandbox/inside/ask.ts";

process.exitCode = await askCommand(process.argv.slice(2), (stream, text) => process[stream === "out" ? "stdout" : "stderr"].write(text));
