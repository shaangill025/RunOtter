// @req EVT-4
import { canonicalJson } from "@harness/contracts";
import { hideSecrets } from "@harness/verification";

const MARK = "[secret hidden]";
/** `hideSecrets` ignores a shorter value, because it can occur in usual text. */
const SHORTEST = 8;

/**
 * Hides secrets in the data of an event: the known forms, and the values that this process knows. It operates on each
 * text and each field name, not on the JSON text. It does not find a secret with an unknown form, a value that nobody
 * added, or a value in a different encoding, for example base64.
 */
export class Redactor {
  readonly #values = new Set<string>();

  /** For example the key of a run or a provider key. A value that cannot be hidden is refused, and never ignored. */
  add(value: string): void {
    if (value.length < SHORTEST || MARK.includes(value)) throw new Error(`a known secret needs ${SHORTEST} characters or more`);
    this.#values.add(value);
  }

  text(text: string): string {
    // The longest value first. If a value is the start of a different one, the end of the longer one would stay visible.
    const values = [...this.#values].sort((a, b) => b.length - a.length);
    return hideSecrets(Buffer.from(text, "utf8"), values).toString("utf8");
  }

  /** A copy with the same form. Do this before you calculate a hash of the data. */
  data<T>(value: T): T {
    return this.#copy(value) as T;
  }

  /** True if the data contains a secret that `data` would hide. */
  finds(value: unknown): boolean {
    return canonicalJson(this.#copy(value)) !== canonicalJson(value);
  }

  #copy(value: unknown): unknown {
    if (typeof value === "string") return this.text(value);
    if (Array.isArray(value)) return value.map((v) => this.#copy(v));
    if (typeof value !== "object" || value === null) return value;
    const entries = Object.entries(value).map(([k, v]) => [this.text(k), this.#copy(v)] as const);
    if (new Set(entries.map(([k]) => k)).size !== entries.length) throw new Error("two field names are the same after their secrets are hidden");
    return Object.fromEntries(entries);
  }
}
