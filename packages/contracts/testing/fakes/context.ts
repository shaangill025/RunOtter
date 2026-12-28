import { type ContextInput, type ContextPort, type RunEvent, hashBytes, manifestHash } from "../../src/index.ts";
import { text } from "../archive.ts";
import { MANIFEST } from "../samples.ts";
import type { ContextSubject } from "../suites/context.ts";

const isDelivery = (e: RunEvent): e is Extract<RunEvent, { envelope: { type: "context.delivered" } }> => e.envelope.type === "context.delivered";

/** Two fixed texts: the rules of the repository and, if there is one, of the organization. */
export class FakeContext implements ContextPort {
  readonly repositories: Set<string>;

  constructor(repositories: Iterable<string> = []) {
    this.repositories = new Set(repositories);
  }

  build(input: ContextInput, signal: AbortSignal): ReturnType<ContextPort["build"]> {
    const { organization_repository: organization, plan, phase, reason, run } = input;
    if (signal.aborted) return Promise.reject(new Error("the operation was stopped"));
    if (organization !== undefined && !this.repositories.has(organization)) return Promise.reject(new Error("the organization repository cannot be read"));
    if ((phase !== "planning" || reason === "revision") && plan === undefined) return Promise.reject(new Error("the plan is necessary"));
    const last = input.events.findLast(isDelivery)?.payload.manifest;
    const candidate = input.events.findLast((e) => e.envelope.type === "candidate.created")?.payload;
    const sources = [...(organization === undefined ? [] : [["organization/AGENTS.md", "Rules of the organization"]]), ["AGENTS.md", "Rules of the repository"]] as [string, string][];
    const items = sources.map(([source, content]) => ({ source, text: content, content_hash: hashBytes(text(content)) }));
    return Promise.resolve({
      manifest: {
        ...MANIFEST, phase, base_sha: run.target_commit,
        ...(candidate !== undefined && "candidate_sha" in candidate ? { candidate_sha: candidate.candidate_sha } : {}),
        ...(last === undefined ? {} : { previous_manifest_hash: manifestHash(last) }),
        items: items.map((i) => ({
          source: i.source, revision: run.target_commit, source_hash: i.content_hash, content_hash: i.content_hash, tokens: 6,
          reason: i.source === "AGENTS.md" ? "repository-rules" : "organization-rules",
        })),
      },
      items: items.map((i) => ({ content_hash: i.content_hash, text: i.text })),
    });
  }
}

export function makeFakeContext(): ContextSubject {
  return { context: new FakeContext(["/organization"]), target_text: "Rules of the repository", never_texts: ["Rules of the agent", "KEY="], input: { git_folder: "/fake/git", organization_repository: "/organization" } };
}
