// @req CTX-3
import { MAX_EXPLANATION, type Phase, zPlan } from "@harness/contracts";
import { type Fields, isFields } from "./formats/data.ts";

export type Final =
  | { readonly type: "question"; readonly text: string; readonly blocking: boolean }
  /** For `planning`, the text is one JSON object with the fields of `PlanDraft`. */
  | { readonly type: "message"; readonly text: string }
  | { readonly type: "incorrect"; readonly errors: string };

const zPlanDraft = zPlan.pick({ summary: true, steps: true, modules: true, assumptions: true, non_goals: true });
/** What the agent writes of a plan. The runtime adds the ID, the run, the version, and the hash of the task. */
export type PlanDraft = ReturnType<typeof zPlanDraft.parse>;

/** One object, also in one block of Markdown code. Text before or after it is an error. */
function objectOf(text: string): Fields | undefined {
  const inner = /^```(?:json)?\n([\s\S]*)\n```$/.exec(text)?.[1] ?? text;
  try {
    const v: unknown = JSON.parse(inner);
    return isFields(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Reads the last answer of a phase. A plan or a question with an error goes back to the model. */
export function readFinal(phase: Phase, answer: string): Final {
  const text = answer.trim();
  const o = objectOf(text);
  if (o !== undefined && Object.keys(o).join() === "question") {
    const q = o["question"];
    if (isFields(q) && typeof q["text"] === "string" && q["text"].trim() !== "" && typeof q["blocking"] === "boolean" && Object.keys(q).length === 2)
      return { type: "question", text: q["text"], blocking: q["blocking"] };
    return { type: "incorrect", errors: "a question has the fields text (a text) and blocking (true or false)" };
  }
  if (phase !== "planning") {
    if (text === "") return { type: "incorrect", errors: "the answer has no text" };
    return text.length > MAX_EXPLANATION ? { type: "incorrect", errors: `the explanation has more than ${MAX_EXPLANATION} characters` } : { type: "message", text };
  }
  if (o === undefined) return { type: "incorrect", errors: "the answer is not one JSON object" };
  const r = zPlanDraft.safeParse(o);
  if (r.success) return { type: "message", text: JSON.stringify(r.data) };
  return { type: "incorrect", errors: r.error.issues.slice(0, 5).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") };
}
