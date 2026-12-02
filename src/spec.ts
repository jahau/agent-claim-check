import { validateBaseRef } from "./git.js";
import { validateRelativePath } from "./paths.js";

export const SPEC_SCHEMA_VERSION = "1.0";
export const MAX_SPEC_BYTES = 1024 * 1024;
export const MAX_CRITERIA = 500;
export const MAX_REPORTS_PER_CHECK = 50;
const MAX_TEXT = 500;
const MAX_TEST_NAME = 1000;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export type ChangeKind = "any" | "added" | "modified" | "deleted";

export type Check =
  | { readonly type: "file-exists"; readonly path: string }
  | { readonly type: "file-changed"; readonly path: string; readonly change: ChangeKind }
  | { readonly type: "file-unchanged"; readonly path: string }
  | { readonly type: "junit-testcase"; readonly reports: readonly string[]; readonly name: string; readonly classname: string | null }
  | { readonly type: "junit-report"; readonly reports: readonly string[]; readonly minTests: number }
  | { readonly type: "manual" };

export interface Criterion {
  readonly id: string;
  readonly description: string;
  readonly check: Check;
}

export interface ClaimsSpec {
  readonly schemaVersion: string;
  readonly task: string | null;
  readonly git: { readonly base: string | null; readonly mergeBase: boolean };
  readonly criteria: readonly Criterion[];
}

export class SpecError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(problems.join("\n"));
    this.name = "SpecError";
  }
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

function isObject(value: unknown): value is Record<string, Json> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

class Validator {
  readonly problems: string[] = [];

  add(where: string, message: string): void {
    if (this.problems.length < 50) this.problems.push(`${where}: ${message}`);
  }

  keys(where: string, obj: Record<string, Json>, required: readonly string[], optional: readonly string[]): boolean {
    let ok = true;
    for (const key of required) {
      if (!(key in obj)) {
        this.add(where, `missing required property "${key}"`);
        ok = false;
      }
    }
    for (const key of Object.keys(obj).sort()) {
      if (!required.includes(key) && !optional.includes(key)) {
        this.add(where, `unknown property "${key}"`);
        ok = false;
      }
    }
    return ok;
  }

  text(where: string, value: Json | undefined, max: number, allowEmpty = false): string | null {
    if (typeof value !== "string") {
      this.add(where, "must be a string");
      return null;
    }
    if (!allowEmpty && value.trim() === "") {
      this.add(where, "must not be empty");
      return null;
    }
    if (value.length > max) {
      this.add(where, `must be at most ${max} characters`);
      return null;
    }
    return value;
  }

  path(where: string, value: Json | undefined, allowDirectory: boolean): string | null {
    if (typeof value !== "string") {
      this.add(where, "must be a string");
      return null;
    }
    const error = validateRelativePath(value, allowDirectory);
    if (error !== null) {
      this.add(where, error);
      return null;
    }
    return value;
  }

  reports(where: string, value: Json | undefined): string[] | null {
    if (!Array.isArray(value) || value.length === 0) {
      this.add(where, "must be a non-empty array of report paths");
      return null;
    }
    if (value.length > MAX_REPORTS_PER_CHECK) {
      this.add(where, `must list at most ${MAX_REPORTS_PER_CHECK} reports`);
      return null;
    }
    const out: string[] = [];
    value.forEach((item, i) => {
      const p = this.path(`${where}[${i}]`, item, false);
      if (p !== null) {
        if (out.includes(p)) this.add(`${where}[${i}]`, "is listed twice");
        else out.push(p);
      }
    });
    return out.length === value.length ? out : null;
  }
}

const CHECK_TYPES = ["file-exists", "file-changed", "file-unchanged", "junit-testcase", "junit-report", "manual"] as const;

