import { Socket } from "node:net";
import { afterAll, afterEach, beforeAll, expect } from "vitest";

const LOCAL = "127.0.0.1";

/** The host of the arguments of `connect`, or the path of a local socket. Node also gives them as one list. */
function target(args: readonly unknown[]): string {
  const [first, second] = Array.isArray(args[0]) ? (args[0] as unknown[]) : args;
  if (typeof first === "object" && first !== null) {
    const o = first as { host?: string; path?: string; port?: unknown };
    return o.port === undefined ? `path ${o.path ?? ""}` : (o.host ?? "localhost");
  }
  return typeof second === "string" ? second : "localhost";
}

/**
 * Each connection of this process to a different address fails before a name lookup, and the guard keeps its address.
 * A test that expects one removes it from the list. If one stays, the test fails.
 */
export function guardNetwork(): { readonly refused: string[] } {
  const refused: string[] = [];
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const original = Socket.prototype.connect;
  beforeAll(() => {
    Socket.prototype.connect = function (this: Socket, ...args: unknown[]) {
      const host = target(args);
      if (host === LOCAL) return Reflect.apply(original, this, args) as Socket;
      refused.push(host);
      process.nextTick(() => this.destroy(new Error(`the guard of the tests refused ${host}`)));
      return this;
    };
  });
  afterEach(() => { expect(refused.splice(0), "a connection to an address that is not 127.0.0.1").toEqual([]); });
  afterAll(() => { Socket.prototype.connect = original; });
  return { refused };
}
