// The program of the sidecar. The list of the Git services is always connected: no option or variable turns it off.
import { isGitServiceHost } from "../../../contracts/src/formats/hosts.ts";
import { runSidecar } from "../../src/sandbox/sidecar/main.ts";

runSidecar(isGitServiceHost);
