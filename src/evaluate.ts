import { open } from "node:fs/promises";
import type { GitChange, GitState } from "./git.js";
import { JUnitError, parseJUnit, type JUnitReport } from "./junit.js";
import { inspectPath, type ProjectRoot } from "./paths.js";
import type { Check, ClaimsSpec, Criterion } from "./spec.js";
import { DEFAULT_XML_LIMITS } from "./xml.js";

export type Status = "verified" | "missing" | "unverified";

/** What kind of evidence a criterion relies on; drives the limitation notes in reports. */
export type Basis = "file-system" | "git-changes" | "junit" | "none";

export interface CriterionResult {
  readonly id: string;
  readonly description: string;
  readonly check: Check;
  readonly status: Status;
  readonly basis: Basis;
  readonly reason: string;
  readonly evidence: readonly string[];
}

export const MAX_EVIDENCE_LINES = 20;

const q = (s: string): string => JSON.stringify(s);

function capEvidence(lines: string[]): string[] {
  if (lines.length <= MAX_EVIDENCE_LINES) return lines;
  return [...lines.slice(0, MAX_EVIDENCE_LINES), `... and ${lines.length - MAX_EVIDENCE_LINES} more`];
}

export function baseDescription(git: GitState): string {
  if (!git.inspected) return "";
  const { ref, commit, mergeBase } = git.base;
  const short = commit === null ? null : commit.slice(0, 12);
  if (commit === null) return "an empty tree (the repository has no commits yet)";
  if (ref === null) return `HEAD (${short})`;
  return mergeBase ? `the merge base of HEAD and ${ref} (${short})` : `${ref} (${short})`;
}

function matchesPath(change: GitChange, target: string): boolean {
  return target.endsWith("/") ? change.path.startsWith(target) : change.path === target;
}

function changeLine(change: GitChange): string {
  return `${change.path}: ${change.status}${change.untracked ? " (untracked)" : ""}`;
}

async function fileExists(root: ProjectRoot, target: string): Promise<Omit<CriterionResult, "id" | "description" | "check">> {
  const wantDirectory = target.endsWith("/");
  const what = wantDirectory ? "directory" : "file";
  const basis: Basis = "file-system";
  const found = await inspectPath(root, target);
  switch (found.kind) {
    case "file":
    case "directory": {
      const via = found.via === null ? [] : [`resolved through a symbolic link to ${found.via}`];
      if ((found.kind === "directory") === wantDirectory) {
        return { status: "verified", basis, reason: `${target} exists`, evidence: via };
      }
      return { status: "missing", basis, reason: `${target} exists but is a ${found.kind}, not a ${what}`, evidence: via };
    }
    case "other":
      return { status: "missing", basis, reason: `${target} exists but is not a regular ${what}`, evidence: [] };
    case "absent":
      return { status: "missing", basis, reason: `${target} does not exist`, evidence: [] };
    case "case-mismatch":
      return {
        status: "missing",
        basis,
        reason: `${target} does not exist; ${found.actual} differs only in letter case`,
        evidence: [],
      };
    case "outside":
      return {
        status: "unverified",
        basis,
        reason: `${target} goes through a symbolic link that points outside the project root; it was not inspected`,
        evidence: [],
      };
    case "error":
      return { status: "unverified", basis, reason: `${target} could not be inspected (${found.code})`, evidence: [] };
  }
}

function caseHint(changes: readonly GitChange[], target: string): string {
  const folded = target.toLowerCase();
  const similar = changes.filter((c) => (target.endsWith("/") ? c.path.toLowerCase().startsWith(folded) : c.path.toLowerCase() === folded));
  return similar.length > 0 ? `; ${similar[0]!.path} differs only in letter case` : "";
}

