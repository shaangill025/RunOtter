// @req IDN-1, SEC-2, ORG-9
import { type KeyObject, createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { join } from "node:path";
import { ConfigurationError } from "../errors.ts";
import { createFile, ensureFolder, examineFolder, examineHome, readProtected } from "../org/files.ts";

const keyFolder = (home: string) => join(home, "keys");
export const keyFile = (home: string): string => join(keyFolder(home), "signing.pem");

/** Examines signatures. It needs only the public key. */
export class VerifyingKey {
  readonly #public: KeyObject;
  /** The hash of the public key. */
  readonly id: string;

  constructor(key: KeyObject) {
    this.#public = key.type === "public" ? key : createPublicKey(key);
    this.id = createHash("sha256").update(this.#public.export({ type: "spki", format: "der" })).digest("hex");
  }

  verifies(data: string, signature: Uint8Array): boolean {
    return verify(null, Buffer.from(data), this.#public, signature);
  }
}

/** The key is in a private field: a log, an error, or JSON of this object does not contain it. */
export class SigningKey extends VerifyingKey {
  readonly #private: KeyObject;

  constructor(key: KeyObject) {
    super(key);
    this.#private = key;
  }

  sign(data: string): Buffer {
    return sign(null, Buffer.from(data), this.#private);
  }
}

/** The text of an error of the parser is not used: it can contain a part of the file. */
function parseKey(text: string, file: string): SigningKey {
  let key: KeyObject;
  try {
    key = createPrivateKey(text);
  } catch {
    throw new ConfigurationError(`${file} is not a private key`);
  }
  if (key.asymmetricKeyType !== "ed25519") throw new ConfigurationError(`${file} is not an Ed25519 key`);
  return new SigningKey(key);
}

/** Undefined if there is no key. A key that other persons can read, or that is in a repository, is refused. */
export function findSigningKey(home: string): SigningKey | undefined {
  if (!examineHome(home) || !examineFolder(keyFolder(home), "secret")) return undefined;
  const text = readProtected(keyFile(home), "secret");
  return text === undefined ? undefined : parseKey(text, keyFile(home));
}

export function readSigningKey(home: string): SigningKey {
  const key = findSigningKey(home);
  if (key === undefined) throw new ConfigurationError(`the signing key ${keyFile(home)} is absent. Start \`harness init\` first`);
  return key;
}

/** `false`: a key exists. It never changes one: to change it, a person deletes the file. */
export function createSigningKey(home: string): boolean {
  ensureFolder(keyFolder(home), "secret");
  const { privateKey } = generateKeyPairSync("ed25519");
  return createFile(keyFile(home), privateKey.export({ type: "pkcs8", format: "pem" }));
}
