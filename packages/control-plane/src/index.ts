export { ConfigurationError } from "./errors.ts";
export { type EvaluationContext, evaluate } from "./policy/evaluate.ts";
export { type ScopedLayer, compile, readLayer } from "./policy/compile.ts";
export { type CaseOutcome, type TableOutcome, readPolicyTests, runPolicyTests } from "./policy/table.ts";
export { type ReplayDifference, type RunReplay, replayPolicy } from "./policy/replay.ts";
