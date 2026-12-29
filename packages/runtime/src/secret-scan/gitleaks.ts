// @req SEC-6
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import type { Sha256 } from "@harness/contracts";

/**
 * The version of gitleaks, and the hash of the official archive for each platform, from the file
 * `gitleaks_8.30.1_checksums.txt` of the release. The archive is locked, not the program, because the release gives only the
 * hashes of the archives. CI locks the same archive for Linux.
 */
export interface GitleaksLock {
  readonly version: string;
  /** The key is `<process.platform>-<process.arch>`. */
  readonly archives: Readonly<Record<string, Sha256>>;
}
export const GITLEAKS: GitleaksLock = {
  version: "8.30.1",
  archives: {
    "darwin-arm64": "sha256:b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5",
    "darwin-x64": "sha256:dfe101a4db2255fc85120ac7f3d25e4342c3c20cf749f2c20a18081af1952709",
    "linux-arm64": "sha256:e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080",
    "linux-x64": "sha256:551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb",
  },
};

const MIB = 1024 * 1024;
const MAX_ARCHIVE = 100 * MIB, MAX_PROGRAM = 300 * MIB, MAX_REPORT = 64 * MIB;
/** Not 1: gitleaks also gives 1 for a scan that is not complete. */
const FOUND = 99;

/**
 * Compares the hash of the archive, and writes the program from the same bytes to a new file. Nobody can thus exchange the
 * program between the comparison and the start, except a program of the same user, which can also change the harness.
 */
export async function unpackProgram(archive: string, hash: Sha256, file: string): Promise<void> {
  const bytes = await readLimited(archive, MAX_ARCHIVE);
  if (`sha256:${createHash("sha256").update(bytes).digest("hex")}` !== hash) throw new Error("the archive of gitleaks does not have the locked hash");
  await writeFile(file, programOf(gunzipSync(bytes, { maxOutputLength: MAX_PROGRAM })), { flag: "wx", mode: 0o700 });
}

/** The archive has the locked hash, so only the usual form of a tar file is necessary. */
function programOf(tar: Buffer): Buffer {
  for (let at = 0; at + 512 <= tar.length;) {
    const field = (from: number, to: number) => tar.toString("latin1", at + from, at + to).split("\0")[0] ?? "";
    const size = Number.parseInt(field(124, 136), 8);
    if (Number.isNaN(size)) break;
    if (field(0, 100) === "gitleaks" && /^0?$/.test(field(156, 157))) return tar.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
  }
  throw new Error("the archive does not contain the program gitleaks");
}

async function readLimited(path: string, limit: number): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > limit) throw new Error(`${path} is not a file with a permitted size`);
    return await file.readFile();
  } finally {
    await file.close();
  }
}

export interface Leak {
  readonly rule: string;
  readonly file: string;
  /** 0: the rule examines only the name of the file. */
  readonly line: number;
  readonly secret: string;
}

/** Starts the program in one private folder. It gets no variable of the user, because gitleaks reads its configuration from some. */
export class Gitleaks {
  readonly #folder: string;
  readonly #program: string;
  readonly #signal: AbortSignal;

  constructor(folder: string, program: string, signal: AbortSignal) {
    this.#folder = folder;
    this.#program = program;
    this.#signal = signal;
  }

  async version(): Promise<string> {
    const r = await this.#start(["version"]);
    return r.code === 0 ? r.out.trim().replace(/^v/, "") : "";
  }

  /**
   * Scans a folder that has only files with names of the harness. The report contains the secrets, because a fingerprint
   * must change with the value. It stays in the private folder, and the caller removes this folder.
   */
  async scan(files: string): Promise<Leak[]> {
    const config = join(this.#folder, "config.toml"), report = join(this.#folder, "report.json");
    await writeFile(config, "[extend]\nuseDefault = true\n", { flag: "wx", mode: 0o600 });
    const { code } = await this.#start([
      "dir", "--config", config, "--ignore-gitleaks-allow", "--gitleaks-ignore-path", join(this.#folder, "no-ignore-file"),
      "--exit-code", String(FOUND), "--report-format", "json", "--report-path", report, "--no-banner", "--no-color", files,
    ]);
    // The folder always contains the known secret of the harness, so a scan with no finding did not operate correctly.
    if (code !== FOUND) throw new Error(`gitleaks ended with ${code === null ? "a signal" : `the code ${code}`}, so the scan is not complete`);
    return readReport((await readLimited(report, MAX_REPORT)).toString("utf8"));
  }

  async #start(args: readonly string[]): Promise<{ code: number | null; out: string }> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#once(args);
      } catch (e) {
        // Linux: a different child of this process can have the new program file open for a moment.
        if ((e as NodeJS.ErrnoException).code !== "ETXTBSY" || attempt === 20) throw e;
        await wait(25);
      }
    }
  }

  #once(args: readonly string[]): Promise<{ code: number | null; out: string }> {
    const signal = this.#signal;
    signal.throwIfAborted();
    return new Promise((done, fail) => {
      // Its messages can contain a part of a file, so nobody reads them.
      const p = spawn(this.#program, args, {
        cwd: this.#folder, env: { HOME: this.#folder, TMPDIR: this.#folder, PATH: "/usr/bin:/bin", LC_ALL: "C" },
        stdio: ["ignore", "pipe", "ignore"], detached: true,
      });
      const stop = () => {
        try {
          if (p.pid !== undefined) process.kill(-p.pid, "SIGKILL");
        } catch { /* The group has no process. */ }
      };
      let out = "";
      p.stdout.on("data", (c: Buffer) => { if (out.length < 200) out += c.toString("latin1"); });
      signal.addEventListener("abort", stop, { once: true });
      p.on("error", (e) => { signal.removeEventListener("abort", stop); fail(e); });
      p.on("exit", stop);
      p.on("close", (code) => {
        signal.removeEventListener("abort", stop);
        if (signal.aborted) fail(new Error("the scan was stopped, or its time limit ended"));
        else done({ code, out });
      });
    });
  }
}

/** The message of an error contains no part of the report. */
function readReport(text: string): Leak[] {
  const wrong = () => new Error("the report of gitleaks is not valid");
  let all: unknown;
  try {
    all = JSON.parse(text);
  } catch { /* `all` is not a list. */ }
  if (!Array.isArray(all)) throw wrong();
  return all.map((entry: unknown) => {
    const { RuleID: rule, File: file, StartLine: line, Secret: secret } = (entry ?? {}) as Record<string, unknown>;
    if (typeof rule !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(rule) || typeof file !== "string" || typeof secret !== "string") throw wrong();
    if (typeof line !== "number" || !Number.isSafeInteger(line) || line < 0) throw wrong();
    return { rule, file, line, secret };
  });
}