function fileChanged(git: GitState, target: string, change: "any" | "added" | "modified" | "deleted"): Omit<CriterionResult, "id" | "description" | "check"> {
  const basis: Basis = "git-changes";
  if (!git.inspected) return { status: "unverified", basis, reason: `Git changes were not inspected: ${git.reason}`, evidence: [] };
  const base = baseDescription(git);
  const touching = git.changes.filter((c) => matchesPath(c, target));
  const matching = change === "any" ? touching : touching.filter((c) => c.status === change);
  const label = change === "any" ? "changed" : change;
  if (matching.length > 0) {
    return {
      status: "verified",
      basis,
      reason: `${target} ${target.endsWith("/") ? "has files that were" : "was"} ${label} compared with ${base}`,
      evidence: capEvidence(matching.map(changeLine)),
    };
  }
  if (touching.length > 0) {
    return {
      status: "missing",
      basis,
      reason: `${target} has changes compared with ${base}, but none ${change === "added" ? "added" : change === "deleted" ? "deleted" : "modified"}`,
      evidence: capEvidence(touching.map(changeLine)),
    };
  }
  return { status: "missing", basis, reason: `no changes to ${target} compared with ${base}${caseHint(git.changes, target)}`, evidence: [] };
}

function fileUnchanged(git: GitState, target: string): Omit<CriterionResult, "id" | "description" | "check"> {
  const basis: Basis = "git-changes";
  if (!git.inspected) return { status: "unverified", basis, reason: `Git changes were not inspected: ${git.reason}`, evidence: [] };
  const base = baseDescription(git);
  const touching = git.changes.filter((c) => matchesPath(c, target));
  if (touching.length === 0) {
    return { status: "verified", basis, reason: `no changes to ${target} compared with ${base}`, evidence: [] };
  }
  return { status: "missing", basis, reason: `${target} was changed compared with ${base}`, evidence: capEvidence(touching.map(changeLine)) };
}

type ReportRead =
  | { readonly path: string; readonly kind: "ok"; readonly report: JUnitReport }
  | { readonly path: string; readonly kind: "absent" | "unreadable"; readonly detail: string };

/** Reads and parses JUnit reports once per path, shared across criteria. */
export class ReportCache {
  private readonly cache = new Map<string, Promise<ReportRead>>();

  constructor(private readonly root: ProjectRoot) {}

  get(path: string): Promise<ReportRead> {
    let entry = this.cache.get(path);
    if (entry === undefined) {
      entry = this.read(path);
      this.cache.set(path, entry);
    }
    return entry;
  }

