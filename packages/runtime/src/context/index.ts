// @req CTX-1, CTX-2, CTX-4, CTX-7, CTX-8
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
  type ContextInput, type ContextItemText, type ContextManifest, type ContextPort, type EventType, type RunEvent, exclusionOf, hashBytes, hashData, manifestFormat, manifestHash, matchesPath,
} from "@harness/contracts";
import { GitReader, PrivateGit, type TreeEntry, isFile } from "@harness/verification";

const FILE = "AGENTS.md";
/** A change of a value changes the hash in the manifest. A change of the rules of this file changes the version. */
const SETTINGS = { file_bytes: 65_536, rules_bytes: 262_144, actions: 50, text_characters: 2_000, bytes_per_token: 3 } as const;
/** For the configuration identity (EVAL-9). */
export const CONTEXT_STRATEGY = { id: "static", version: "1" } as const;

interface Part { readonly source: string; readonly revision: string; readonly reason: string; readonly bytes: Uint8Array }
interface Source { readonly entry: (path: string) => Promise<TreeEntry | undefined>; readonly blob: (sha: string) => Promise<Uint8Array> }
type Of<T extends EventType> = Extract<RunEvent, { envelope: { type: T } }>;
const all = <T extends EventType>(events: readonly RunEvent[], type: T): Of<T>[] => events.filter((e): e is Of<T> => e.envelope.type === type);

/**
 * An instruction file, or undefined if there is none. A file that exists and that the harness cannot supply is an error:
 * the agent must not work without a rule that a person wrote. A link is not followed.
 */
async function instructions(from: Source, path: string, what: string): Promise<Uint8Array | undefined> {
  const entry = await from.entry(path);
  if (entry === undefined) return undefined;
  if (!isFile(entry)) throw new Error(`${path} of ${what} is not a normal file`);
  const bytes = await from.blob(entry.sha);
  if (bytes.length > SETTINGS.file_bytes) throw new Error(`${path} of ${what} has more than ${SETTINGS.file_bytes} bytes`);
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (e) {
    throw new Error(`${path} of ${what} is not correct UTF-8`, { cause: e });
  }
  return bytes;
}

/** The commit of the first delivery stays for the full run, so a later change of the organization has no effect on it. */
async function organizationRules(folder: string, events: readonly RunEvent[]): Promise<Part> {
  const what = "the organization repository", reason = "organization-rules";
  if (!isAbsolute(folder)) throw new Error(`${what} needs a full path`);
  const reader = await GitReader.open(folder);
  try {
    // The search for a repository can find one above the folder.
    if ((reader.at.worktree ?? reader.at.gitDir) !== realpathSync(folder)) throw new Error(`${folder} is not the root of a repository`);
    const recorded = all(events, "context.delivered").flatMap((e) => e.payload.manifest.items).find((i) => i.reason === reason)?.revision;
    const revision = recorded ?? reader.head();
    if (revision === undefined) throw new Error(`${what} has no commit`);
    const bytes = await instructions({ entry: (p) => reader.entry(revision, p), blob: (s) => reader.blob(s) }, FILE, what);
    // Without this error, nobody would see that the rules disappeared.
    if (bytes === undefined) throw new Error(`${what} has no file ${FILE} at ${revision}`);
    return { source: `organization/${FILE}`, revision, reason, bytes };
  } finally {
    reader.close();
  }
}

/** The part of a pattern before its first special character. */
const fixedPart = (pattern: string) => pattern.split(/[*?]/, 1)[0] ?? "";
/** The rules of a module apply to the files below its folder (REPO-7). A module of the plan can have files that do not exist now. */
const applies = (folder: string, patterns: readonly string[], paths: readonly string[]) =>
  patterns.some((p) => fixedPart(p).startsWith(`${folder}/`) || paths.some((f) => f.startsWith(`${folder}/`) && matchesPath(p, f)));

/** An emoji has two parts in a JavaScript text. A cut between them leaves one half, and a provider can refuse it. */
const short = (s: string) => (s.length > SETTINGS.text_characters ? `${s.slice(0, SETTINGS.text_characters).replace(/[\ud800-\udbff]$/, "")} [the harness removed the remaining text]` : s);

/**
 * The same action can occur more than one time. The actions operate one after the other, so an end is for the newest one.
 * An action with no end can have an effect, so its result is not known.
 */
function earlierActions(events: readonly RunEvent[]): { kind: string; target: string; digest: string; end: string }[] {
  const actions: { kind: string; target: string; digest: string; end: string }[] = [], none = "the result is not known";
  for (const e of events) {
    const end = (digest: string, text: string) => { const a = actions.findLast((x) => x.digest === digest); if (a !== undefined) a.end = text; };
    for (const { payload: { action: a } } of all([e], "action.requested")) actions.push({ kind: a.kind, target: a.target, digest: a.digest, end: none });
    for (const { payload: p } of all([e], "action.completed")) end(p.action_digest, "completed");
    for (const { payload: p } of all([e], "action.failed")) end(p.action_digest, "failed");
  }
  return actions;
}

