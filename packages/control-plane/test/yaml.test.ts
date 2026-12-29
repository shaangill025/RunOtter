import { describe, expect, it } from "vitest";
import { ConfigurationError } from "../src/index.ts";
import { MAX_FILE_BYTES, readYaml } from "../src/yaml.ts";

const read = (text: string) => readYaml(text, "the file", (x) => x);
/** As much text as the limit permits. */
function fill(start: string, part: (i: number) => string): string {
  const parts = [start];
  for (let i = 0, size = Buffer.byteLength(start); ; i++) {
    const p = part(i);
    size += p.length;
    if (size > MAX_FILE_BYTES) return parts.join("");
    parts.push(p);
  }
}

describe("readYaml", () => {
  // Each one took more than 1 second with a quadratic step or a large file. The time limit has room for a slow computer.
  it.each([
    ["keys", fill("", (i) => `k${i}:\n`)], ["keys in one line", `${fill("{", (i) => `k${i},`).slice(0, -2)}}`], ["tags", fill("a: ", () => "!x ")], ["anchors", fill("", (i) => `a${i}: &a${i} 1\n`)],
    ["aliases", fill("a: &a [1]\nb: [", () => "*a,")], ["open lists", fill("", () => "[")], ["levels", fill("", () => "- ")], ["empty lines", fill("", () => "\n")],
  ])("POL-3 the largest permitted file with many %s needs little time", (_, text) => {
    const start = process.cpuUsage();
    try {
      read(text);
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigurationError);
      expect((e as Error).message.length).toBeLessThan(5000);
    }
    const { user } = process.cpuUsage(start);
    expect(user / 1000).toBeLessThan(5000);
  }, 60_000);

  it("POL-3 a file above the limit is refused before the parser reads it", () => {
    expect(() => read(`#${"x".repeat(MAX_FILE_BYTES)}`)).toThrow("too large. The limit is 64 KB");
    expect(() => read(`#${"é".repeat(MAX_FILE_BYTES / 2)}`)).toThrow("too large");
    expect(read(`a: 1\n#${"x".repeat(MAX_FILE_BYTES - 6)}`)).toEqual({ a: 1 });
  });

  it("POL-3 a directive is refused, so version 1.1 and its merge keys never apply", () => {
    for (const t of ["%YAML 1.1\n---\na: yes", "%YAML 1.2\n---\na: 1", "%TAG ! tag:x,2000:\n---\na: 1", "\uFEFF%YAML 1.1\n---\na: 1", "# x\n%YAML 1.1\n---\na: 1", "a: 1\n...\n%YAML 1.1\n---\na: 1"]) expect(() => read(t), t).toThrow("directive");
    expect(read("a: '50%'\nb: yes")).toEqual({ a: "50%", b: "yes" });
    expect(read("x: &x { a: 1 }\ny: { <<: *x }")).toEqual({ x: { a: 1 }, y: { "<<": { a: 1 } } });
  });

  it("POL-3 a repeated key is refused at each level, also in a different form, and the message names the line of an error", () => {
    for (const t of ["a: 1\na: 2", "x: { a: 1, 'a': 2 }", "- a: 1\n  \"a\": 2", "1: a\n'1': b"]) expect(() => read(t), t).toThrow("two times");
    for (const t of ["[a]: 1", "{ a: 1 }: 1", "&x a: 1\n*x : 2"]) expect(() => read(t), t).toThrow(ConfigurationError);
    expect(read("x: { a: 1 }\ny: { a: 1 }")).toEqual({ x: { a: 1 }, y: { a: 1 } });
    expect(() => read("a: 1\nb: 'x")).toThrow(/^the file is not correct YAML: [^\n]* at line 2$/);
  });

  it("POL-3 too many levels are an error of the configuration, also if the schema finds them", () => {
    expect(() => read("[".repeat(20_000) + "]".repeat(20_000))).toThrow(ConfigurationError);
    expect(() => readYaml("a: 1", "the file", () => { throw new RangeError("Maximum call stack size exceeded"); })).toThrow("the file is not correct: it has too many levels");
  });
});
