// @req ORG-2, ORG-3, ORG-9
import { join } from "node:path";
import { type Organization, type PersonClaims, type Role, foldPath, organizationFormat } from "@harness/contracts";
import { readdirSync } from "node:fs";
import { ConfigurationError } from "../errors.ts";
import { type ScopedLayer, readLayer } from "../policy/compile.ts";
import { readYaml } from "../yaml.ts";
import { examineFolder, examineHome, readProtected } from "./files.ts";

const NEXT_STEP = "Start `harness init` first";

/** Reads `org.yaml` again at each call, so a changed role or waiver applies to the next request. */
export function readOrganization(home: string): Organization {
  if (!examineHome(home)) throw new ConfigurationError(`the folder ${home} is absent. ${NEXT_STEP}`);
  const file = join(home, "org.yaml");
  const text = readProtected(file, "own");
  if (text === undefined) throw new ConfigurationError(`${file} is absent. ${NEXT_STEP}`);
  const org = readYaml(text, file, (data) => organizationFormat.read(data));
  if (org.profile !== "local") throw new ConfigurationError(`${file}: the profile ${org.profile} needs an external identity provider, which comes in M5`);
  return org;
}

/** The layers of the organization and of the team. A team with no file has no layer. */
export function readOrganizationLayers(home: string, org: Organization, team: string): ScopedLayer[] {
  const folder = join(home, "policy"), teams = join(folder, "teams");
  if (!examineFolder(folder, "own")) throw new ConfigurationError(`${folder} is absent. ${NEXT_STEP}`);
  const file = join(folder, "organization.yaml");
  const text = readProtected(file, "own");
  if (text === undefined) throw new ConfigurationError(`${file} is absent. ${NEXT_STEP}`);
  const layers = [readLayer(text, "organization", file)];
  if (!examineFolder(teams, "own")) return layers;
  // A policy file with a slightly incorrect name would have no effect, and nobody would see it.
  const known = org.teams.map((t) => `${t.id}.yaml`);
  const wrong = readdirSync(teams).find((n) => !n.startsWith(".") && /\.ya?ml$/i.test(n) && !known.includes(n));
  if (wrong !== undefined) throw new ConfigurationError(`${join(teams, wrong)} does not have the name of a team of org.yaml, with the ending .yaml`);
  const twice = known.find((n, i) => known.findIndex((m) => foldPath(m) === foldPath(n)) !== i);
  if (twice !== undefined) throw new ConfigurationError(`two teams of org.yaml can have the same policy file: ${twice}`);
  const own = join(teams, `${team}.yaml`);
  const teamText = readProtected(own, "own");
  return teamText === undefined ? layers : [...layers, readLayer(teamText, "team", own)];
}

export const teamsOf = (org: Organization, person: string): string[] => org.teams.filter((t) => t.members.includes(person)).map((t) => t.id);
/** `Object.hasOwn`: a person with the name `constructor` must not get a property of the object. */
export const rolesOf = (org: Organization, person: string): readonly Role[] => (Object.hasOwn(org.roles, person) ? org.roles[person] ?? [] : []);

/** The claims, without each team and role that the person does not have in `org.yaml` now. A token never adds a permission. */
export function currentPerson(org: Organization, claims: PersonClaims): PersonClaims {
  const teams = teamsOf(org, claims.subject), roles = rolesOf(org, claims.subject);
  return { ...claims, team_ids: claims.team_ids.filter((t) => teams.includes(t)), roles: claims.roles.filter((r) => roles.includes(r)) };
}
