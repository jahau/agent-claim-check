import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { VERSION } from "../src/version.js";
import { claimsFile, cleanupTempDirs, fixture, git, makeRepo, REPO_ROOT, runCli, spec, tempDir, writeFiles } from "./helpers.js";

after(cleanupTempDirs);

const readJson = (rel: string): unknown => JSON.parse(readFileSync(path.join(REPO_ROOT, rel), "utf8"));
const ajv = new Ajv2020({ allErrors: true, strict: true, allowUnionTypes: true });
const validateClaims = ajv.compile(readJson("schemas/claims-1.0.schema.json") as object);
const validateReport = ajv.compile(readJson("schemas/report-1.0.schema.json") as object);

interface JsonReport {
  criteria: { id: string; status: string; reason: string; evidence: string[]; basis: string }[];
  summary: { total: number; verified: number; missing: number; unverified: number };
  git: { inspected: boolean; reason?: string };
  threshold: { failOn: string | null; reached: boolean };
}

async function checkJson(claims: unknown, root: string, extra: string[] = []): Promise<{ code: number; report: JsonReport; raw: string }> {
  const file = claimsFile(claims);
  const result = await runCli(["check", file, "--root", root, "--format", "json", ...extra]);
  assert.equal(result.stderr, "", result.stderr);
  const parsed = JSON.parse(result.stdout) as JsonReport;
  assert.ok(validateReport(parsed), JSON.stringify(validateReport.errors));
  return { code: result.code, report: parsed, raw: result.stdout };
}

function statuses(report: JsonReport): Record<string, string> {
  return Object.fromEntries(report.criteria.map((c) => [c.id, c.status]));
}

const c = (id: string, check: unknown) => ({ id, description: `criterion ${id}`, check });

