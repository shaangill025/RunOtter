import { afterAll, afterEach, beforeAll, expect } from "vitest";
import { refuseOtherAddresses } from "./connect.ts";

/** The addresses that the guard refused, also in the second processes. A test that expects one removes it. */
export const refused: string[] = [];

/**
 * Each test file of the gateway calls this. An import is not sufficient, because more than one file can use the same
 * copy of a module. If an address stays in the list, the test fails.
 */
export function guardNetwork(): void {
  let remove: (() => void) | undefined;
  beforeAll(() => { remove = refuseOtherAddresses((host) => { refused.push(host); }); });
  afterEach(() => { expect(refused.splice(0), "a connection to an address that is not 127.0.0.1").toEqual([]); });
  afterAll(() => { remove?.(); });
}
