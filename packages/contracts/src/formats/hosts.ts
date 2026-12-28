// @req SBX-3, POL-19
/** A full host name: small letters, two or more parts, no address and no pattern. */
const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function isHostName(name: string): boolean {
  return HOST.test(name);
}

/** A permitted host can receive data. For these services, a list by name cannot separate the accounts. Not complete (SBX-3). */
export const GIT_SERVICE_HOSTS: readonly string[] = [
  "github.com", "gitlab.com", "bitbucket.org", "codeberg.org", "dev.azure.com", "visualstudio.com",
];

const normal = (name: string) => name.toLowerCase().replace(/\.+$/, "");

/** The service itself and each name below it. The policy compilation and the proxy use this function. */
export function isGitServiceHost(name: string): boolean {
  const n = normal(name);
  return GIT_SERVICE_HOSTS.some((h) => n === h || n.endsWith(`.${h}`));
}

/** The form of a pattern in a rule: a full name, or `*.` and a full name. Each other form is an error, for example `*` or an address. */
export function isHostPattern(pattern: string): boolean {
  const p = normal(pattern);
  return isHostName(p.startsWith("*.") ? p.slice(2) : p);
}

/** A pattern is a full name, or `*.` and a name. `*.a.com` does not match `a.com`. */
export function matchesHost(pattern: string, name: string): boolean {
  const p = normal(pattern), n = normal(name);
  return p.startsWith("*.") ? n.endsWith(p.slice(1)) && n.length > p.length - 1 : p === n;
}