describe("check command", () => {
  let repo: string;

  before(() => {
    repo = makeRepo({
      ".gitignore": "reports/\n",
      "src/client.ts": "export const a = 1;\n",
      "test/client.test.ts": "test\n",
      "README.md": "readme\n",
      "committed-report.xml": readFileSync(fixture("junit", "pytest.xml"), "utf8"),
    });
    git(repo, ["checkout", "-q", "-b", "agent"]);
    writeFiles(repo, { "src/client.ts": "export const a = 2;\n", "src/limiter.ts": "export {};\n" });
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "agent work"], "2026-11-30T10:00:00Z");
    writeFiles(repo, { "notes.txt": "uncommitted\n" });
    for (const name of ["surefire.xml", "pytest.xml", "declared-failures.xml", "xxe.xml", "unnamed.xml", "empty-suite.xml", "control-chars.xml"]) {
      writeFiles(repo, { [`reports/${name}`]: readFileSync(fixture("junit", name)) });
    }
  });

  it("classifies file and Git criteria", async () => {
    const { report, code } = await checkJson(
      spec(
        [
          c("exists", { type: "file-exists", path: "src/limiter.ts" }),
          c("exists-dir", { type: "file-exists", path: "src/" }),
          c("absent", { type: "file-exists", path: "src/missing.ts" }),
          c("wrong-case", { type: "file-exists", path: "src/Limiter.ts" }),
          c("dir-not-file", { type: "file-exists", path: "src" }),
          c("changed", { type: "file-changed", path: "src/client.ts" }),
          c("changed-dir", { type: "file-changed", path: "src/", change: "added" }),
          c("uncommitted", { type: "file-changed", path: "notes.txt", change: "added" }),
          c("not-deleted", { type: "file-changed", path: "src/client.ts", change: "deleted" }),
          c("readme", { type: "file-changed", path: "README.md" }),
          c("tests-untouched", { type: "file-unchanged", path: "test/" }),
          c("src-untouched", { type: "file-unchanged", path: "src/" }),
          c("human", { type: "manual" }),
        ],
        { git: { base: "main" } },
      ),
      repo,
    );
    assert.equal(code, 0);
    assert.deepEqual(statuses(report), {
      exists: "verified",
      "exists-dir": "verified",
      absent: "missing",
      "wrong-case": "missing",
      "dir-not-file": "missing",
      changed: "verified",
      "changed-dir": "verified",
      uncommitted: "verified",
      "not-deleted": "missing",
      readme: "missing",
      "tests-untouched": "verified",
      "src-untouched": "missing",
      human: "unverified",
    });
    const wrongCase = report.criteria.find((x) => x.id === "wrong-case")!;
    assert.match(wrongCase.reason, /src\/limiter\.ts differs only in letter case/);
  });

  it("classifies JUnit criteria", async () => {
    const r = (name: string) => [`reports/${name}`];
    const { report } = await checkJson(
      spec([
        c("passed", { type: "junit-testcase", reports: r("surefire.xml"), name: "allowsBurst", classname: "com.example.RateLimiterTest" }),
        c("wrong-class", { type: "junit-testcase", reports: r("surefire.xml"), name: "allowsBurst", classname: "Other" }),
        c("failed", { type: "junit-testcase", reports: r("surefire.xml"), name: "rejectsEleventh" }),
        c("errored", { type: "junit-testcase", reports: r("surefire.xml"), name: "loadsConfig" }),
        c("skipped", { type: "junit-testcase", reports: r("surefire.xml"), name: "concurrent" }),
        c("flaky", { type: "junit-testcase", reports: r("surefire.xml"), name: "refills" }),
        c("absent-report", { type: "junit-testcase", reports: r("nope.xml"), name: "x" }),
        c("xxe-report", { type: "junit-testcase", reports: r("xxe.xml"), name: "t" }),
        c("two-reports", { type: "junit-testcase", reports: [...r("pytest.xml"), ...r("nope.xml")], name: "test_burst" }),
        c("suite-failing", { type: "junit-report", reports: r("surefire.xml") }),
        c("suite-green", { type: "junit-report", reports: r("pytest.xml"), minTests: 3 }),
        c("suite-too-few", { type: "junit-report", reports: r("pytest.xml"), minTests: 4 }),
        c("suite-empty", { type: "junit-report", reports: r("empty-suite.xml") }),
        c("suite-empty-allowed", { type: "junit-report", reports: r("empty-suite.xml"), minTests: 0 }),
        c("suite-declared", { type: "junit-report", reports: r("declared-failures.xml") }),
        c("suite-unnamed", { type: "junit-report", reports: r("unnamed.xml") }),
        c("suite-xxe", { type: "junit-report", reports: r("xxe.xml") }),
        c("stale-committed", { type: "junit-report", reports: ["committed-report.xml"] }),
        c("report-is-dir", { type: "junit-report", reports: ["src"] }),
      ]),
      repo,
    );
    assert.deepEqual(statuses(report), {
      passed: "verified",
      "wrong-class": "missing",
      failed: "missing",
      errored: "missing",
      skipped: "unverified",
      flaky: "verified",
      "absent-report": "missing",
      "xxe-report": "unverified",
      "two-reports": "missing",
      "suite-failing": "missing",
      "suite-green": "verified",
      "suite-too-few": "missing",
      "suite-empty": "missing",
      "suite-empty-allowed": "verified",
      "suite-declared": "missing",
      "suite-unnamed": "unverified",
      "suite-xxe": "unverified",
      "stale-committed": "unverified",
      "report-is-dir": "unverified",
    });
    const xxe = report.criteria.find((x) => x.id === "xxe-report")!;
    assert.match(xxe.reason, /document type declarations are not allowed/);
    const stale = report.criteria.find((x) => x.id === "stale-committed")!;
    assert.match(stale.reason, /committed to Git and unchanged/);
  });

  it("never prints failure messages or captured output from reports", async () => {
    const claims = spec([
      c("t", { type: "junit-testcase", reports: ["reports/surefire.xml"], name: "loadsConfig" }),
      c("r", { type: "junit-report", reports: ["reports/surefire.xml"] }),
    ]);
    const { raw } = await checkJson(claims, repo);
    const text = (await runCli(["check", claimsFile(claims), "--root", repo])).stdout;
    for (const out of [raw, text]) {
      assert.ok(!out.includes("supersecret123"));
      assert.ok(!out.includes("Connecting with token"));
    }
  });

  it("escapes terminal control and bidirectional characters in text output", async () => {
    const name = `evil${String.fromCodePoint(0x9b)}2Jname${String.fromCodePoint(0x202e)}txt.exe`;
    const claims = claimsFile(spec([c("ansi", { type: "junit-testcase", reports: ["reports/control-chars.xml"], name })]));
    const result = await runCli(["check", claims, "--root", repo]);
    assert.ok(!/[\u0080-\u009f]/.test(result.stdout), "raw C1 control in output");
    assert.ok(!result.stdout.includes(String.fromCodePoint(0x202e)), "raw bidi override in output");
    assert.ok(result.stdout.includes("\\u{009b}2Jname\\u{202e}txt.exe"));
    assert.match(result.stdout, /VERIFIED\s+ansi/);
  });

  it("produces identical output on repeated runs and never prints absolute paths", async () => {
    const claims = readFileSync(path.join(REPO_ROOT, "examples/rate-limit-task/claims.json"), "utf8");
    const file = claimsFile(claims);
    const runs = await Promise.all([1, 2, 3].map(() => runCli(["check", file, "--root", repo, "--format", "json"])));
    assert.equal(new Set(runs.map((r) => r.stdout)).size, 1);
    const text = await runCli(["check", file, "--root", repo]);
    for (const out of [runs[0]!.stdout, text.stdout]) {
      assert.ok(!out.includes(repo), "project root leaked");
      assert.ok(!out.includes(repo.replace(/\\/g, "/")), "project root leaked");
      assert.ok(!out.includes(path.dirname(file)), "claims location leaked");
    }
  });

  it("applies the failure threshold", async () => {
    const claims = spec([c("ok", { type: "file-exists", path: "README.md" }), c("human", { type: "manual" })]);
    assert.equal((await checkJson(claims, repo)).code, 0);
    assert.equal((await checkJson(claims, repo, ["--fail-on", "missing"])).code, 0);
    const strict = await checkJson(claims, repo, ["--fail-on", "unverified"]);
    assert.equal(strict.code, 1);
    assert.deepEqual(strict.report.threshold, { failOn: "unverified", reached: true });
    const missing = spec([c("gone", { type: "file-exists", path: "gone.txt" })]);
    assert.equal((await checkJson(missing, repo, ["--fail-on", "missing"])).code, 1);
    assert.equal((await checkJson(missing, repo)).code, 0);
  });

  it("lets --base override git.base and reports an unknown base as unverified", async () => {
    const claims = spec([c("changed", { type: "file-changed", path: "src/client.ts" })], { git: { base: "main" } });
    assert.equal(statuses((await checkJson(claims, repo)).report).changed, "verified");
    assert.equal(statuses((await checkJson(claims, repo, ["--base", "HEAD"])).report).changed, "missing");
    const unknown = await checkJson(claims, repo, ["--base", "no-such-branch"]);
    assert.equal(statuses(unknown.report).changed, "unverified");
    assert.match(unknown.report.git.reason ?? "", /was not found/);
  });

  it("checks files but leaves Git criteria unverified outside a repository", async () => {
    const dir = tempDir();
    writeFiles(dir, { "a.txt": "a" });
    const { report } = await checkJson(
      spec([c("exists", { type: "file-exists", path: "a.txt" }), c("changed", { type: "file-changed", path: "a.txt" })]),
      dir,
    );
    assert.deepEqual(statuses(report), { exists: "verified", changed: "unverified" });
    assert.equal(report.git.inspected, false);
  });
});

