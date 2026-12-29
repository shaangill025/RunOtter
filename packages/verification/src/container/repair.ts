// @req VER-4, VER-10, RUN-29, SEC-3
import type { EvidencePort, Feedback, Payload, RunEvent, RunIdentity } from "@harness/contracts";
import { type CheckRecord, type CommandRecord, RECORD_TYPE } from "./records.ts";
import { hideSecrets } from "../secrets.ts";

const isEvent = <T extends RunEvent["envelope"]["type"]>(type: T) => (e: RunEvent): e is Extract<RunEvent, { envelope: { type: T } }> => e.envelope.type === type;
/** The start and the end of one output. Errors are usually at the end. */
const HEAD = 4000, TAIL = 12_000;

/** Keeps the start and the end, and says how much is absent. */
export function shorten(text: string, head = HEAD, tail = TAIL): string {
  if (text.length <= head + tail) return text;
  const absent = text.length - head - tail;
  return `${text.slice(0, head).toWellFormed()}\n[the harness left out ${absent} characters here]\n${text.slice(-tail).toWellFormed()}`;
}

/**
 * What the agent gets for a repair: the failed checks of this commit in the current cycle, and the reason of a person who
 * denied it. The source of each text is the log and the evidence store, so the result is the same after a crash.
 *
 * It has no input for the result of an evaluation. Each output is text of the candidate commit: it is only data.
 */
export async function repairFeedback(store: EvidencePort, input: { readonly run: RunIdentity; readonly candidate_sha: string; readonly events: readonly RunEvent[] }, secrets: readonly string[]): Promise<readonly Feedback[]> {
  const { run, candidate_sha } = input;
  const events = input.events.filter((e) => e.envelope.run_id === run.run_id && e.envelope.org_id === run.org_id);
  // A repair can give the same commit again. The results before it are from an earlier cycle.
  const now = events.slice(events.findLastIndex(isEvent("candidate.created")) + 1);
  const failed = now.filter(isEvent("check.result")).map((e) => e.payload).filter((r) => r.result === "failed" && r.candidate_sha === candidate_sha);
  const reasons = new Map(now.filter(isEvent("decision.resolved")).map(({ payload: p }) => [p.decision_id, p.kind === "question" ? undefined : p.reason]));
  const items = now.filter(isEvent("evidence.added")).map((e) => e.payload.evidence).filter((e) => e.candidate_sha === candidate_sha && e.run_id === run.run_id && e.org_id === run.org_id);

  const read = async (id: string): Promise<string | undefined> => {
    if (!items.some((i) => i.id === id)) return undefined;
    try {
      const content = await store.read(run.org_id, run.run_id, id);
      return content === undefined ? undefined : hideSecrets(content, secrets).toString("utf8");
    } catch {
      // A damaged file. The check stays failed, and the text says that its output is absent.
      return undefined;
    }
  };
  const records = new Map<string, CheckRecord>();
  for (const i of items.filter((x) => x.media_type === RECORD_TYPE)) {
    const record = asRecord(await read(i.id));
    if (record !== undefined) records.set(record.check_id, record);
  }

  const feedback: Feedback[] = [];
  for (const { check_id, source } of failed) {
    if (source.type === "person") {
      feedback.push({ type: "verification-denied", reason: reasons.get(source.decision_id) ?? source.reason });
      continue;
    }
    const parts = [describe(source)];
    for (const c of records.get(check_id)?.commands ?? []) {
      const text = await read(c.output);
      parts.push([headOf(c), text === undefined ? "The output is not available." : shorten(text)].join("\n"));
    }
    if (parts.length === 1) parts.push("The output is not available.");
    feedback.push({ type: "failed-check", check_id, candidate_sha, output: parts.join("\n\n") });
  }
  return feedback;
}

function describe(source: Exclude<Payload<"check.result">["source"], { type: "person" }>): string {
  if (source.type === "check") return `The command ended with: ${source.end}${source.exit_code === undefined ? "" : `, code ${source.exit_code}`}.`;
  if (source.target_end === undefined) return `The test must pass on the candidate commit. It ended with: ${source.candidate_end}.`;
  return `The test must end with assertion-failed on the target commit and pass on the candidate commit. It ended with: ${source.target_end}, and then ${source.candidate_end}.`;
}

const headOf = (c: CommandRecord) => [
  `${c.side === undefined ? "Command" : `Command on the ${c.side} commit`}: ${shorten(JSON.stringify(c.command), 500, 500)}`,
  ...(c.expected_exit === undefined || c.expected_exit === 0 ? [] : [`The expected code is ${c.expected_exit}.`]),
  ...(c.note === undefined ? [] : [shorten(c.note, 1000, 1000)]),
  ...(c.truncated ? ["The command gave more output than the harness keeps."] : []),
].join("\n");

/** The harness wrote it, but a file of the store is still only data. */
function asRecord(text: string | undefined): CheckRecord | undefined {
  try {
    const v = JSON.parse(text ?? "") as Partial<CheckRecord>;
    return typeof v.check_id === "string" && Array.isArray(v.commands) ? (v as CheckRecord) : undefined;
  } catch {
    return undefined;
  }
}
