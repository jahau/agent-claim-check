import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../src/cli.js";

/** Repository root (build-test/test/.. /..). */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const FIXTURES = path.join(REPO_ROOT, "test", "fixtures");

const cleanups: string[] = [];

export function tempDir(prefix = "acc-test-"): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  cleanups.push(dir);
  return dir;
}

export function cleanupTempDirs(): void {
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true });
}

export function writeFiles(root: string, files: Record<string, string | Buffer>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, ...rel.split("/"));
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

let emptyConfig: string | null = null;

/** Runs git for building fixtures, isolated from the developer's configuration. */
export function git(cwd: string, args: string[], date = "2026-11-30T09:00:00Z"): string {
  if (emptyConfig === null) {
    emptyConfig = path.join(tempDir("acc-gitconfig-"), "empty.gitconfig");
    writeFileSync(emptyConfig, "");
  }
  return execFileSync("git", ["-c", "core.autocrlf=false", "-c", "core.fsmonitor=false", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: emptyConfig,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
    },
  });
}

/** Creates a repository with one commit containing `files` on branch main. */
export function makeRepo(files: Record<string, string | Buffer>, { commit = true } = {}): string {
  const dir = tempDir("acc-repo-");
  git(dir, ["init", "-q", "-b", "main", "--object-format=sha1"]);
  git(dir, ["config", "core.autocrlf", "false"]);
  writeFiles(dir, files);
  if (commit) {
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "base"]);
  }
  return dir;
}

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

export async function runCli(args: string[], cwd = REPO_ROOT): Promise<CliResult> {
  let stdout = "";
  let stderr = "";
  const code = await main(args, {
    stdout: (t) => {
      stdout += t;
    },
    stderr: (t) => {
      stderr += t;
    },
    cwd,
  });
  return { code, stdout, stderr };
}

/** Writes a claims file into a fresh temporary directory and returns its path. */
export function claimsFile(doc: unknown): string {
  const file = path.join(tempDir("acc-claims-"), "claims.json");
  writeFileSync(file, typeof doc === "string" ? doc : JSON.stringify(doc, null, 2));
  return file;
}

export function spec(criteria: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { schemaVersion: "1.0", ...extra, criteria };
}

export function fixture(...parts: string[]): string {
  return path.join(FIXTURES, ...parts);
}