function parseCheck(v: Validator, where: string, value: Json | undefined): Check | null {
  if (!isObject(value)) {
    v.add(where, "must be an object");
    return null;
  }
  const type = value.type;
  if (typeof type !== "string" || !(CHECK_TYPES as readonly string[]).includes(type)) {
    v.add(`${where}.type`, `must be one of ${CHECK_TYPES.join(", ")} (commands are never run)`);
    return null;
  }
  switch (type) {
    case "file-exists": {
      if (!v.keys(where, value, ["type", "path"], [])) return null;
      const p = v.path(`${where}.path`, value.path, true);
      return p === null ? null : { type, path: p };
    }
    case "file-changed": {
      if (!v.keys(where, value, ["type", "path"], ["change"])) return null;
      const p = v.path(`${where}.path`, value.path, true);
      let change: ChangeKind = "any";
      if (value.change !== undefined) {
        if (value.change === "any" || value.change === "added" || value.change === "modified" || value.change === "deleted") {
          change = value.change;
        } else {
          v.add(`${where}.change`, "must be one of any, added, modified, deleted");
          return null;
        }
      }
      return p === null ? null : { type, path: p, change };
    }
    case "file-unchanged": {
      if (!v.keys(where, value, ["type", "path"], [])) return null;
      const p = v.path(`${where}.path`, value.path, true);
      return p === null ? null : { type, path: p };
    }
    case "junit-testcase": {
      if (!v.keys(where, value, ["type", "reports", "name"], ["classname"])) return null;
      const reports = v.reports(`${where}.reports`, value.reports);
      const name = v.text(`${where}.name`, value.name, MAX_TEST_NAME);
      let classname: string | null = null;
      if (value.classname !== undefined) {
        classname = v.text(`${where}.classname`, value.classname, MAX_TEST_NAME);
        if (classname === null) return null;
      }
      return reports === null || name === null ? null : { type, reports, name, classname };
    }
    case "junit-report": {
      if (!v.keys(where, value, ["type", "reports"], ["minTests"])) return null;
      const reports = v.reports(`${where}.reports`, value.reports);
      let minTests = 1;
      if (value.minTests !== undefined) {
        if (typeof value.minTests !== "number" || !Number.isInteger(value.minTests) || value.minTests < 0 || value.minTests > 10_000_000) {
          v.add(`${where}.minTests`, "must be an integer from 0 to 10000000");
          return null;
        }
        minTests = value.minTests;
      }
      return reports === null ? null : { type, reports, minTests };
    }
    case "manual": {
      if (!v.keys(where, value, ["type"], [])) return null;
      return { type };
    }
  }
  return null;
}

/** Validates a parsed claims document. Throws SpecError listing every problem found. */
export function validateSpec(doc: unknown): ClaimsSpec {
  const v = new Validator();
  if (!isObject(doc)) throw new SpecError(["claims file: must be a JSON object"]);
  v.keys("claims file", doc, ["schemaVersion", "criteria"], ["$schema", "task", "git"]);
  if (doc.schemaVersion !== SPEC_SCHEMA_VERSION) {
    throw new SpecError([
      `schemaVersion: must be "${SPEC_SCHEMA_VERSION}" (found ${JSON.stringify(doc.schemaVersion ?? null)}); this version of agent-claim-check reads schema ${SPEC_SCHEMA_VERSION} only`,
    ]);
  }
  if (doc.$schema !== undefined && typeof doc.$schema !== "string") v.add("$schema", "must be a string");
  let task: string | null = null;
  if (doc.task !== undefined) task = v.text("task", doc.task, MAX_TEXT);

  let base: string | null = null;
  let mergeBase = false;
  if (doc.git !== undefined) {
    if (!isObject(doc.git)) v.add("git", "must be an object");
    else if (v.keys("git", doc.git, [], ["base", "mergeBase"])) {
      if (doc.git.base !== undefined) {
        if (typeof doc.git.base !== "string") v.add("git.base", "must be a string");
        else {
          const error = validateBaseRef(doc.git.base);
          if (error !== null) v.add("git.base", error);
          else base = doc.git.base;
        }
      }
      if (doc.git.mergeBase !== undefined) {
        if (typeof doc.git.mergeBase !== "boolean") v.add("git.mergeBase", "must be true or false");
        else mergeBase = doc.git.mergeBase;
      }
      if (mergeBase && doc.git.base === undefined) v.add("git.mergeBase", "requires git.base");
    }
  }

  const criteria: Criterion[] = [];
  if (!Array.isArray(doc.criteria) || doc.criteria.length === 0) {
    v.add("criteria", "must be a non-empty array");
  } else if (doc.criteria.length > MAX_CRITERIA) {
    v.add("criteria", `must have at most ${MAX_CRITERIA} entries`);
  } else {
    const seen = new Set<string>();
    doc.criteria.forEach((item, i) => {
      const where = `criteria[${i}]`;
      if (!isObject(item)) {
        v.add(where, "must be an object");
        return;
      }
      if (!v.keys(where, item, ["id", "description", "check"], [])) return;
      const id = item.id;
      if (typeof id !== "string" || !ID_PATTERN.test(id)) {
        v.add(`${where}.id`, "must be 1-64 letters, digits, '.', '_' or '-', starting with a letter or digit");
        return;
      }
      if (seen.has(id)) {
        v.add(`${where}.id`, `duplicate id "${id}"`);
        return;
      }
      seen.add(id);
      const description = v.text(`${where}.description`, item.description, MAX_TEXT);
      const check = parseCheck(v, `${where}.check`, item.check);
      if (description !== null && check !== null) criteria.push({ id, description, check });
    });
  }
  if (v.problems.length > 0) throw new SpecError(v.problems);
  return { schemaVersion: SPEC_SCHEMA_VERSION, task, git: { base, mergeBase }, criteria };
}

/** Decodes and parses a claims file. Throws SpecError for any problem. */
export function parseSpec(bytes: Uint8Array): ClaimsSpec {
  if (bytes.length > MAX_SPEC_BYTES) throw new SpecError([`claims file: larger than ${MAX_SPEC_BYTES} bytes`]);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new SpecError(["claims file: not valid UTF-8"]);
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    throw new SpecError([`claims file: not valid JSON (${(err as Error).message})`]);
  }
  return validateSpec(doc);
}
