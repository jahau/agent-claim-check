import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { findGit, inspectGit, validateBaseRef, type GitState } from "../src/git.js";
import { cleanupTempDirs, git, makeRepo, tempDir, writeFiles } from "./helpers.js";

after(cleanupTempDirs);

function changes(state: GitState): string[] {
  assert.ok(state.inspected, state.inspected ? "" : state.reason);
  return state.changes.map((c) => `${c.status}${c.untracked ? "?" : ""} ${c.path}`);
}

describe("Git inspection", () => {
  it("reports no changes in a clean repository", async () => {
    const dir = makeRepo({ "a.txt": "a\n" });
    const state = await inspectGit(dir);
    assert.deepEqual(changes(state), []);
    assert.ok(state.inspected && /^[0-9a-f]{40}$/.test(state.base.commit ?? ""));
    assert.ok(state.inspected && state.base.ref === null);
  });

  it("lists modified, staged, deleted, untracked and committed changes, sorted, and skips ignored files", async () => {
    const dir = makeRepo({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n", ".gitignore": "build/\n" });
    git(dir, ["checkout", "-q", "-b", "feature"]);
    writeFiles(dir, { "committed.txt": "x\n" });
    git(dir, ["add", "committed.txt"]);
    git(dir, ["commit", "-q", "-m", "work"]);
    writeFiles(dir, { "a.txt": "changed\n", "staged.txt": "s\n", "new.txt": "n\n", "build/out.bin": "ignored" });
    git(dir, ["add", "staged.txt"]);
    rmSync(path.join(dir, "b.txt"));
    assert.deepEqual(changes(await inspectGit(dir)), ["modified a.txt", "deleted b.txt", "added? new.txt", "added staged.txt"]);
    assert.deepEqual(changes(await inspectGit(dir, { base: "main" })), [
      "modified a.txt",
      "deleted b.txt",
      "added committed.txt",
      "added? new.txt",
      "added staged.txt",
    ]);
  });

  it("does not report files whose timestamps changed but content did not", async () => {
    const dir = makeRepo({ "a.txt": "same\n" });
    const later = new Date("2030-01-01T00:00:00Z");
    utimesSync(path.join(dir, "a.txt"), later, later);
    writeFileSync(path.join(dir, "a.txt"), "same\n");
    assert.deepEqual(changes(await inspectGit(dir)), []);
  });

  it("does not report line-ending-only differences as changes after a CRLF checkout", async () => {
    const dir = makeRepo({ "a.txt": "one\ntwo\n" });
    writeFileSync(path.join(dir, "a.txt"), "one\r\ntwo\r\n");
    assert.deepEqual(changes(await inspectGit(dir)), []);
    writeFileSync(path.join(dir, "a.txt"), "one\r\nthree\r\n");
    assert.deepEqual(changes(await inspectGit(dir)), ["modified a.txt"]);
  });

  it("handles a repository without commits", async () => {
    const dir = makeRepo({ "a.txt": "a\n", "b.txt": "b\n" }, { commit: false });
    git(dir, ["add", "a.txt"]);
    const state = await inspectGit(dir);
    assert.deepEqual(changes(state), ["added a.txt", "added? b.txt"]);
    assert.ok(state.inspected && state.base.commit === null);
  });

  it("compares with a merge base", async () => {
    const dir = makeRepo({ "a.txt": "a\n" });
    git(dir, ["checkout", "-q", "-b", "feature"]);
    writeFiles(dir, { "feature.txt": "f\n" });
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "feature"]);
    git(dir, ["checkout", "-q", "main"]);
    writeFiles(dir, { "main-only.txt": "m\n" });
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "main moves on"], "2026-11-30T11:00:00Z");
    git(dir, ["checkout", "-q", "feature"]);
    assert.deepEqual(changes(await inspectGit(dir, { base: "main" })), ["added feature.txt", "deleted main-only.txt"]);
    assert.deepEqual(changes(await inspectGit(dir, { base: "main", mergeBase: true })), ["added feature.txt"]);
    assert.deepEqual(changes(await inspectGit(dir, { base: "HEAD~1" })), ["added feature.txt"]);
  });

  it("explains a missing base, a non-repository and option-like refs", async () => {
    const dir = makeRepo({ "a.txt": "a\n" });
    const missing = await inspectGit(dir, { base: "does-not-exist" });
    assert.ok(!missing.inspected && /was not found/.test(missing.reason));
    const plain = tempDir();
    const notRepo = await inspectGit(plain);
    assert.ok(!notRepo.inspected && /not inside a Git work tree/.test(notRepo.reason));
    const option = await inspectGit(dir, { base: "--output=/tmp/x" });
    assert.ok(!option.inspected && /must not start with '-'/.test(option.reason));
    assert.equal(validateBaseRef("main"), null);
    assert.equal(validateBaseRef("HEAD~2"), null);
    assert.equal(validateBaseRef("v1.0^"), null);
    assert.notEqual(validateBaseRef("a..b"), null);
    assert.notEqual(validateBaseRef("a b"), null);
  });

  it("reports paths relative to a project root inside the repository", async () => {
    const dir = makeRepo({ "pkg/app/a.txt": "a\n", "other/b.txt": "b\n" });
    writeFiles(dir, { "pkg/app/a.txt": "changed\n", "other/b.txt": "changed\n", "pkg/app/new.txt": "n\n" });
    const state = await inspectGit(path.join(dir, "pkg", "app"), { trackedQuery: ["a.txt", "new.txt"] });
    assert.deepEqual(changes(state), ["modified a.txt", "added? new.txt"]);
    assert.ok(state.inspected && state.tracked.has("a.txt") && !state.tracked.has("new.txt"));
  });

  it("handles spaces, Unicode and quote characters in file names", async () => {
    const umlaut = String.fromCodePoint(0xe4);
    const names = [`dir with space/r${umlaut}k.txt`, "quote's.txt", `${String.fromCodePoint(0x65e5, 0x672c)}.md`];
    const dir = makeRepo(Object.fromEntries(names.map((n) => [n, "x\n"])));
    writeFiles(dir, Object.fromEntries(names.map((n) => [n, "y\n"])));
    const got = changes(await inspectGit(dir));
    assert.deepEqual(got, [...names].sort().map((n) => `modified ${n}`));
  });

  it("never runs a configured file-system monitor or clean filter", async () => {
    const dir = makeRepo({ "a.txt": "a\n" });
    const marker = path.join(tempDir(), "executed");
    const command = `node -e "require('fs').writeFileSync(process.argv[1], 'x')" "${marker.replace(/\\/g, "/")}"`;
    git(dir, ["config", "core.fsmonitor", command]);
    git(dir, ["config", "filter.evil.clean", command]);
    git(dir, ["config", "filter.evil.process", command]);
    git(dir, ["config", "diff.external", command]);
    writeFiles(dir, { ".gitattributes": "* filter=evil diff=evil\n" });
    git(dir, ["config", "diff.evil.textconv", command]);
    // Touch the tracked file so Git would need to look at its content.
    const later = new Date("2030-01-01T00:00:00Z");
    utimesSync(path.join(dir, "a.txt"), later, later);
    const state = await inspectGit(dir);
    assert.deepEqual(changes(state), ["added? .gitattributes"]);
    assert.equal(existsSync(marker), false, "a configured command was executed");
  });

  it("does not write to the repository", async () => {
    const dir = makeRepo({ "a.txt": "a\n" });
    writeFiles(dir, { "a.txt": "b\n" });
    const index = path.join(dir, ".git", "index");
    const old = new Date("2001-01-01T00:00:00Z");
    utimesSync(index, old, old);
    await inspectGit(dir);
    const { statSync } = await import("node:fs");
    assert.equal(statSync(index).mtime.getTime(), old.getTime());
    assert.equal(existsSync(path.join(dir, ".git", "index.lock")), false);
  });

  it("ignores GIT_DIR and similar variables from the caller's environment", async () => {
    const dir = makeRepo({ "a.txt": "a\n" });
    const other = makeRepo({ "other.txt": "o\n" });
    writeFiles(other, { "other.txt": "changed\n" });
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = path.join(other, ".git");
    try {
      assert.deepEqual(changes(await inspectGit(dir)), []);
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
    }
  });

  it("does not use a git executable planted in the project or in a relative PATH entry", async () => {
    const dir = tempDir();
    const binName = process.platform === "win32" ? "git.exe" : "git";
    mkdirSync(path.join(dir, "bin"));
    writeFileSync(path.join(dir, "bin", binName), "", { mode: 0o755 });
    writeFileSync(path.join(dir, binName), "", { mode: 0o755 });
    const found = await findGit(dir, { PATH: ["bin", ".", path.join(dir, "bin")].join(path.delimiter) });
    assert.equal(found, null);
    const elsewhere = tempDir();
    writeFileSync(path.join(elsewhere, binName), "", { mode: 0o755 });
    assert.equal(await findGit(dir, { PATH: [path.join(dir, "bin"), elsewhere].join(path.delimiter) }), path.join(elsewhere, binName));
  });

  it("reports when git is not available", async () => {
    const dir = makeRepo({ "a.txt": "a\n" });
    const state = await inspectGit(dir, { gitExecutable: path.join(tempDir(), "no-such-git") });
    assert.ok(!state.inspected);
  });
});
