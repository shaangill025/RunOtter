import { SchemaVersionError, describeInvalid } from "@harness/contracts";
import { LineCounter, isMap, isScalar, parseDocument, visit } from "yaml";
import { ConfigurationError } from "./errors.ts";

/** A policy of this size is not useful. The limit keeps the time of the parser below one second. */
export const MAX_FILE_BYTES = 64 * 1024;
const MAX_REASON = 4000;

/**
 * Reads strict YAML 1.2 with a schema. Each problem is an error that names `where`: nothing is ignored. A repository can
 * give this text, so the time must not grow faster than its size.
 */
export function readYaml<T>(text: string, where: string, read: (data: unknown) => T): T {
  const refuse = (reason: string): never => {
    throw new ConfigurationError(`${where} is not correct${reason.length > MAX_REASON ? `${reason.slice(0, MAX_REASON)}...` : reason}`);
  };
  if (Buffer.byteLength(text) > MAX_FILE_BYTES) throw new ConfigurationError(`${where} is too large. The limit is ${MAX_FILE_BYTES / 1024} KB`);
  // `%YAML 1.1` has priority over the option below, and then `<<` and `yes` have a different meaning.
  if (/^\uFEFF?%/m.test(text)) return refuse(": a line that starts with % is a directive, and a directive is not permitted");
  try {
    // The parser compares each key with each other key, so the harness finds a repeated key itself.
    // `prettyErrors` examines the full text again for each error. Only the first error is necessary.
    const lines = new LineCounter();
    const document = parseDocument(text, { version: "1.2", uniqueKeys: false, prettyErrors: false, lineCounter: lines });
    const problem = document.errors[0] ?? document.warnings[0];
    if (problem !== undefined) return refuse(` YAML: ${problem.message} at line ${lines.linePos(problem.pos[0]).line}`);
    visit(document, {
      Map(_, map) {
        if (!isMap(map)) return;
        const names = new Set<string>();
        for (const { key } of map.items) {
          if (!isScalar(key)) return refuse(": a key is not a simple text");
          const name = String(key.value);
          if (names.has(name)) return refuse(` YAML: the key ${JSON.stringify(name)} is given two times`);
          names.add(name);
        }
      },
    });
    return read(document.toJS({ maxAliasCount: 100 }));
  } catch (e) {
    if (e instanceof RangeError) return refuse(": it has too many levels");
    const reason = describeInvalid(e) ?? (e instanceof SchemaVersionError || e instanceof ReferenceError ? e.message : undefined);
    if (reason === undefined) throw e;
    return refuse(`:\n${reason}`);
  }
}
