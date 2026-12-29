import { SchemaVersionError, describeInvalid } from "@harness/contracts";
import { parseDocument } from "yaml";
import { ConfigurationError } from "./errors.ts";

export const MAX_FILE_BYTES = 1024 * 1024;

/** Reads strict YAML 1.2 with a schema. Each problem is an error that names `where`: nothing is ignored. */
export function readYaml<T>(text: string, where: string, read: (data: unknown) => T): T {
  if (Buffer.byteLength(text) > MAX_FILE_BYTES) throw new ConfigurationError(`${where} is too large`);
  const document = parseDocument(text, { version: "1.2", uniqueKeys: true });
  const problem = document.errors[0] ?? document.warnings[0];
  if (problem !== undefined) throw new ConfigurationError(`${where} is not correct YAML: ${problem.message}`);
  try {
    return read(document.toJS({ maxAliasCount: 100 }));
  } catch (e) {
    const reason = describeInvalid(e) ?? (e instanceof SchemaVersionError || e instanceof ReferenceError ? e.message : undefined);
    if (reason === undefined) throw e;
    throw new ConfigurationError(`${where} is not correct:\n${reason}`);
  }
}
