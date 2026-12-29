// @req CTX-3
import { randomBytes } from "node:crypto";

/** The three sources of rules (CTX-3). */
export type RulesOf = "organization" | "repository" | "module";

/**
 * Puts text between two lines with the mark of the session. The mark is random, so a file cannot contain it before the
 * session. There are two envelopes: `rules` for the instruction files that the context builder selected, and `data` for
 * all other text. This shows the origin only. It does not prevent that the model obeys the data: the gate and the
 * sandbox are the controls.
 */
export class Marks {
  readonly value: string;
  constructor(value: string = randomBytes(12).toString("hex")) {
    this.value = value;
  }

  /**
   * The model knows the mark and can write it into a file, so it is removed from all text that the harness did not write.
   * One half of an emoji becomes a different character, because a provider can refuse it.
   */
  clean(text: string): string {
    return text.replaceAll(this.value, "[mark removed]").toWellFormed();
  }

  data(origin: string, text: string): string {
    // JSON keeps the origin on one line.
    return `[data ${this.value} from ${JSON.stringify(this.clean(origin))}]\n${this.clean(text)}\n[end of data ${this.value}]`;
  }

  /** Only for a rule file of the manifest. */
  rules(of: RulesOf, origin: string, text: string): string {
    return `[rules ${this.value} of the ${of} from ${JSON.stringify(this.clean(origin))}]\n${this.clean(text)}\n[end of rules ${this.value}]`;
  }
}
