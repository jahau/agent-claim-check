import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, lstat, readFile, readlink, stat } from "node:fs/promises";
import path from "node:path";

export type ChangeStatus = "added" | "modified" | "deleted" | "type-changed" | "unmerged";

export interface GitChange {
  /** Path relative to the project root, with forward slashes. */
  readonly path: string;
  readonly status: ChangeStatus;
  /** True for files that are not tracked by Git (and not ignored). */
  readonly untracked: boolean;
}

export interface GitBase {
  /** The ref the user asked for, or null for HEAD. */
  readonly ref: string | null;
  /** The commit compared against, or null when the repository has no commits yet. */
  readonly commit: string | null;
  readonly mergeBase: boolean;
}

export type GitState =
  | {
      readonly inspected: true;
      readonly base: GitBase;
      readonly changes: readonly GitChange[];
      /** Project-relative paths of tracked files, limited to the paths asked for in `trackedQuery`. */
      readonly tracked: ReadonlySet<string>;
    }
  | { readonly inspected: false; readonly reason: string };

export interface GitOptions {
  readonly base?: string | undefined;
  readonly mergeBase?: boolean | undefined;
  /** Project-relative file paths whose tracked status is needed (for example JUnit reports). */
  readonly trackedQuery?: readonly string[] | undefined;
  /** Overrides PATH lookup; used by tests. */
  readonly gitExecutable?: string | undefined;
}

const EMPTY_TREE: Record<string, string> = {
  sha1: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
  sha256: "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321",
};

const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_OUTPUT = 64 * 1024 * 1024;
const MAX_HASHED_FILE = 256 * 1024 * 1024;

/** Validates a user-supplied base ref. Returns an error message, or null. */
export function validateBaseRef(ref: string): string | null {
  if (ref.length === 0 || ref.length > 256) return "must be 1 to 256 characters";
  if (ref.startsWith("-")) return "must not start with '-'";
  // Any revision expression is read-only for rev-parse; only rule out ambiguity with options,
  // whitespace and control characters. Ranges make no sense as a single base.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000- \u007f-\u009f]/.test(ref) || ref.includes("..")) {
    return "is not a single Git revision (use a branch, tag or commit id)";
  }
  return null;
}

/**
 * Finds the git executable in absolute PATH directories outside the project root. Relative PATH
 * entries (such as "." or "node_modules/.bin") are skipped, so a `git` binary planted in the
 * project under inspection is never run.
 */
export async function findGit(projectRoot: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const pathValue = env.PATH ?? env.Path ?? "";
  const names = process.platform === "win32" ? ["git.exe"] : ["git"];
  for (const dir of pathValue.split(path.delimiter)) {
    if (dir === "" || !path.isAbsolute(dir)) continue;
    const rel = path.relative(projectRoot, dir);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        const info = await stat(candidate);
        if (!info.isFile()) continue;
        if (process.platform !== "win32") await access(candidate, fsConstants.X_OK);
        return candidate;
      } catch {
        // not here
      }
    }
  }
  return null;
}

/** Environment for git: drops every GIT_* variable from the caller and disables optional locks. */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.toUpperCase().startsWith("GIT_")) env[key] = value;
  }
  env.GIT_OPTIONAL_LOCKS = "0"; // never write the index (read-only)
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_LITERAL_PATHSPECS = "1"; // paths are paths, not patterns
  env.GIT_NO_REPLACE_OBJECTS = "1";
  env.LC_ALL = "C";
  return env;
}

class GitFailure extends Error {
  constructor(
    /** Exit code, or null when git did not start or did not finish. */
    readonly exitCode: number | null,
    readonly stderr: string,
    /** "spawn" when git could not be started, "limit" for a timeout or oversized output. */
    readonly kind: "exit" | "spawn" | "limit",
  ) {
    super("git failed");
  }
}

