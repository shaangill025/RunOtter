// @req ORG-2, ORG-3, ORG-5, ORG-6, ORG-7, CTX-8
import { z } from "zod";
import { VersionedSchema } from "../formats/version.ts";
import { isUnique, zDate, zId, zText, zVersion1 } from "./common.ts";
import { zCredentialName } from "./models.ts";

export const ROLES = ["requester", "approver", "policy-owner", "operator", "budget-owner"] as const;
export const zRole = z.enum(ROLES);
export type Role = z.infer<typeof zRole>;

/** The only rule that a waiver can remove in M2 (ORG-5). */
export const zWaiverRule = z.enum(["approver-differs-from-requester"]);
export type WaiverRule = z.infer<typeof zWaiverRule>;
/** What an event records about a waiver that was used (ORG-6). */
export const zAppliedWaiver = z.strictObject({ rule: zWaiverRule, owner: zId, expires: zDate });
export type AppliedWaiver = z.infer<typeof zAppliedWaiver>;

/** A folder on this computer: a full path, or a path from the home folder. A relative path depends on the caller. */
const zLocalFolder = zText.refine((p) => /^(?:\/|~\/)/.test(p) && !p.split("/").includes("..") && !p.includes("\0"), "the folder needs a full path, or a path that starts with ~/");
const zBranch = zText.refine((b) => /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(b) && !/\.\.|\/\/|\.lock$|[./]$/.test(b), "not the name of a branch");
/** `kind` gives the fixed address. The file contains no address and no certificate. */
export const zGitHostEntry = z.strictObject({
  kind: z.enum(["github"]),
  owner: z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/),
  name: z.string().regex(/^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/),
  credential: zCredentialName,
});
export type GitHostEntry = z.infer<typeof zGitHostEntry>;
export const zRepositoryEntry = z.strictObject({ id: zId, team: zId, path: zLocalFolder, target_branch: zBranch, git_host: zGitHostEntry });
export type RepositoryEntry = z.infer<typeof zRepositoryEntry>;

/** `~/.harness/org.yaml`. */
export const zOrganization = z
  .strictObject({
    schema_version: zVersion1,
    org: zId,
    teams: z.array(z.strictObject({ id: zId, members: z.array(zId) })).min(1),
    roles: z.record(zId, z.array(zRole)),
    exceptions: z.array(z.strictObject({ rule: zWaiverRule, waived: z.boolean(), owner: zId, expires: zDate })).default([]),
    knowledge: z.strictObject({ repo: zLocalFolder }).optional(),
    repositories: z.array(zRepositoryEntry).default([]),
    profile: z.enum(["local", "company"]),
  })
  .refine((o) => isUnique(o.teams.map((t) => t.id)), "a team is named two times")
  .refine((o) => isUnique(o.repositories.map((r) => r.id)), "a repository ID is used two times")
  .refine((o) => isUnique(o.repositories.map((r) => r.path)), "a folder is used for two repositories")
  .refine((o) => isUnique(o.exceptions.map((e) => e.rule)), "a rule has two exceptions")
  .refine((o) => o.repositories.every((r) => o.teams.some((t) => t.id === r.team)), "a repository names a team that does not exist")
  .refine((o) => [...o.teams.flatMap((t) => t.members), ...o.exceptions.map((e) => e.owner)].every((p) => Object.hasOwn(o.roles, p)), "a person has no entry in roles");
export type Organization = z.infer<typeof zOrganization>;
export const organizationFormat = new VersionedSchema<Organization>("organization", { version: 1, schema: zOrganization });

/** A waiver applies until the end of its expiry date in UTC. `now` is in milliseconds. */
export function activeWaiver(org: Organization, rule: WaiverRule, now: number): AppliedWaiver | undefined {
  const e = new Map(org.exceptions.map((x) => [x.rule, x])).get(rule);
  if (e?.waived !== true || now >= Date.parse(`${e.expires}T00:00:00Z`) + 86_400_000) return undefined;
  return { rule: e.rule, owner: e.owner, expires: e.expires };
}
