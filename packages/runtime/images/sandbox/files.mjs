// One file operation of a tool. The request comes on the standard input, and the answer goes to the standard output.
import { readFileSync } from "node:fs";
import { fileOperation } from "../../src/sandbox/inside/files.ts";

process.stdout.write(JSON.stringify(fileOperation("/workspace", JSON.parse(readFileSync(0, "utf8")))));