function runGit(git: string, cwd: string, args: readonly string[]): Promise<Buffer> {
  // Only plumbing commands with fixed arguments. Configuration that could start other programs
  // during these commands (the file-system monitor) is switched off on the command line, which
  // takes precedence over repository and global configuration. Plumbing diff commands do not
  // refresh the index, so clean/smudge filters and external diff drivers are never invoked.
  const fullArgs = [
    "--no-pager",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.untrackedCache=false",
    "-c",
    "core.quotePath=false",
    "-C",
    cwd,
    ...args,
  ];
  return new Promise((resolve, reject) => {
    execFile(
      git,
      fullArgs,
      {
        cwd: path.dirname(git),
        env: gitEnv(),
        encoding: "buffer",
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_OUTPUT,
        windowsHide: true,
        shell: false,
      },
      (error, stdout, stderr) => {
        if (error) {
          const text = stderr.toString("utf8");
          if (typeof error.code === "number") reject(new GitFailure(error.code, text, "exit"));
          else if (error.killed || error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") reject(new GitFailure(null, text, "limit"));
          else reject(new GitFailure(null, text, "spawn"));
        } else {
          resolve(stdout);
        }
      },
    );
  });
}

function splitZ(buf: Buffer): string[] {
  const parts = buf.toString("utf8").split("\0");
  if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  return parts;
}

function gitObjectHash(format: string, content: Buffer): string {
  const header = Buffer.from(`blob ${content.length}\0`, "utf8");
  return createHash(format === "sha256" ? "sha256" : "sha1")
    .update(header)
    .update(content)
    .digest("hex");
}

/**
 * Plumbing diff output marks entries whose stat information changed with an all-zero object id.
 * Hashes the working-tree content to tell a real modification from a touched file, without running
 * filters. Returns true when the content matches the base object (the entry is not a change).
 */
async function contentMatches(top: string, repoPath: string, oldMode: string, oldId: string, format: string): Promise<boolean> {
  const full = path.join(top, ...repoPath.split("/"));
  try {
    const info = await lstat(full);
    let content: Buffer;
    if (oldMode === "120000") {
      if (!info.isSymbolicLink()) return false;
      content = Buffer.from(await readlink(full, { encoding: "buffer" }));
    } else {
      if (!info.isFile() || info.size > MAX_HASHED_FILE) return false;
      content = await readFile(full);
    }
    if (gitObjectHash(format, content) === oldId) return true;
    // A checkout with core.autocrlf=true writes CRLF; Git itself would report no change.
    if (!content.includes(0) && content.includes("\r\n")) {
      const normalized = Buffer.from(content.toString("latin1").replace(/\r\n/g, "\n"), "latin1");
      return gitObjectHash(format, normalized) === oldId;
    }
    return false;
  } catch {
    return false;
  }
}

function describeFailure(err: unknown, fallback: string): string {
  if (err instanceof GitFailure) {
    if (/dubious ownership/i.test(err.stderr)) {
      return "Git refused to read the repository because it is owned by another user (safe.directory)";
    }
    if (err.kind === "spawn") return "the git executable could not be started";
    if (err.kind === "limit") return "Git did not finish (timeout or output too large)";
  }
  return fallback;
}

/**
 * Lists changes between the base commit and the working tree (committed, staged, unstaged and
 * untracked), relative to `projectRoot`. Read-only: no index refresh, no locks, no hooks, no filters.
 */
export async function inspectGit(projectRoot: string, options: GitOptions = {}): Promise<GitState> {
  const git = options.gitExecutable ?? (await findGit(projectRoot));
  if (git === null) return { inspected: false, reason: "the git executable was not found on PATH" };

  let top: string;
  let prefix: string;
  let format: string;
  try {
    const out = (await runGit(git, projectRoot, ["rev-parse", "--is-inside-work-tree", "--show-toplevel", "--show-prefix"]))
      .toString("utf8")
      .split("\n");
    if (out[0] !== "true") return { inspected: false, reason: "the project root is not inside a Git work tree" };
    top = out[1] ?? "";
    prefix = out[2] ?? "";
    const fmt = (await runGit(git, top, ["rev-parse", "--show-object-format"])).toString("utf8").trim();
    format = fmt === "sha256" ? "sha256" : "sha1";
  } catch (err) {
    return { inspected: false, reason: describeFailure(err, "the project root is not inside a Git work tree") };
  }

  // Resolve the base commit.
  let baseCommit: string | null = null;
  const ref = options.base ?? null;
  const mergeBase = options.mergeBase ?? false;
  try {
    if (ref !== null) {
      const refError = validateBaseRef(ref);
      if (refError !== null) return { inspected: false, reason: `base ref ${JSON.stringify(ref)} ${refError}` };
      try {
        baseCommit = (await runGit(git, top, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]))
          .toString("utf8")
          .trim();
      } catch (err) {
        return { inspected: false, reason: describeFailure(err, `base ref ${JSON.stringify(ref)} was not found in the repository`) };
      }
      if (mergeBase) {
        try {
          baseCommit = (await runGit(git, top, ["merge-base", "HEAD", baseCommit])).toString("utf8").trim();
        } catch (err) {
          return { inspected: false, reason: describeFailure(err, `HEAD and ${JSON.stringify(ref)} have no common ancestor`) };
        }
      }
    } else {
      try {
        baseCommit = (await runGit(git, top, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])).toString("utf8").trim();
      } catch (err) {
        if (err instanceof GitFailure && err.exitCode === 1) baseCommit = null; // no commits yet
        else throw err;
      }
      if (mergeBase) return { inspected: false, reason: "--merge-base needs a base ref" };
    }
  } catch (err) {
    return { inspected: false, reason: describeFailure(err, "Git could not resolve the base commit") };
  }
  if (baseCommit !== null && !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(baseCommit)) {
    return { inspected: false, reason: "Git returned an unexpected commit id" };
  }
  const against = baseCommit ?? EMPTY_TREE[format]!;

  const changes = new Map<string, GitChange>();
  let tracked: Set<string>;
  try {
    const raw = splitZ(
      await runGit(git, top, ["diff-index", "-z", "--raw", "--no-renames", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", against, "--"]),
    );
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const meta = raw[i]!;
      const repoPath = raw[i + 1]!;
      const m = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])/.exec(meta);
      if (!m) return { inspected: false, reason: "Git returned unexpected diff output" };
      const [, oldMode, newMode, oldId, newId, letter] = m;
      if (letter === "M" && oldMode === newMode && /^0+$/.test(newId!) && oldMode !== "160000") {
        if (await contentMatches(top, repoPath, oldMode!, oldId!, format)) continue;
      }
      const status: ChangeStatus =
        letter === "A" ? "added" : letter === "D" ? "deleted" : letter === "T" ? "type-changed" : letter === "U" ? "unmerged" : "modified";
      changes.set(repoPath, { path: repoPath, status, untracked: false });
    }
    for (const repoPath of splitZ(await runGit(git, top, ["ls-files", "-z", "--others", "--exclude-standard", "--full-name"]))) {
      if (!changes.has(repoPath)) changes.set(repoPath, { path: repoPath, status: "added", untracked: true });
    }
    tracked = new Set();
    const query = options.trackedQuery ?? [];
    if (query.length > 0) {
      const specs = query.map((p) => prefix + p);
      for (const repoPath of splitZ(await runGit(git, top, ["ls-files", "-z", "--cached", "--full-name", "--", ...specs]))) {
        if (repoPath.startsWith(prefix)) tracked.add(repoPath.slice(prefix.length));
      }
    }
  } catch (err) {
    return { inspected: false, reason: describeFailure(err, "Git could not list the changes") };
  }

  const relative: GitChange[] = [];
  for (const change of changes.values()) {
    if (!change.path.startsWith(prefix)) continue;
    relative.push({ ...change, path: change.path.slice(prefix.length) });
  }
  relative.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { inspected: true, base: { ref, commit: baseCommit, mergeBase }, changes: relative, tracked };
}
