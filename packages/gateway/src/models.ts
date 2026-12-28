// @req GW-2, GW-6, GW-8, GW-11
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { type ModelsFile, SchemaVersionError, describeInvalid, modelsFormat, zCredentialName } from "@harness/contracts";
import { parseDocument } from "yaml";
import { GatewayFileError } from "./errors.ts";

const MAX_BYTES = 1024 * 1024;

/** The aliases and the price list. An alias with a missing price is an error of the file, so no call can use it. */
export function parseModels(text: string, where = "models.yaml"): ModelsFile {
  const document = parseDocument(text, { version: "1.2", uniqueKeys: true });
  const problem = document.errors[0] ?? document.warnings[0];
  if (problem !== undefined) throw new GatewayFileError(`${where} is not correct YAML: ${problem.message}`);
  try {
    return modelsFormat.read(document.toJS({ maxAliasCount: 100 }));
  } catch (e) {
    const invalid = describeInvalid(e) ?? (e instanceof SchemaVersionError || e instanceof ReferenceError ? e.message : undefined);
    if (invalid !== undefined) throw new GatewayFileError(`${where} is not correct:\n${invalid}`);
    throw e;
  }
}

export function readModels(file: string): ModelsFile {
  const text = readFileSync(file);
  if (text.length > MAX_BYTES) throw new GatewayFileError(`${file} is too large`);
  return parseModels(text.toString("utf8"), file);
}

function insideRepository(folder: string): boolean {
  for (let at = realpathSync(folder); ; at = dirname(at)) {
    if (existsSync(join(at, ".git"))) return true;
    if (at === dirname(at)) return false;
  }
}

/** Only the person can read it: no link, no different owner, and no permission for others. */
export function assertPrivate(what: string, stat: { uid: number; mode: number }): void {
  if (process.getuid !== undefined && stat.uid !== process.getuid()) throw new GatewayFileError(`${what} has a different owner`);
  if ((stat.mode & 0o077) !== 0) throw new GatewayFileError(`${what} must have no permission for other users`);
}

/**
 * Reads one provider key from the folder of the credentials. The rules are the ones of the signing key.
 * They do not protect the key from a different program of the same user.
 */
export function readCredential(folder: string, name: string): string {
  if (!zCredentialName.safeParse(name).success) throw new GatewayFileError("the name of the credential is not valid");
  const place = lstatSync(folder);
  if (!place.isDirectory()) throw new GatewayFileError("the folder of the credentials is not a folder");
  assertPrivate("the folder of the credentials", place);
  if (insideRepository(folder)) throw new GatewayFileError("the folder of the credentials is in a repository");
  let file: number;
  try {
    file = openSync(join(folder, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw new GatewayFileError(`the credential ${name} is absent, is a link, or cannot be read`);
  }
  try {
    const stat = fstatSync(file);
    if (!stat.isFile() || stat.size > 8192) throw new GatewayFileError(`the credential ${name} is not a small file`);
    assertPrivate(`the credential ${name}`, stat);
    const value = readFileSync(file, "utf8").replace(/\r?\n$/, "");
    // Each other character is not possible in an HTTP header.
    if (!/^[\x21-\x7e]{8,}$/.test(value)) throw new GatewayFileError(`the credential ${name} is not one line of text`);
    return value;
  } finally {
    closeSync(file);
  }
}
