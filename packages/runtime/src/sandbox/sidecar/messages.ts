// @req SBX-3, SBX-8
import type { ConnectionRecord } from "./proxy.ts";

/** One JSON object in each line of the standard input of the sidecar. */
export type ToSidecar =
  | { readonly type: "start"; readonly hosts: readonly string[] }
  | { readonly type: "hosts"; readonly id: number; readonly hosts: readonly string[] }
  | { readonly type: "answer"; readonly id: number; readonly text: string }
  | { readonly type: "no-answer"; readonly id: number }
  | { readonly type: "refused"; readonly id: number };
/** One JSON object in each line of its standard output. The harness examines each one again. */
export type FromSidecar =
  | { readonly type: "ready" }
  | { readonly type: "hosts-set"; readonly id: number }
  | { readonly type: "question"; readonly id: number; readonly text: string; readonly blocking: boolean }
  /** The program in the container stopped before it got the answer. */
  | { readonly type: "question-ended"; readonly id: number }
  | ({ readonly type: "connection" } & ConnectionRecord)
  | { readonly type: "connections-not-shown"; readonly count: number };

/** Gives each complete line. A line above the limit is an error, so an endless line uses no memory. */
export function lineReader(give: (line: string) => void, fail: () => void, max = 1_000_000): (chunk: Buffer) => void {
  let rest: Buffer = Buffer.alloc(0), failed = false;
  return (chunk) => {
    if (failed) return;
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let end = rest.indexOf(10); end >= 0; end = rest.indexOf(10)) {
      give(rest.subarray(0, end).toString("utf8"));
      rest = rest.subarray(end + 1);
    }
    if (rest.length > max) { failed = true; fail(); }
  };
}
