// Acts like gitleaks 8.30.1 for the parts that this stream uses: `dir`, its configuration, its ignore files, its
// comment, the names and the binary forms that it does not read, its report, and its exit codes. It knows one rule with an
// expression and one rule for a name. The start script in program.ts gives the version. The text MODE is replaced to make a program with a defect.
import { existsSync, lstatSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { basename, join } from "node:path";

const MODE = "correct";
const args = process.argv.slice(2);
if (args[0] !== "dir") process.exit(1);
const options = new Map(), rest = [];
const FLAGS = ["--ignore-gitleaks-allow", "--no-banner", "--no-color", "--follow-symlinks"];
const VALUES = ["--config", "--gitleaks-ignore-path", "--exit-code", "--report-format", "--report-path"];
for (let i = 1; i < args.length; i++) {
  if (FLAGS.includes(args[i])) options.set(args[i], true);
  else if (VALUES.includes(args[i])) options.set(args[i], args[++i]);
  else if (args[i].startsWith("-")) process.exit(126);
  else rest.push(args[i]);
}
const source = rest[0] ?? ".";
if (MODE === "hang") {
  spawn("/bin/sh", ["-c", `sleep 1.5; echo late > '${join(source, "..", "..", "late")}'`], { stdio: "ignore" });
  await new Promise((done) => { setTimeout(done, 60_000); });
}
const text = (f) => (existsSync(f) && statSync(f).isFile() ? readFileSync(f, "utf8") : undefined);
const config = options.has("--config") ? readFileSync(options.get("--config"), "utf8")
  : text(process.env.GITLEAKS_CONFIG ?? "") ?? process.env.GITLEAKS_CONFIG_TOML ?? text(join(source, ".gitleaks.toml")) ?? "useDefault = true";
const ignored = new Set([options.get("--gitleaks-ignore-path") ?? ".", source].flatMap((d) => (text(join(d, ".gitleaksignore")) ?? "").split("\n")));
const NAMES = [/\.(?:png|svg|pdf|bin|exe)$/i, /(?:^|\/)node_modules(?:\/.*)?$/, /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/, /gitleaks\.toml/, /(?:^|\/)\.git$/, /\.(?:zip|gz|tar)$/];
const isBinary = (b) => ["PK\x03\x04", "%PDF-", "\x7fELF"].some((m) => b.toString("latin1", 0, 5).startsWith(m)) || b.toString("latin1", 257, 262) === "ustar" || b.toString("latin1", 32769, 32774) === "CD001";
const findings = [];
const add = (RuleID, File, StartLine, Secret, Match) => {
  const Fingerprint = `${File}:${RuleID}:${StartLine}`;
  if (!ignored.has(Fingerprint)) findings.push({ RuleID, Description: "x", StartLine, EndLine: StartLine, Match, Secret, File, Fingerprint });
};
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const f = join(dir, name), kind = lstatSync(f);
    if (NAMES.some((n) => n.test(f))) continue;
    if (kind.isDirectory()) walk(f);
    if (!kind.isFile() || kind.size === 0) continue;
    const bytes = readFileSync(f);
    if (isBinary(bytes)) continue;
    if (/\.p(?:12|fx)$/i.test(f)) add("pkcs12-file", f, 0, "", `file detected: ${f}`);
    bytes.toString("utf8").split("\n").forEach((line, i) => {
      if (line.includes("gitleaks:allow") && !options.has("--ignore-gitleaks-allow")) return;
      for (const m of line.matchAll(/ghp_[0-9a-zA-Z]{36}/g)) add("github-pat", f, i + 1, m[0], m[0]);
    });
  }
}
if (config.includes("useDefault = true")) walk(source);
const isKnown = (f) => basename(f.File) === "0000000.txt";
let report = JSON.stringify(findings);
if (MODE === "blind") report = "[]";
if (MODE === "moved") report = JSON.stringify(findings.map((f) => ({ ...f, StartLine: f.StartLine + 1 })));
if (MODE === "report") report = report.slice(0, -5);
if (MODE === "other-file") report = JSON.stringify([...findings, { ...findings.find(isKnown), File: "/etc/passwd" }]);
if (MODE !== "no-report") writeFileSync(options.get("--report-path"), report);
if (MODE === "crash") process.kill(process.pid, "SIGSEGV");
if (MODE === "partial") process.exit(1);
if (MODE === "zero") process.exit(0);
process.exit(findings.length > 0 ? Number(options.get("--exit-code") ?? 1) : 0);
