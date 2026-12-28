import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import { tempFolder } from "../testing/index.ts";

/** A certificate for 127.0.0.1 that signs itself, so its file is also the file of the certificate authority. */
export function certificate(dir: string, name: string): { ca: string; key: string } {
  const ca = join(dir, `${name}.pem`), key = join(dir, `${name}.key`);
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", `/CN=${name}`,
    "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", ca], { stdio: "ignore" });
  return { ca, key };
}

export interface Remote {
  readonly address: string;
  /** The folder of the repository of the server. */
  readonly dir: string;
  readonly requests: { url: string; authorization: string | undefined }[];
  branch(name: string): string | undefined;
  /** Answers with this function before git sees the request. True: the request is complete. */
  before: (request: IncomingMessage, response: ServerResponse) => boolean;
}

/** A git server with HTTPS. It accepts only the credential. */
export async function httpsRemote(credential: string, files: { ca: string; key: string }): Promise<Remote> {
  const root = tempFolder(), dir = join(root, "x.git");
  const env = { PATH: process.env["PATH"], HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  execFileSync("git", ["init", "-q", "--bare", "--template=", dir], { env });
  const wanted = `Basic ${Buffer.from(`x-access-token:${credential}`).toString("base64")}`;
  const requests: Remote["requests"] = [];
  const server = createServer({ cert: readFileSync(files.ca), key: readFileSync(files.key) }, (request, response) => {
    requests.push({ url: request.url ?? "", authorization: request.headers.authorization });
    if (remote.before(request, response)) return;
    if (request.headers.authorization !== wanted) {
      response.writeHead(401, { "www-authenticate": "Basic realm=x" }).end(`refused ${request.headers.authorization ?? ""}`);
      return;
    }
    const url = new URL(request.url ?? "", "https://127.0.0.1");
    const p = spawn("git", ["http-backend"], {
      env: {
        ...env, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: "1", REMOTE_USER: "x", PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), REQUEST_METHOD: request.method,
        CONTENT_TYPE: request.headers["content-type"], HTTP_CONTENT_ENCODING: request.headers["content-encoding"], GIT_PROTOCOL: String(request.headers["git-protocol"] ?? ""),
      },
      stdio: ["pipe", "pipe", "ignore"],
    });
    const chunks: Buffer[] = [];
    request.pipe(p.stdin);
    p.stdin.on("error", () => { /* git ended first. */ });
    p.stdout.on("data", (c: Buffer) => chunks.push(c));
    p.on("close", () => {
      const all = Buffer.concat(chunks), end = all.indexOf("\r\n\r\n");
      const headers = Object.fromEntries(all.toString("latin1", 0, end).split("\r\n").map((l) => l.split(": ") as [string, string]));
      response.writeHead(Number.parseInt(headers["Status"] ?? "200", 10), headers).end(all.subarray(end + 4));
    });
  });
  await new Promise<void>((done) => { server.listen(0, "127.0.0.1", done); });
  onTestFinished(() => { server.closeAllConnections(); server.close(); });
  const remote: Remote = {
    address: `https://127.0.0.1:${(server.address() as AddressInfo).port}/x.git`, dir, requests,
    branch: (name) => {
      const file = join(dir, "refs/heads", name);
      return existsSync(file) ? readFileSync(file, "utf8").trim() : undefined;
    },
    before: () => false,
  };
  return remote;
}

/** Puts a program `git` first in the search path. It records each command, also of the processes that git starts. */
export function recordGit(change = ""): { log: string } {
  const dir = tempFolder(), log = join(dir, "log");
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(join(dir, "git"), `#!/bin/sh\necho "$@" >> '${log}'\n${change}\nGIT_TRACE='${log}' exec '${real}' "$@"\n`, { mode: 0o755 });
  const old = process.env["PATH"];
  process.env["PATH"] = `${dir}:${old ?? ""}`;
  onTestFinished(() => { process.env["PATH"] = old; });
  return { log };
}
