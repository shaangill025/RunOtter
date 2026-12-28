// @req SBX-3
/** What the first message of a TLS client says about the server. */
export type HelloResult =
  | { readonly state: "incomplete" }
  | { readonly state: "refused"; readonly cause: "not-tls" | "no-server-name" | "hidden-server-name" }
  | { readonly state: "complete"; readonly server_name: string };

const HANDSHAKE = 22, CLIENT_HELLO = 1, SERVER_NAME = 0, ENCRYPTED_HELLO = 0xfe0d;
export const MAX_HELLO_BYTES = 65_536;
const NOT_TLS: HelloResult = { state: "refused", cause: "not-tls" };

/** The reader stops at the end of the data that its length gives. */
class Fields {
  #at = 0;
  readonly #b: Buffer;
  constructor(b: Buffer) { this.#b = b; }
  get left(): number { return this.#b.length - this.#at; }
  number(size: 1 | 2 | 3): number {
    const n = this.#b.readUIntBE(this.#at, size);
    this.#at += size;
    return n;
  }
  bytes(size: number): Buffer {
    if (size > this.left) throw new RangeError("the field is too long");
    return this.#b.subarray(this.#at, (this.#at += size));
  }
}

/** Reads the bytes that a client sent until now. A message can come in more than one record. */
export function readClientHello(data: Buffer): HelloResult {
  const parts: Buffer[] = [];
  let at = 0, size = 0;
  for (;;) {
    const message = size >= 4 ? Buffer.concat(parts) : undefined;
    if (message !== undefined) {
      if (message.readUInt8(0) !== CLIENT_HELLO) return NOT_TLS;
      const length = message.readUIntBE(1, 3);
      if (length > MAX_HELLO_BYTES) return NOT_TLS;
      if (size >= 4 + length) {
        try {
          return serverName(new Fields(message.subarray(4, 4 + length)));
        } catch {
          return NOT_TLS;
        }
      }
    }
    if (data.length > at && data.readUInt8(at) !== HANDSHAKE) return NOT_TLS;
    if (data.length > at + 1 && data.readUInt8(at + 1) !== 3) return NOT_TLS;
    if (data.length < at + 5) break;
    const length = data.readUInt16BE(at + 3);
    if (length === 0 || length > 16_384) return NOT_TLS;
    if (data.length < at + 5 + length) break;
    parts.push(data.subarray(at + 5, at + 5 + length));
    size += length;
    at += 5 + length;
  }
  return data.length > MAX_HELLO_BYTES ? NOT_TLS : { state: "incomplete" };
}

function serverName(f: Fields): HelloResult {
  f.bytes(2 + 32);
  f.bytes(f.number(1));
  f.bytes(f.number(2));
  f.bytes(f.number(1));
  if (f.left === 0) return { state: "refused", cause: "no-server-name" };
  const extensions = new Fields(f.bytes(f.number(2)));
  const names: string[] = [];
  while (extensions.left > 0) {
    const type = extensions.number(2), value = new Fields(extensions.bytes(extensions.number(2)));
    // The outer name of an encrypted message is not the name that the server uses.
    if (type === ENCRYPTED_HELLO) return { state: "refused", cause: "hidden-server-name" };
    if (type !== SERVER_NAME) continue;
    const list = new Fields(value.bytes(value.number(2)));
    while (list.left > 0) {
      const kind = list.number(1), name = list.bytes(list.number(2));
      names.push(kind === 0 ? name.toString("latin1") : "");
    }
  }
  const [name] = names;
  if (name === undefined || name === "") return { state: "refused", cause: "no-server-name" };
  // Two names: the proxy and the server can select different ones.
  return names.length > 1 ? NOT_TLS : { state: "complete", server_name: name };
}
