import type { Basis, CriterionResult, Status } from "./evaluate.js";
import { baseDescription } from "./evaluate.js";
import type { GitState } from "./git.js";
import type { ClaimsSpec } from "./spec.js";
import { VERSION } from "./version.js";

export const REPORT_SCHEMA_VERSION = "1.0";
export const MAX_REPORTED_CHANGES = 1000;

export type FailOn = "missing" | "unverified";

export interface Summary {
  readonly total: number;
  readonly verified: number;
  readonly missing: number;
  readonly unverified: number;
}

export interface Report {
  readonly spec: ClaimsSpec;
  readonly git: GitState;
  readonly results: readonly CriterionResult[];
  readonly failOn: FailOn | null;
}

const NOTES: Record<Exclude<Basis, "none">, string> = {
  "file-system":
    "File existence shows that a file is present, not that its content is correct or complete.",
  "git-changes":
    "A file change shows that work touched the file, not that the change is correct. Changes are compared with the working tree, including uncommitted and untracked files.",
  junit:
    "JUnit results are read from existing report files, which are only as trustworthy as the process that produced them; agent-claim-check never runs tests. Run the tests yourself, for example in CI, to produce the reports.",
};

export function summarize(results: readonly CriterionResult[]): Summary {
  const count = (s: Status): number => results.filter((r) => r.status === s).length;
  return { total: results.length, verified: count("verified"), missing: count("missing"), unverified: count("unverified") };
}

/** True when the results reach the failure threshold. */
export function thresholdReached(results: readonly CriterionResult[], failOn: FailOn | null): boolean {
  if (failOn === null) return false;
  return results.some((r) => r.status === "missing" || (failOn === "unverified" && r.status === "unverified"));
}

function notesFor(results: readonly CriterionResult[]): string[] {
  const bases = new Set(results.map((r) => r.basis));
  return (["file-system", "git-changes", "junit"] as const).filter((b) => bases.has(b)).map((b) => NOTES[b]);
}

export function toJson(report: Report): string {
  const { spec, git, results, failOn } = report;
  const gitJson = git.inspected
    ? {
        inspected: true,
        base: { ref: git.base.ref, commit: git.base.commit, mergeBase: git.base.mergeBase },
        changeCount: git.changes.length,
        changes: git.changes.slice(0, MAX_REPORTED_CHANGES).map((c) => ({ path: c.path, status: c.status, untracked: c.untracked })),
      }
    : { inspected: false, reason: git.reason };
  const doc = {
    reportSchemaVersion: REPORT_SCHEMA_VERSION,
    tool: { name: "agent-claim-check", version: VERSION },
    spec: { schemaVersion: spec.schemaVersion, task: spec.task },
    git: gitJson,
    criteria: results.map((r) => ({
      id: r.id,
      description: r.description,
      check: r.check,
      status: r.status,
      basis: r.basis,
      reason: r.reason,
      evidence: r.evidence,
    })),
    summary: summarize(results),
    threshold: { failOn, reached: thresholdReached(results, failOn) },
    notes: notesFor(results),
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/**
 * Makes text safe to print on a terminal: control characters, C1 controls, line/paragraph
 * separators and bidirectional overrides (which could reorder or hide text) become visible escapes.
 */
export function terminalSafe(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/g, (ch) => {
    return `\\u{${ch.codePointAt(0)!.toString(16).padStart(4, "0")}}`;
  });
}

const LABEL: Record<Status, string> = { verified: "VERIFIED", missing: "MISSING", unverified: "UNVERIFIED" };

export function toText(report: Report): string {
  const { spec, git, results, failOn } = report;
  const lines: string[] = [];
  lines.push(`agent-claim-check ${VERSION} (claims schema ${spec.schemaVersion})`);
  if (spec.task !== null) lines.push(`Task: ${terminalSafe(spec.task)}`);
  if (git.inspected) {
    const n = git.changes.length;
    lines.push(`Git: ${n} changed path${n === 1 ? "" : "s"} in the working tree compared with ${terminalSafe(baseDescription(git))}`);
  } else {
    lines.push(`Git: not inspected (${terminalSafe(git.reason)})`);
  }
  lines.push("");
  const width = Math.max(...Object.values(LABEL).map((l) => l.length)) + 2;
  for (const r of results) {
    lines.push(`${LABEL[r.status].padEnd(width)}${terminalSafe(r.id)}: ${terminalSafe(r.description)}`);
    lines.push(`${" ".repeat(width)}${terminalSafe(r.reason)}`);
    for (const e of r.evidence) lines.push(`${" ".repeat(width)}- ${terminalSafe(e)}`);
  }
  const s = summarize(results);
  lines.push("");
  lines.push(`Summary: ${s.total} criteria: ${s.verified} verified, ${s.missing} missing, ${s.unverified} unverified`);
  if (failOn !== null) {
    const reached = thresholdReached(results, failOn);
    lines.push(`Threshold: --fail-on ${failOn}: ${reached ? "reached (exit code 1)" : "not reached"}`);
  }
  const notes = notesFor(results);
  if (notes.length > 0) {
    lines.push("");
    lines.push("Limits of this evidence:");
    for (const n of notes) lines.push(`- ${n}`);
  }
  return `${lines.join("\n")}\n`;
}
