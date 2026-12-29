// @req CTX-3
import { randomBytes } from "node:crypto";

/**
 * Puts text of a different origin between two lines with the mark of the session. The mark is random, so a file cannot
 * contain it before the session. This shows the origin only. It does not prevent that the model obeys the text: the gate
 * and the sandbox are the controls.
 */
export class Marks {
  readonly value: string;
  constructor(value: string = randomBytes(12).toString("hex")) {
    this.value = value;
  }

  data(origin: string, text: string): string {
    // The model knows the mark and can write it into a file, so it is removed from all data. JSON keeps the origin on one line.
    const clean = (s: string) => s.replaceAll(this.value, "[mark removed]");
    return `[data ${this.value} from ${JSON.stringify(clean(origin))}]\n${clean(text)}\n[end of data ${this.value}]`;
  }
}