/** What the log knows and what a new session cannot find in the files. It contains text of the agent and of persons, so it is data. */
function facts({ events, reason }: ContextInput, omitted: readonly string[]): string {
  const lines = omitted.map((p) => `- The harness does not supply ${JSON.stringify(p)}, because a secret scan has a finding in it.`);
  const resolved = new Map(all(events, "decision.resolved").map((e) => [e.payload.decision_id, e.payload]));
  for (const { payload: { decision: d } } of all(events, "decision.requested")) {
    const r = resolved.get(d.id);
    if (d.kind !== "question" || r?.kind !== "question") continue;
    lines.push(`- Question of the agent: ${JSON.stringify(short(d.question))}. ${r.answer === undefined ? "No person answered." : `Answer of the person: ${JSON.stringify(short(r.answer))}.`}`);
  }
  for (const e of all(events, "plan.revision_requested")) lines.push(`- Comment of a person about the plan ${e.payload.plan_id}: ${JSON.stringify(short(e.payload.comment))}.`);
  const candidate = events.findLastIndex((e) => e.envelope.type === "candidate.created");
  if (reason === "recovery") {
    const actions = earlierActions(events.slice(candidate + 1)).filter((a) => a.kind !== "fs.read");
    if (actions.length > SETTINGS.actions) lines.push(`- The harness does not show ${actions.length - SETTINGS.actions} older actions.`);
    for (const a of actions.slice(-SETTINGS.actions)) lines.push(`- Earlier action ${a.kind} ${JSON.stringify(short(a.target))}: ${a.end}.`);
    if (actions.length > 0) lines.push("- The files that an earlier command read are not known.");
  }
  return lines.join("\n");
}

/**
 * Selects the context with fixed rules: the instruction files of the organization, of the target commit, and of the
 * modules of the plan, and the facts of the log. The same input gives the same result. It reads no file of a worktree.
 * It does not know if a rule is good, or if two rules conflict. The manifest shows only what the harness supplied (CTX-7).
 */
export class ContextBuilder implements ContextPort {
  async build(input: ContextInput, signal: AbortSignal): Promise<{ manifest: ContextManifest; items: readonly ContextItemText[] }> {
    signal.throwIfAborted();
    const { run, phase, reason, plan, events, organization_repository: organization } = input;
    if (plan === undefined && (phase !== "planning" || reason === "revision")) throw new Error("the plan is necessary");
    const parts: Part[] = [];
    if (organization !== undefined) parts.push(await organizationRules(organization, events));
    signal.throwIfAborted();

    const revision = run.target_commit, what = "the target commit";
    const git = PrivateGit.open(input.git_folder);
    if (!(await git.isCommit(revision))) throw new Error(`${revision} is not a commit in the git folder of the run`);
    const entries = await git.entries(revision);
    const found = new Set(all(events, "secret.scan").flatMap((e) => e.payload.findings.map((f) => f.path)));
    const omitted: string[] = [];
    const add = async (path: string, why: string) => {
      signal.throwIfAborted();
      if (!entries.has(path)) return;
      if (exclusionOf({ status: "resolved", location: "worktree", path }, found.has(path)) !== undefined) {
        if (found.has(path)) omitted.push(path);
        return;
      }
      const bytes = await instructions({ entry: (p) => Promise.resolve(entries.get(p)), blob: (s) => git.blob(s) }, path, what);
      if (bytes !== undefined) parts.push({ source: path, revision, reason: why, bytes });
    };
    await add(FILE, "repository-rules");
    const paths = [...entries.keys()], patterns = plan?.modules.flatMap((m) => m.paths) ?? [];
    const modules = paths.filter((p) => p.endsWith(`/${FILE}`) && applies(p.slice(0, -FILE.length - 1), patterns, paths));
    // The rules of a folder come before the rules of the folders in it.
    for (const p of modules.sort((a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : 1))) await add(p, "module-instructions");
    if (parts.reduce((n, p) => n + p.bytes.length, 0) > SETTINGS.rules_bytes) throw new Error(`the instruction files have more than ${SETTINGS.rules_bytes} bytes`);

    const known = facts(input, omitted);
    if (known !== "") parts.push({ source: "event-log", revision, reason: "run-facts", bytes: new TextEncoder().encode(known) });
    signal.throwIfAborted();

    const last = all(events, "context.delivered").at(-1)?.payload.manifest;
    const candidate = all(events, "candidate.created").at(-1)?.payload.candidate_sha;
    const items = parts.map((p) => ({ ...p, hash: hashBytes(p.bytes) }));
    const manifest = manifestFormat.write({
      schema_version: 1, phase, base_sha: revision,
      ...(candidate === undefined ? {} : { candidate_sha: candidate }), ...(last === undefined ? {} : { previous_manifest_hash: manifestHash(last) }),
      strategy: { ...CONTEXT_STRATEGY, settings_hash: hashData(SETTINGS) }, tokenizer: "bytes-divided-by-3", token_count: "estimate",
      // M2 has no optional material.
      optional_budget_tokens: 0,
      items: items.map((p) => ({ source: p.source, revision: p.revision, source_hash: p.hash, content_hash: p.hash, reason: p.reason, tokens: Math.ceil(p.bytes.length / SETTINGS.bytes_per_token) })),
    });
    return { manifest, items: items.map((p) => ({ content_hash: p.hash, text: Buffer.from(p.bytes).toString("utf8") })) };
  }
}
