// @req ORG-7
import { homedir } from "node:os";
import { join } from "node:path";
import { ConfigurationError, initOrganization } from "@harness/control-plane";
import { IncorrectInputError } from "@harness/verification";
import { type CommandGroup, parse, printable } from "./shared.ts";

const USAGE = `harness init [options]
  Makes the organization of one person in ~/.harness: org.yaml, the policy of the organization, and the signing key.
  It changes no file that exists.

  --org <name>       the default is my-co
  --team <name>      the default is core
  --person <name>    the default is me
  --image <name>     the sandbox image with its digest: name@sha256:... . Without it, no run can start

Exit codes: 0 complete, 1 unexpected error, 64 incorrect input or an incorrect file`;

const OPTIONS = { org: { type: "string" }, team: { type: "string" }, person: { type: "string" }, image: { type: "string" } } as const;

export const init: CommandGroup = {
  usage: USAGE,
  commands: {
    init(args, io) {
      const { values: v, positionals } = parse(args, OPTIONS);
      if (positionals.length > 0) throw new IncorrectInputError("init has no arguments, only options");
      try {
        const r = initOrganization({
          home: join(homedir(), ".harness"), org: v.org ?? "my-co", team: v.team ?? "core", person: v.person ?? "me", now: Date.now(),
          ...(v.image === undefined ? {} : { image: v.image }),
        });
        for (const p of r.created) io.out(printable(`created: ${p}`));
        for (const p of r.kept) io.out(printable(`not changed: ${p}`));
        for (const n of r.notes) io.out(printable(`note: ${n}`));
      } catch (e) {
        throw e instanceof ConfigurationError ? new IncorrectInputError(e.message) : e;
      }
      return Promise.resolve(0);
    },
  },
};
