import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { inspectPath, resolveProjectRoot, validateRelativePath } from "../src/paths.js";
import { parseSpec, SpecError, validateSpec } from "../src/spec.js";
import { cleanupTempDirs, tempDir, writeFiles } from "./helpers.js";

after(cleanupTempDirs);

function trySymlink(target: string, link: string, type: "file" | "dir"): boolean {
  try {
    symlinkSync(target, link, type === "dir" ? "junction" : "file");
    return true;
  } catch {
    return false; // Windows without Developer Mode cannot create file symlinks
  }
}

describe("relative path validation", () => {
  for (const ok of ["src/a.ts", "a", "docs/", "deep/er/file.name.txt", "with space/x", "-dash.txt"]) {
    it(`accepts ${JSON.stringify(ok)}`, () => assert.equal(validateRelativePath(ok, true), null));
  }
  for (const [bad, message] of [
    ["", /empty/],
    ["/etc/passwd", /not absolute/],
    ["C:/Windows", /not absolute/],
    ["c:relative", /not absolute/],
    ["..", /\. or \.\./],
    ["../outside", /\. or \.\./],
    ["src/../../outside", /\. or \.\./],
    ["./src", /\. or \.\./],
    ["src//a", /empty segments/],
    ["src\\a.ts", /forward slashes/],
    ["a\u0000b", /control characters/],
    ["a\nb", /control characters/],
    ["file.txt:stream", /must not contain/],
    ["what?.txt", /must not contain/],
    ["trailing.", /must not end with a dot/],
    ["trailing ", /must not end with a dot or a space/],
    ["NUL", /reserved device name/],
    ["src/con.txt", /reserved device name/],
    ["COM1.log", /reserved device name/],
    ["x".repeat(1025), /at most 1024/],
  ] as const) {
    it(`rejects ${JSON.stringify(bad.slice(0, 40))}`, () => {
      const error = validateRelativePath(bad, true);
      assert.ok(error !== null && message.test(error), `got ${error}`);
    });
  }
  it("accepts a trailing slash only where directories are allowed", () => {
    assert.equal(validateRelativePath("docs/", true), null);
    assert.match(validateRelativePath("docs/", false) ?? "", /not a directory/);
  });
});

describe("path inspection", () => {
  it("finds files and directories and reports absent paths", async () => {
    const dir = tempDir();
    writeFiles(dir, { "src/a.ts": "x" });
    const root = await resolveProjectRoot(dir);
    assert.equal((await inspectPath(root, "src/a.ts")).kind, "file");
    assert.equal((await inspectPath(root, "src/")).kind, "directory");
    assert.equal((await inspectPath(root, "src/b.ts")).kind, "absent");
    assert.equal((await inspectPath(root, "src/a.ts/child")).kind, "absent");
    assert.equal((await inspectPath(root, "nope/x")).kind, "absent");
  });

  it("matches letter case exactly on every file system", async () => {
    const dir = tempDir();
    writeFiles(dir, { "src/Client.ts": "x" });
    const root = await resolveProjectRoot(dir);
    assert.deepEqual(await inspectPath(root, "src/client.ts"), { kind: "case-mismatch", actual: "src/Client.ts" });
    assert.deepEqual(await inspectPath(root, "SRC/Client.ts"), { kind: "case-mismatch", actual: "src" });
  });

  it("matches Unicode names regardless of normalization form", async () => {
    const dir = tempDir();
    const nfd = `cafe${String.fromCodePoint(0x301)}.txt`;
    const nfc = `caf${String.fromCodePoint(0xe9)}.txt`;
    writeFileSync(path.join(dir, nfd), "x");
    const root = await resolveProjectRoot(dir);
    assert.equal((await inspectPath(root, nfc)).kind, "file");
  });

  it("does not follow symbolic links out of the project root", async (t) => {
    const outside = tempDir();
    writeFiles(outside, { "secret.txt": "x" });
    const dir = tempDir();
    mkdirSync(path.join(dir, "inside"));
    writeFiles(dir, { "inside/real.txt": "x" });
    const dirLink = trySymlink(outside, path.join(dir, "escape"), "dir");
    const fileLink = trySymlink(path.join(outside, "secret.txt"), path.join(dir, "secret-link.txt"), "file");
    const innerLink = trySymlink(path.join(dir, "inside"), path.join(dir, "alias"), "dir");
    if (!dirLink || !innerLink) {
      t.skip("symbolic links are not available");
      return;
    }
    const root = await resolveProjectRoot(dir);
    assert.equal((await inspectPath(root, "escape/secret.txt")).kind, "outside");
    if (fileLink) assert.equal((await inspectPath(root, "secret-link.txt")).kind, "outside");
    const inner = await inspectPath(root, "alias/real.txt");
    assert.equal(inner.kind, "file");
    assert.equal(inner.kind === "file" ? inner.via : null, "inside/real.txt");
  });
});