describe("command line", () => {
  it("prints version and help", async () => {
    assert.deepEqual(await runCli(["--version"]), { code: 0, stdout: `${VERSION}\n`, stderr: "" });
    const help = await runCli(["--help"]);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /Usage:/);
  });

  for (const [args, message] of [
    [[], /Usage:/],
    [["frobnicate"], /unknown command/],
    [["check"], /exactly one claims file/],
    [["check", "a.json", "b.json"], /exactly one claims file/],
    [["check", "a.json", "--format", "xml"], /--format must be text or json/],
    [["check", "a.json", "--fail-on", "always"], /--fail-on must be missing or unverified/],
    [["check", "a.json", "--root"], /--root needs a value/],
    [["check", "a.json", "--format", "json", "--format", "text"], /more than once/],
    [["check", "a.json", "--bogus"], /unknown option/],
    [["schema", "nope"], /claims or report/],
  ] as const) {
    it(`exits with 2 for ${JSON.stringify(args)}`, async () => {
      const result = await runCli([...args]);
      assert.equal(result.code, 2);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, message);
    });
  }

  it("reports invalid and unreadable claims files with exit code 2", async () => {
    const bad = await runCli(["check", claimsFile({ schemaVersion: "1.0", criteria: [{ id: "x", description: "x", check: { type: "command" } }] })]);
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /invalid claims file[\s\S]*commands are never run/);
    const missing = await runCli(["check", path.join(tempDir(), "none.json")]);
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /could not be read \(ENOENT\)/);
    const dir = await runCli(["check", tempDir()]);
    assert.equal(dir.code, 2);
  });

  it("rejects a missing project root and an option-like --base", async () => {
    const file = claimsFile(spec([c("m", { type: "manual" })]));
    const root = await runCli(["check", file, "--root", path.join(tempDir(), "missing")]);
    assert.equal(root.code, 2);
    assert.match(root.stderr, /not an accessible directory/);
    const base = await runCli(["check", file, "--base=-p"]);
    assert.equal(base.code, 2);
    const mb = await runCli(["check", file, "--merge-base"]);
    assert.match(mb.stderr, /--merge-base needs --base/);
  });

  it("prints the bundled schemas", async () => {
    for (const which of ["claims", "report"]) {
      const result = await runCli(["schema", which]);
      assert.equal(result.code, 0);
      assert.equal(result.stdout, readFileSync(path.join(REPO_ROOT, `schemas/${which}-1.0.schema.json`), "utf8"));
    }
  });
});

