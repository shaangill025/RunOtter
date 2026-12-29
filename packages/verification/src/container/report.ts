// @req RUN-14, SEC-3, VER-12
import type { TestEnd } from "@harness/contracts";

/** What a report says about one test file. The candidate made it, so it can be false (limit 4 of the plan). */
export interface TestResult {
  readonly end: TestEnd;
  /** Why it is not `passed`, for the agent and for a person. */
  readonly note?: string;
  /** The tests that failed because of an assertion. */
  readonly red: readonly string[];
  /** The tests that passed. A name that two tests have is here only if both passed. */
  readonly green: ReadonlySet<string>;
  /** The tests with no result, for example `skip` and `todo`. */
  readonly skipped: readonly string[];
}

const START = '{"numTotalTestSuites":';
const nothing = (end: TestEnd, note: string): TestResult => ({ end, note, red: [], green: new Set(), skipped: [] });
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): readonly Record<string, unknown>[] | undefined => (Array.isArray(v) && v.every(isObject) ? v : undefined);

/** The end of the JSON object at `start`. Text of a test can come before it, and a message of vitest after it. */
function endOfObject(text: string, start: number): number | undefined {
  let depth = 0, inText = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inText) {
      if (c === "\\") i++;
      else if (c === '"') inText = false;
    } else if (c === '"') inText = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i + 1;
  }
  return undefined;
}

/** The only report in the output. A second one makes the result ambiguous. In a text of a report, its quotes have a `\`. */
function findReport(text: string): Record<string, unknown> | string {
  const start = text.indexOf(START);
  if (start < 0) return "the output contains no report of vitest. The command in proofs needs --reporter=json --outputFile=/dev/stdout";
  if (text.includes(START, start + 1)) return "the output contains more than one report";
  const end = endOfObject(text, start);
  try {
    const value: unknown = end === undefined ? undefined : JSON.parse(text.slice(start, end));
    return isObject(value) ? value : "the report is not complete";
  } catch {
    return "the report is not valid JSON";
  }
}

/**
 * Only an error with this name is an assertion. A snapshot, `rejects`, and `expect.poll` give a different name in vitest 5,
 * so they show no red test. A thrown text that contains the name is no assertion.
 */
const ASSERTION = /^AssertionError(?: \[ERR_ASSERTION\])?(?::|\n|$)/;

/**
 * Reads the output of one test file in the format `vitest-json` (measured with vitest 5.1.2). `file` is the full path in
 * the container. `exitCode` comes from outside. `quote` makes each text of the commit safe for a note. Each form that is not known gives no proof.
 */
export function readVitestReport(stdout: Uint8Array, exitCode: number, file: string, quote: (text: string, max?: number) => string): TestResult {
  const report = findReport(Buffer.from(stdout).toString("utf8"));
  if (typeof report === "string") return nothing("other-error", report);
  const files = list(report["testResults"])?.filter((f) => f["name"] === file);
  const [own] = files ?? [];
  if (own === undefined || files?.length !== 1) return nothing("other-error", `the report does not contain exactly one result for ${file}`);
  const tests = list(own["assertionResults"]);
  if (tests === undefined || !tests.every((t) => typeof t["fullName"] === "string" && typeof t["status"] === "string")) return nothing("other-error", "the report has a form that is not known");
  const message = typeof own["message"] === "string" ? own["message"] : "";
  if (tests.length === 0) return nothing(endOfLoad(message), `no test operated: ${quote(message, 1000)}`);

  const name = (t: Record<string, unknown>) => String(t["fullName"]);
  const names = (all: readonly string[]) => all.slice(0, 20).map((n) => quote(n)).join(", ");
  const failed = tests.filter((t) => t["status"] === "failed");
  const notGreen = new Set(tests.filter((t) => t["status"] !== "passed").map(name));
  const skipped = tests.filter((t) => t["status"] !== "passed" && t["status"] !== "failed").map(name);
  const green = new Set(tests.map(name).filter((n) => !notGreen.has(n)));
  // A second error of the same test, for example of a type, can be the true cause.
  const isRed = ({ failureMessages: m }: Record<string, unknown>) => Array.isArray(m) && m.length > 0 && m.every((x) => typeof x === "string" && ASSERTION.test(x));
  const red = failed.filter(isRed).map(name);
  const other = (note: string): TestResult => ({ end: "other-error", note, red: [], green, skipped });
  if (failed.length > 0) {
    if (exitCode === 0) return other("the report shows a failed test, but the command ended with code 0");
    if (red.length === 0) return other(`no test failed because of an assertion (AssertionError): ${names(failed.map(name))}`);
    return { end: "assertion-failed", note: `these tests failed because of an assertion: ${names(red)}`, red, green, skipped };
  }
  if (own["status"] !== "passed" || exitCode !== 0) return other(`no test failed, but the file or the command did (code ${exitCode}): ${quote(message, 1000)}`);
  if (green.size === 0) return other("each test was left out");
  return { end: "passed", red, green, skipped };
}

/** Why a file has no test. The text is only for the message: each of these ends gives no proof. */
function endOfLoad(message: string): TestEnd {
  if (/^(?:Cannot find (?:module|package)|Failed to resolve import|Failed to load url)\b/i.test(message)) return "import-error";
  return /^(?:Transform failed|Build failed|Parse failure)|\bSyntaxError\b|\[PARSE_ERROR\]/.test(message) ? "build-error" : "other-error";
}