describe("claims file validation", () => {
  const base = { schemaVersion: "1.0", criteria: [{ id: "a", description: "A", check: { type: "manual" } }] };
  const problems = (doc: unknown): string[] => {
    try {
      validateSpec(doc);
      return [];
    } catch (err) {
      assert.ok(err instanceof SpecError);
      return [...err.problems];
    }
  };
  const withCheck = (check: unknown) => ({ ...base, criteria: [{ id: "a", description: "A", check }] });

  it("accepts a minimal file and fills defaults", () => {
    const spec = validateSpec({
      ...base,
      criteria: [
        { id: "c", description: "C", check: { type: "file-changed", path: "src/" } },
        { id: "r", description: "R", check: { type: "junit-report", reports: ["r.xml"] } },
        { id: "t", description: "T", check: { type: "junit-testcase", reports: ["r.xml"], name: "n" } },
      ],
    });
    assert.deepEqual(spec.git, { base: null, mergeBase: false });
    assert.deepEqual(spec.criteria[0]?.check, { type: "file-changed", path: "src/", change: "any" });
    assert.deepEqual(spec.criteria[1]?.check, { type: "junit-report", reports: ["r.xml"], minTests: 1 });
    assert.deepEqual(spec.criteria[2]?.check, { type: "junit-testcase", reports: ["r.xml"], name: "n", classname: null });
  });

  it("rejects unsupported schema versions with a clear message", () => {
    assert.match(problems({ ...base, schemaVersion: "2.0" })[0] ?? "", /must be "1.0"/);
    assert.match(problems({ ...base, schemaVersion: 1 })[0] ?? "", /must be "1.0"/);
  });

  it("never accepts command-running checks", () => {
    assert.match(problems(withCheck({ type: "command", run: "npm test" }))[0] ?? "", /commands are never run/);
    assert.match(problems(withCheck({ type: "shell", path: "x" }))[0] ?? "", /must be one of/);
  });

  it("rejects unknown properties, duplicate ids and bad ids", () => {
    assert.match(problems({ ...base, extra: 1 }).join("\n"), /unknown property "extra"/);
    assert.match(problems(withCheck({ type: "manual", note: "x" })).join("\n"), /unknown property "note"/);
    const dup = { ...base, criteria: [base.criteria[0], base.criteria[0]] };
    assert.match(problems(dup).join("\n"), /duplicate id "a"/);
    assert.match(problems({ ...base, criteria: [{ id: "has space", description: "x", check: { type: "manual" } }] }).join("\n"), /criteria\[0\]\.id/);
  });

  it("rejects unsafe paths in every check", () => {
    for (const check of [
      { type: "file-exists", path: "../x" },
      { type: "file-changed", path: "/abs" },
      { type: "file-unchanged", path: "a\\b" },
      { type: "junit-report", reports: ["../../etc/passwd"] },
      { type: "junit-testcase", reports: ["ok.xml", "C:/x.xml"], name: "n" },
    ]) {
      assert.ok(problems(withCheck(check)).length > 0, JSON.stringify(check));
    }
    assert.match(problems(withCheck({ type: "junit-report", reports: ["reports/"] })).join("\n"), /not a directory/);
    assert.match(problems(withCheck({ type: "junit-report", reports: ["a.xml", "a.xml"] })).join("\n"), /listed twice/);
  });

  it("validates option values", () => {
    assert.ok(problems(withCheck({ type: "file-changed", path: "a", change: "renamed" })).length > 0);
    assert.ok(problems(withCheck({ type: "junit-report", reports: ["a.xml"], minTests: -1 })).length > 0);
    assert.ok(problems(withCheck({ type: "junit-report", reports: ["a.xml"], minTests: 1.5 })).length > 0);
    assert.ok(problems(withCheck({ type: "junit-report", reports: [] })).length > 0);
    assert.ok(problems({ ...base, git: { mergeBase: true } }).join("\n").includes("requires git.base"));
    assert.ok(problems({ ...base, git: { base: "--output=x" } }).join("\n").includes("must not start with '-'"));
    assert.ok(problems({ ...base, criteria: [] }).length > 0);
  });

  it("collects several problems at once", () => {
    const doc = { schemaVersion: "1.0", task: "", criteria: [{ id: "a", description: "", check: { type: "file-exists", path: "../x" } }] };
    assert.ok(problems(doc).length >= 3);
  });

  it("parses bytes with strict UTF-8 and JSON", () => {
    assert.throws(() => parseSpec(Buffer.from([0x7b, 0xff, 0x7d])), /not valid UTF-8/);
    assert.throws(() => parseSpec(Buffer.from("{")), /not valid JSON/);
    assert.throws(() => parseSpec(Buffer.from("[]")), /must be a JSON object/);
    assert.throws(() => parseSpec(Buffer.alloc(1024 * 1024 + 1, 0x20)), /larger than/);
    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(base))]);
    assert.equal(parseSpec(bom).criteria.length, 1);
  });
});
