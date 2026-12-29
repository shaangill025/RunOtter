// @req ORG-9, SEC-1
import type { ControlPlaneClient } from "@harness/contracts";
import { LocalIdentity, type PersonTokenRequest } from "../identity/issuer.ts";
import { readSigningKey } from "../identity/key.ts";
import { readOrganization, readOrganizationLayers } from "../org/organization.ts";
import { LocalControlPlane } from "./client.ts";

export interface LocalAccess {
  readonly client: ControlPlaneClient;
  /** Makes a token for a person of `org.yaml`. Keep it only in memory. */
  readonly personToken: (request: PersonTokenRequest) => string;
}

/** Connects the parts of the profile `local`. `home` is the full path of `~/.harness`. The key is read one time. */
export function openControlPlane(home: string, now: () => number = Date.now): LocalAccess {
  const identity = new LocalIdentity(readSigningKey(home));
  return {
    client: new LocalControlPlane({ identity, now, organization: () => readOrganization(home), layers: (org, team) => readOrganizationLayers(home, org, team) }),
    personToken: (request) => identity.issuePersonToken(readOrganization(home), request, Math.floor(now() / 1000)),
  };
}
