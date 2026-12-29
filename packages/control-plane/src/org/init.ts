// @req ORG-7
import { dirname, join } from "node:path";
import { type Organization, type PolicyLayer, ROLES, organizationFormat, policyFormat, zId, zImage } from "@harness/contracts";
import { stringify } from "yaml";
import { ConfigurationError } from "../errors.ts";
import { createSigningKey, findSigningKey, keyFile } from "../identity/key.ts";
import { readLayer } from "../policy/compile.ts";
import { createFile, ensureFolder, examineFolder, examineHome, readProtected, removeOldParts } from "./files.ts";
import { readOrganization, readOrganizationLayers } from "./organization.ts";

const DAY = 86_400_000;
/** The waiver ends, so a person must decide again. */
const WAIVER_DAYS = 180;

export interface InitRequest {
  /** The full path of `~/.harness`. */
  readonly home: string;
  readonly org: string;
  readonly team: string;
  readonly person: string;
  /** The name of the sandbox image with its digest. Without it, no run can start. */
  readonly image?: string;
  /** In milliseconds. */
  readonly now: number;
}

export interface InitResult {
  readonly created: readonly string[];
  readonly kept: readonly string[];
  readonly notes: readonly string[];
}

/** Makes the organization of one person. It changes no file that exists. Two of these commands can operate at the same time. */
export function initOrganization(r: InitRequest): InitResult {
  const { home } = r;
  for (const [name, value] of Object.entries({ org: r.org, team: r.team, person: r.person }))
    if (!zId.safeParse(value).success) throw new ConfigurationError(`the ${name} needs a name with letters, digits, and . _ : -`);
  if (r.image !== undefined && !zImage.safeParse(r.image).success) throw new ConfigurationError("the image needs a name and its digest, for example sandbox@sha256:..., with no tag");
  const orgFile = join(home, "org.yaml"), folder = join(home, "policy"), policyFile = join(folder, "organization.yaml");

  // All that exists is examined first, so an error leaves no new file.
  if (examineHome(home)) {
    findSigningKey(home);
    if (readProtected(orgFile, "own") !== undefined) readOrganization(home);
    const text = examineFolder(folder, "own") ? readProtected(policyFile, "own") : undefined;
    if (text !== undefined) readLayer(text, "organization", policyFile);
  }
  ensureFolder(home, "own");
  ensureFolder(folder, "own");
  for (const f of [home, folder, dirname(keyFile(home))]) if (examineFolder(f, "own")) removeOldParts(f);
  const made: [string, boolean][] = [
    [keyFile(home), createSigningKey(home)],
    [policyFile, createFile(policyFile, organizationPolicy(r.image))],
    // The last one: the other commands say that `harness init` is necessary until this file exists.
    [orgFile, createFile(orgFile, organization(r))],
  ];

  // Also a file that a different command made at the same time must be correct.
  findSigningKey(home);
  const org = readOrganization(home);
  const [layer] = readOrganizationLayers(home, org, org.teams[0]?.id ?? "");
  const notes: string[] = [];
  const isNew = made.some(([f, isMade]) => f === orgFile && isMade);
  const waiver = org.exceptions.find((e) => e.waived);
  if (isNew && waiver !== undefined) notes.push(`You can approve your own plans until the end of ${waiver.expires} (UTC). Then renew the waiver in ${orgFile}, or let a second person approve.`);
  if (layer?.policy.sandbox?.image === undefined) notes.push(`${policyFile} has no sandbox.image. No run can start until you write the name of an image with its digest there.`);
  if (org.repositories.length === 0) notes.push(`${orgFile} lists no repository. A run is possible only in a repository of this list.`);
  if (isNew) notes.push("The network list of the policy is empty: a container has no network until you name a host.");
  notes.push("The key does not protect against a different program of the same user: such a program can also approve a plan.");
  return { created: made.filter(([, m]) => m).map(([f]) => f), kept: made.filter(([, m]) => !m).map(([f]) => f), notes };
}

function organization({ org, team, person, now }: InitRequest): string {
  const data: Organization = organizationFormat.write({
    schema_version: 1, org, teams: [{ id: team, members: [person] }], roles: { [person]: [...ROLES] },
    exceptions: [{ rule: "approver-differs-from-requester", waived: true, owner: person, expires: new Date(now + WAIVER_DAYS * DAY).toISOString().slice(0, 10) }],
    repositories: [], profile: "local",
  });
  return `# The organization of the harness. Only the policy owner changes this file. An agent has no access to it.
${stringify(data)}`;
}

/** The values of the example in SPEC.md, section 5. It has no rule: a lower layer names the actions that it permits. */
function organizationPolicy(image: string | undefined): string {
  const layer: PolicyLayer = policyFormat.write({
    schema_version: 2, tier: 1, assurance: { minimum: "A2" }, engines: ["own-loop"], models: ["default"],
    budgets: { steps: 60, usd: 5, minutes: 30, tool_seconds: 120, repair_cycles: 3, plan_revisions: 2, questions: 3, child_depth: 3 },
    waits: { decision_minutes: 60, question_minutes: 60 }, limits: { usd_per_person_per_day: 20, open_agent_prs: 5 }, evidence: { keep_days: 90 },
    sandbox: { ...(image === undefined ? {} : { image }), cpus: 2, memory_mb: 4096, processes: 512, disk_mb: 4096 },
    network: { hosts: [], check_hosts: [] }, server_tools: [],
  });
  return `# The policy of the organization. A team or a repository can only make it more strict.
# network: a host must be in this list and in each lower layer that has a list.
# sandbox.image: the name of the image with its digest, for example sandbox@sha256:... . No run starts without it.
${stringify(layer)}`;
}
