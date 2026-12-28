import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { onTestFinished } from "vitest";

export function tempFolder(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "harness-test-")));
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); });
  return dir;
}

/** `null` deletes the file. `{ link }` makes a symbolic link. */
export type Files = Record<string, string | null | { link: string }>;

/** A sample repository. Only tests write to it. */
export class SampleRepo {
  readonly dir: string;
  constructor(branch = "main", format = "sha1") {
    this.dir = join(tempFolder(), "repo");
    mkdirSync(this.dir);
    this.git("init", "-q", "--template=", `--object-format=${format}`, "-b", branch);
  }

  git(...args: string[]): string {
    return this.gitInput("", ...args);
  }

  gitInput(input: string | Uint8Array, ...args: string[]): string {
    return execFileSync("git", args, {
      cwd: this.dir, encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"],
      env: {
        PATH: process.env["PATH"], HOME: dirname(this.dir), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
        GIT_AUTHOR_DATE: "2027-01-04T09:00:00Z", GIT_COMMITTER_DATE: "2027-01-04T09:00:00Z",
      },
    }).trim();
  }

  write(files: Files): void {
    for (const [path, content] of Object.entries(files)) {
      const file = join(this.dir, path);
      rmSync(file, { recursive: true, force: true });
      if (content === null) continue;
      mkdirSync(dirname(file), { recursive: true });
      if (typeof content === "string") writeFileSync(file, content);
      else symlinkSync(content.link, file);
    }
  }

  commit(files: Files, message = "change"): string {
    this.write(files);
    this.git("add", "-A", "-f");
    this.git("commit", "-q", "--no-verify", "--allow-empty", "-m", message);
    return this.git("rev-parse", "HEAD");
  }

  /** Makes this commit look like the branch of a remote. */
  remoteBranch(branch: string, commit: string, isDefault = false): void {
    this.git("config", "remote.origin.url", "https://example.invalid/x.git");
    this.git("update-ref", `refs/remotes/origin/${branch}`, commit);
    if (isDefault) this.git("symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branch}`);
  }
}

/** A program that shows that it operated, and then acts as a filter. */
export function markerProgram(dir: string): { program: string; marker: string } {
  const marker = join(dir, "EXECUTED"), program = join(dir, "marker.sh");
  writeFileSync(program, `#!/bin/sh\necho "$0 $*" >> "${marker}"\ncat\n`);
  chmodSync(program, 0o755);
  return { program, marker };
}