describe("schemas, examples and packaging", () => {
  it("the example claims file matches the claims schema", () => {
    assert.ok(validateClaims(readJson("examples/rate-limit-task/claims.json")), JSON.stringify(validateClaims.errors));
  });

  it("the committed example report matches the report schema", () => {
    assert.ok(validateReport(readJson("examples/rate-limit-task/report.json")), JSON.stringify(validateReport.errors));
  });

  it("the claims schema rejects what the validator rejects", () => {
    const base = { schemaVersion: "1.0", criteria: [{ id: "a", description: "A", check: { type: "manual" } }] };
    const withCheck = (check: unknown) => ({ ...base, criteria: [{ id: "a", description: "A", check }] });
    for (const doc of [
      { ...base, schemaVersion: "2.0" },
      { ...base, extra: true },
      withCheck({ type: "command", run: "rm -rf /" }),
      withCheck({ type: "file-exists", path: "../x" }),
      withCheck({ type: "file-exists", path: "/x" }),
      withCheck({ type: "file-exists", path: "a\\b" }),
      withCheck({ type: "file-exists", path: "a//b" }),
      withCheck({ type: "file-exists", path: "C:/x" }),
      withCheck({ type: "junit-report", reports: ["dir/"] }),
      withCheck({ type: "junit-report", reports: [] }),
      withCheck({ type: "file-changed", path: "a", change: "renamed" }),
      { ...base, git: { mergeBase: true } },
    ]) {
      assert.equal(validateClaims(doc), false, JSON.stringify(doc));
    }
  });

  it("keeps the version in sync with package.json", () => {
    assert.equal((readJson("package.json") as { version: string }).version, VERSION);
  });

  it("keeps source files ASCII-only so escapes cannot turn into raw control characters", () => {
    for (const dir of ["src", "test"]) {
      for (const file of readdirSync(path.join(REPO_ROOT, dir))) {
        if (!file.endsWith(".ts")) continue;
        const text = readFileSync(path.join(REPO_ROOT, dir, file), "utf8");
        assert.ok(!/[^\u0000-\u007f]/.test(text), `${dir}/${file} contains non-ASCII characters`);
      }
    }
  });

  it("ships no runtime dependencies", () => {
    const pkg = readJson("package.json") as Record<string, unknown>;
    assert.equal(pkg.dependencies, undefined);
  });

  it("the committed demo report shows every status", () => {
    const text = readFileSync(path.join(REPO_ROOT, "examples/rate-limit-task/report.txt"), "utf8");
    assert.match(text, /Summary: 8 criteria: 4 verified, 3 missing, 1 unverified/);
    assert.match(text, /Threshold: --fail-on missing: reached/);
  });
});
