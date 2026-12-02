// Builds the synthetic demo repository in a temporary directory and regenerates the committed
// reports in examples/rate-limit-task/. Run with `npm run demo`; CI checks that the committed
// reports are current, which also proves the output is identical on Linux, macOS and Windows.
//
// This script (not agent-claim-check) runs git to build the fixture repository. Dates, names
// and settings are fixed so commit ids are the same on every machine.
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const example = path.join(repoRoot, "examples", "rate-limit-task");
const work = mkdtempSync(path.join(tmpdir(), "agent-claim-check-demo-"));
const project = path.join(work, "weather-client");
const emptyConfig = path.join(work, "empty.gitconfig");
writeFileSync(emptyConfig, "");

function git(args, date) {
  execFileSync("git", ["-c", "core.autocrlf=false", "-c", "core.fsmonitor=false", ...args], {
    cwd: project,
    stdio: ["ignore", "ignore", "inherit"],
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: emptyConfig,
      GIT_AUTHOR_NAME: "Demo Developer",
      GIT_AUTHOR_EMAIL: "developer@example.invalid",
      GIT_COMMITTER_NAME: "Demo Developer",
      GIT_COMMITTER_EMAIL: "developer@example.invalid",
      GIT_AUTHOR_DATE: date ?? "2026-11-30T09:00:00Z",
      GIT_COMMITTER_DATE: date ?? "2026-11-30T09:00:00Z",
    },
  });
}

try {
  cpSync(path.join(example, "base"), project, { recursive: true });
  git(["init", "-q", "-b", "main", "--object-format=sha1"]);
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "weather-client 1.4.0"]);
  git(["checkout", "-q", "-b", "agent/rate-limit"]);
  // The coding agent's work: one commit on its branch.
  cpSync(path.join(example, "change"), project, { recursive: true });
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "Add rate limiting"], "2026-11-30T10:00:00Z");
  // The test run's JUnit output; reports/ is ignored by the project's .gitignore.
  cpSync(path.join(example, "junit.xml"), path.join(project, "reports", "junit.xml"));

  const cli = path.join(repoRoot, "dist", "cli.js");
  const claims = path.join(example, "claims.json");
  for (const [format, file] of [
    ["text", "report.txt"],
    ["json", "report.json"],
  ]) {
    const run = spawnSync(process.execPath, [cli, "check", claims, "--root", project, "--format", format, "--fail-on", "missing"], {
      encoding: "utf8",
    });
    if (run.status !== 1) {
      process.stderr.write(run.stderr);
      throw new Error(`expected exit code 1 (threshold reached), got ${run.status}`);
    }
    writeFileSync(path.join(example, file), run.stdout);
    console.log(`wrote examples/rate-limit-task/${file}`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
