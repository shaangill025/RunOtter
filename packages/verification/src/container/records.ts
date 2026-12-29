// @req VER-4, VER-11, VER-12, VER-13, EVT-4
import { randomBytes } from "node:crypto";
import type { EvidenceItem, EvidencePort, ExecResult, RunIdentity } from "@harness/contracts";
import { hideSecrets } from "../secrets.ts";
import { quote } from "./text.ts";

/** For each stream of a command. */
export const MAX_STREAM_BYTES = 4 * 1024 * 1024;
/** The end of an output that is cut can contain a part of a secret, which no pattern finds. These bytes are not kept. */
export const CUT_BYTES = 8 * 1024;

/** One command of the container, as the harness saw it. */
export interface CommandRecord {
  /** For a proof: which commit the container had. */
  readonly side?: "candidate" | "target";
  readonly command: readonly string[];
  readonly end: string;
  readonly exit_code?: number;
  readonly expected_exit?: number;
  readonly test_end?: string;
  readonly started_at?: string;
  readonly duration_ms: number;
  readonly truncated: boolean;
  /** The evidence item with the output. */
  readonly output: string;
  readonly note?: string;
}
/** The content of the evidence item with the type `RECORD_TYPE`. A text of the container is never one: its type is different. */
export interface CheckRecord {
  readonly check_id: string;
  readonly commands: readonly CommandRecord[];
  readonly files: readonly { readonly name: string; readonly evidence: string }[];
}
export const RECORD_TYPE = "application/vnd.runotter.check+json";

/** Hides secrets, and stores each item for one candidate commit. Code of the commit operated each time, so the origin is always `candidate`. */
export class Recorder {
  readonly #store: EvidencePort;
  readonly #run: RunIdentity;
  readonly #candidate: string;
  readonly #secrets: () => readonly string[];

  constructor(store: EvidencePort, run: RunIdentity, candidate: string, secrets: () => readonly string[]) {
    this.#store = store;
    this.#run = run;
    this.#candidate = candidate;
    this.#secrets = secrets;
  }

  hide(content: Uint8Array): Buffer {
    return hideSecrets(content, this.#secrets());
  }
  hideText(text: string): string {
    return this.hide(Buffer.from(text)).toString("utf8");
  }

  /** A text of the commit for a note. A secret is hidden first, because a part of it or its form in JSON would not be found. */
  quote(text: string, max?: number): string {
    return quote(this.hideText(text), max);
  }

  /** The standard output and then the error output, with no secret that is known. */
  outputOf({ stdout, stderr, truncated }: Pick<ExecResult, "stdout" | "stderr" | "truncated">): Buffer {
    return Buffer.concat([stdout, stderr].map((s) => {
      const hidden = this.hide(s);
      return truncated && s.length >= MAX_STREAM_BYTES ? hidden.subarray(0, Math.max(0, hidden.length - CUT_BYTES)) : hidden;
    }));
  }

  /** `content` has no secret already. The ID is random: a verification that starts again after a crash must not use an old one. */
  async keep(content: Uint8Array, media_type: string, criterion?: number): Promise<EvidenceItem> {
    const { org_id, team_id, run_id } = this.#run;
    const r = await this.#store.put({
      id: `ev-${randomBytes(12).toString("hex")}`, org_id, scope: "run", team_id, run_id, candidate_sha: this.#candidate, media_type, origin: "candidate", environment: "container",
      ...(criterion !== undefined && { criterion }), created_at: new Date().toISOString(),
    }, content);
    if (!r.ok) throw new Error(`the evidence store refused an item: ${r.reason}`);
    return r.item;
  }

  keepRecord(record: CheckRecord, criterion?: number): Promise<EvidenceItem> {
    return this.keep(this.hide(Buffer.from(JSON.stringify(record, null, 2))), RECORD_TYPE, criterion);
  }
}
