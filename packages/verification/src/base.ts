// @req VER-20
import { IncorrectInputError } from "./errors.ts";
import { type GitReader, readRef, readSymbolicRef } from "./git.ts";

export interface Base {
  /** For the changed paths. */
  readonly diffBase: string;
  /** For `checks.yaml` and the verify scripts. */
  readonly rulesCommit: string;
  readonly source: string;
}

export type BaseOption = { readonly base: string } | { readonly target: string } | undefined;

/**
 * Finds the two commits. The rules come from the newest commit of the target branch: with the merge base,
 * a commit that starts from an old commit could use old, weaker checks. No file of the commit has an effect.
 */
export async function findBase(git: GitReader, commit: string, option: BaseOption): Promise<Base> {
  await git.requireCommit(commit, "the commit");
  if (option !== undefined && "base" in option) {
    await git.requireCommit(option.base, "the base");
    if (option.base === commit) throw new IncorrectInputError("the base is the examined commit");
    if (!(await git.mergeBases(option.base, commit)).includes(option.base))
      throw new IncorrectInputError("the commit of --base is not an ancestor of the examined commit");
    return { diffBase: option.base, rulesCommit: option.base, source: "the option --base" };
  }
  // An incomplete history gives an older merge base, and a merge can then hide a deleted file of the target branch.
  if (git.isShallow) throw new IncorrectInputError("the history of this repository is not complete (.git/shallow); get the full history, or give --base");
  const { ref, source } = await targetBranch(git, option?.target);
  const tip = readRef(git.at, ref);
  if (tip === undefined) throw new IncorrectInputError(`the target branch ${ref} (${source}) does not exist`);
  await git.requireCommit(tip, "the target branch");
  const bases = await git.mergeBases(tip, commit);
  const [diffBase] = bases;
  if (diffBase === undefined || bases.length > 1)
    throw new IncorrectInputError(`the commit and ${ref} have ${bases.length === 0 ? "no" : "more than one"} merge base; give --base`);
  if (diffBase === commit) throw new IncorrectInputError(`the commit is already in ${ref}; give --base`);
  return { diffBase, rulesCommit: tip, source: `${source}, ${ref}` };
}

export async function targetBranch(git: GitReader, option: string | undefined): Promise<{ ref: string; source: string }> {
  const hasOrigin = (await git.configValue("remote.origin.url")) !== undefined;
  const ref = (branch: string) => (hasOrigin ? `refs/remotes/origin/${branch}` : `refs/heads/${branch}`);
  if (option !== undefined) return { ref: ref(option), source: "the option --target" };
  const setting = await git.configValue("harness.targetBranch");
  if (setting !== undefined) return { ref: ref(setting), source: "the setting harness.targetBranch" };
  const head = hasOrigin ? readSymbolicRef(git.at, "refs/remotes/origin/HEAD") : undefined;
  if (head === undefined) throw new IncorrectInputError("no target branch is known; give --base or --target, or set harness.targetBranch");
  return { ref: head, source: "the default branch of origin" };
}