  private async read(target: string): Promise<ReportRead> {
    const found = await inspectPath(this.root, target);
    switch (found.kind) {
      case "absent":
        return { path: target, kind: "absent", detail: "does not exist" };
      case "case-mismatch":
        return { path: target, kind: "absent", detail: `does not exist; ${found.actual} differs only in letter case` };
      case "outside":
        return { path: target, kind: "unreadable", detail: "goes through a symbolic link outside the project root" };
      case "error":
        return { path: target, kind: "unreadable", detail: `could not be inspected (${found.code})` };
      case "directory":
      case "other":
        return { path: target, kind: "unreadable", detail: "is not a regular file" };
      case "file":
        break;
    }
    let bytes: Buffer;
    try {
      const handle = await open(found.real, "r");
      try {
        const size = (await handle.stat()).size;
        if (size > DEFAULT_XML_LIMITS.maxBytes) {
          return { path: target, kind: "unreadable", detail: `is larger than ${DEFAULT_XML_LIMITS.maxBytes} bytes` };
        }
        bytes = Buffer.alloc(size);
        let offset = 0;
        while (offset < size) {
          const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
          if (bytesRead === 0) break;
          offset += bytesRead;
        }
        bytes = bytes.subarray(0, offset);
      } finally {
        await handle.close();
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? "UNKNOWN";
      return { path: target, kind: "unreadable", detail: `could not be read (${code})` };
    }
    try {
      return { path: target, kind: "ok", report: parseJUnit(bytes) };
    } catch (err) {
      if (err instanceof JUnitError) return { path: target, kind: "unreadable", detail: `is not a usable JUnit report: ${err.message}` };
      throw err;
    }
  }
}

function staleWarning(git: GitState, report: string): string | null {
  if (!git.inspected || !git.tracked.has(report)) return null;
  if (git.changes.some((c) => c.path === report)) return null;
  return `${report} is committed to Git and unchanged compared with ${baseDescription(git)}, so it does not show results for these changes`;
}

function describeCase(name: string, classname: string | null): string {
  return classname === null ? q(name) : `${q(name)} in ${q(classname)}`;
}

async function junitTestcase(
  reports: ReportCache,
  git: GitState,
  check: Extract<Check, { type: "junit-testcase" }>,
): Promise<Omit<CriterionResult, "id" | "description" | "check">> {
  const basis: Basis = "junit";
  const evidence: string[] = [];
  const absent: string[] = [];
  const unreadable: string[] = [];
  const stale: string[] = [];
  const outcomes = { passed: 0, failed: 0, errored: 0, skipped: 0, flaky: 0 };
  for (const reportPath of check.reports) {
    const read = await reports.get(reportPath);
    if (read.kind !== "ok") {
      (read.kind === "absent" ? absent : unreadable).push(`${reportPath} ${read.detail}`);
      evidence.push(`${reportPath}: ${read.detail}`);
      continue;
    }
    const warning = staleWarning(git, reportPath);
    if (warning !== null) stale.push(warning);
    const matches = read.report.cases.filter((c) => c.name === check.name && (check.classname === null || c.classname === check.classname));
    for (const m of matches) {
      outcomes[m.status]++;
      if (m.flaky) outcomes.flaky++;
      evidence.push(`${reportPath}: ${describeCase(m.name, m.classname)} ${m.status}${m.flaky ? " after a rerun (flaky)" : ""}`);
    }
    if (matches.length === 0) evidence.push(`${reportPath}: no matching test case among ${read.report.cases.length}`);
  }
  const subject = `test case ${describeCase(check.name, check.classname)}`;
  const capped = capEvidence(evidence);
  if (outcomes.failed + outcomes.errored > 0) {
    return { status: "missing", basis, reason: `${subject} did not pass (${outcomes.failed} failed, ${outcomes.errored} errored)`, evidence: capped };
  }
  if (unreadable.length > 0) {
    return { status: "unverified", basis, reason: `a test report could not be used: ${unreadable[0]}`, evidence: capped };
  }
  if (stale.length > 0) return { status: "unverified", basis, reason: stale[0]!, evidence: capped };
  const found = outcomes.passed + outcomes.skipped;
  if (found === 0) {
    if (absent.length > 0) return { status: "missing", basis, reason: `test report ${absent[0]}`, evidence: capped };
    return { status: "missing", basis, reason: `${subject} is not in the test reports`, evidence: capped };
  }
  if (outcomes.passed === 0) return { status: "unverified", basis, reason: `${subject} was skipped`, evidence: capped };
  if (absent.length > 0) return { status: "missing", basis, reason: `test report ${absent[0]}`, evidence: capped };
  const note = outcomes.skipped > 0 ? ` (and skipped ${outcomes.skipped} time${outcomes.skipped === 1 ? "" : "s"})` : "";
  return { status: "verified", basis, reason: `${subject} passed${note}`, evidence: capped };
}

async function junitReport(
  reports: ReportCache,
  git: GitState,
  check: Extract<Check, { type: "junit-report" }>,
): Promise<Omit<CriterionResult, "id" | "description" | "check">> {
  const basis: Basis = "junit";
  const evidence: string[] = [];
  const absent: string[] = [];
  const unreadable: string[] = [];
  const stale: string[] = [];
  const total = { cases: 0, passed: 0, failed: 0, errored: 0, skipped: 0, flaky: 0, unnamed: 0 };
  let declaresFailures = false;
  for (const reportPath of check.reports) {
    const read = await reports.get(reportPath);
    if (read.kind !== "ok") {
      (read.kind === "absent" ? absent : unreadable).push(`${reportPath} ${read.detail}`);
      evidence.push(`${reportPath}: ${read.detail}`);
      continue;
    }
    const warning = staleWarning(git, reportPath);
    if (warning !== null) stale.push(warning);
    const c = { passed: 0, failed: 0, errored: 0, skipped: 0, flaky: 0 };
    for (const tc of read.report.cases) {
      c[tc.status]++;
      if (tc.flaky) c.flaky++;
    }
    const n = read.report.cases.length + read.report.unnamedCases;
    total.cases += n;
    total.passed += c.passed;
    total.failed += c.failed;
    total.errored += c.errored;
    total.skipped += c.skipped;
    total.flaky += c.flaky;
    total.unnamed += read.report.unnamedCases;
    if (read.report.declaresFailures) declaresFailures = true;
    const extras = [c.flaky > 0 ? `${c.flaky} flaky` : null, read.report.unnamedCases > 0 ? `${read.report.unnamedCases} without a name` : null]
      .filter((x) => x !== null)
      .join(", ");
    evidence.push(
      `${reportPath}: ${n} test case${n === 1 ? "" : "s"}: ${c.passed} passed, ${c.failed} failed, ${c.errored} errored, ${c.skipped} skipped${extras === "" ? "" : ` (${extras})`}`,
    );
  }
  const capped = capEvidence(evidence);
  if (total.failed + total.errored > 0) {
    return { status: "missing", basis, reason: `${total.failed} failed and ${total.errored} errored test cases`, evidence: capped };
  }
  if (declaresFailures) {
    return { status: "missing", basis, reason: "a test suite declares failures or errors that are not listed as test cases", evidence: capped };
  }
  if (unreadable.length > 0) return { status: "unverified", basis, reason: `a test report could not be used: ${unreadable[0]}`, evidence: capped };
  if (absent.length > 0) return { status: "missing", basis, reason: `test report ${absent[0]}`, evidence: capped };
  if (stale.length > 0) return { status: "unverified", basis, reason: stale[0]!, evidence: capped };
  if (total.passed < check.minTests) {
    return {
      status: "missing",
      basis,
      reason: `${total.passed} test case${total.passed === 1 ? "" : "s"} passed; at least ${check.minTests} required`,
      evidence: capped,
    };
  }
  if (total.unnamed > 0) {
    return { status: "unverified", basis, reason: `${total.unnamed} test case${total.unnamed === 1 ? " has" : "s have"} no name, so the report is incomplete`, evidence: capped };
  }
  return {
    status: "verified",
    basis,
    reason: `all ${total.passed + total.skipped} test cases passed or were skipped (${total.passed} passed, ${total.skipped} skipped)`,
    evidence: capped,
  };
}

async function evaluateOne(root: ProjectRoot, git: GitState, reports: ReportCache, criterion: Criterion): Promise<CriterionResult> {
  const { check } = criterion;
  let result: Omit<CriterionResult, "id" | "description" | "check">;
  switch (check.type) {
    case "file-exists":
      result = await fileExists(root, check.path);
      break;
    case "file-changed":
      result = fileChanged(git, check.path, check.change);
      break;
    case "file-unchanged":
      result = fileUnchanged(git, check.path);
      break;
    case "junit-testcase":
      result = await junitTestcase(reports, git, check);
      break;
    case "junit-report":
      result = await junitReport(reports, git, check);
      break;
    case "manual":
      result = { status: "unverified", basis: "none", reason: "needs human judgement; agent-claim-check does not verify it", evidence: [] };
      break;
  }
  return { id: criterion.id, description: criterion.description, check, ...result };
}

/** Report paths referenced by the spec, for the Git tracked-file query. */
export function reportPaths(spec: ClaimsSpec): string[] {
  const out = new Set<string>();
  for (const c of spec.criteria) {
    if (c.check.type === "junit-testcase" || c.check.type === "junit-report") for (const r of c.check.reports) out.add(r);
  }
  return [...out].sort();
}

/** Evaluates every criterion in spec order. Reads files only; never writes or executes anything. */
export async function evaluate(spec: ClaimsSpec, root: ProjectRoot, git: GitState): Promise<CriterionResult[]> {
  const reports = new ReportCache(root);
  const results: CriterionResult[] = [];
  for (const criterion of spec.criteria) results.push(await evaluateOne(root, git, reports, criterion));
  return results;
}
