import { lstat, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";

/** Maximum length of a path in a claims file. */
export const MAX_PATH_LENGTH = 1024;

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]|conin\$|conout\$)(\..*)?$/i;
// Characters that are invalid in Windows file names, plus ':' (drive letters, alternate data streams).
const FORBIDDEN_CHARS = /[<>:"|?*\\]/;
// C0 controls, DEL, C1 controls.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * Validates a project-relative path from a claims file and returns an error message, or null when
 * the path is acceptable. Paths use forward slashes, stay inside the project root lexically and are
 * portable across Windows, macOS and Linux. A trailing slash marks a directory and is accepted only
 * when `allowDirectory` is true.
 */
export function validateRelativePath(value: string, allowDirectory: boolean): string | null {
  if (value.length === 0) return "must not be empty";
  if (value.length > MAX_PATH_LENGTH) return `must be at most ${MAX_PATH_LENGTH} characters`;
  if (CONTROL_CHARS.test(value)) return "must not contain control characters";
  if (value.startsWith("/")) return "must be relative to the project root, not absolute";
  if (value.includes("\\")) return "must use forward slashes (/) as separators";
  if (/^[A-Za-z]:/.test(value)) return "must be relative to the project root, not absolute";
  const isDirectory = value.endsWith("/");
  if (isDirectory && !allowDirectory) return "must name a file, not a directory (remove the trailing /)";
  const segments = (isDirectory ? value.slice(0, -1) : value).split("/");
  for (const segment of segments) {
    if (segment === "") return "must not contain empty segments (//)";
    if (segment === "." || segment === "..") return "must not contain . or .. segments";
    if (FORBIDDEN_CHARS.test(segment)) return 'must not contain any of < > : " | ? * \\';
    if (segment.endsWith(".") || segment.endsWith(" ")) return "segments must not end with a dot or a space";
    if (WINDOWS_RESERVED.test(segment)) return `must not use the reserved device name "${segment}"`;
  }
  return null;
}

/** A resolved project root. `real` has symbolic links resolved and is used for containment checks. */
export interface ProjectRoot {
  readonly real: string;
}

export async function resolveProjectRoot(dir: string): Promise<ProjectRoot> {
  const real = await realpath(path.resolve(dir));
  const info = await stat(real);
  if (!info.isDirectory()) throw new Error("not a directory");
  return { real };
}

export type PathInspection =
  | { kind: "file" | "directory" | "other"; real: string; via: string | null }
  | { kind: "absent" }
  | { kind: "case-mismatch"; actual: string }
  | { kind: "outside" }
  | { kind: "error"; code: string };

function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function toPosix(rel: string): string {
  return rel.split(path.sep).join("/");
}

function errorCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" ? code : "UNKNOWN";
}

/**
 * Inspects a validated project-relative path without following symbolic links out of the root.
 *
 * Each segment is matched against the exact directory listing, so the result is the same on
 * case-sensitive and case-insensitive file systems: `src/Client.ts` does not match `src/client.ts`.
 * A symbolic link is followed only when its target stays inside the root. Errors are reported as
 * codes only; absolute paths never leave this function.
 */
export async function inspectPath(root: ProjectRoot, relPath: string): Promise<PathInspection> {
  const segments = relPath.replace(/\/$/, "").split("/");
  let current = root.real;
  let followedLink = false;
  const actualSegments: string[] = [];
  for (const segment of segments) {
    let entries: string[];
    try {
      entries = await readdir(current);
    } catch (err) {
      const code = errorCode(err);
      if (code === "ENOENT" || code === "ENOTDIR") return { kind: "absent" };
      return { kind: "error", code };
    }
    // Exact match first; then the same name in another Unicode normalization form (macOS may
    // store decomposed names), which is the same file name, not a near miss.
    const wanted = segment.normalize("NFC");
    const entry = entries.includes(segment) ? segment : entries.find((e) => e.normalize("NFC") === wanted);
    if (entry === undefined) {
      const folded = wanted.toLowerCase();
      const similar = entries.filter((e) => e.normalize("NFC").toLowerCase() === folded).sort();
      if (similar.length > 0) {
        return { kind: "case-mismatch", actual: [...actualSegments, similar[0]!.normalize("NFC")].join("/") };
      }
      return { kind: "absent" };
    }
    actualSegments.push(wanted);
    const next = path.join(current, entry);
    let info;
    try {
      info = await lstat(next);
    } catch (err) {
      const code = errorCode(err);
      if (code === "ENOENT" || code === "ENOTDIR") return { kind: "absent" };
      return { kind: "error", code };
    }
    if (info.isSymbolicLink()) {
      let target: string;
      try {
        target = await realpath(next);
      } catch (err) {
        const code = errorCode(err);
        if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") return { kind: "absent" };
        return { kind: "error", code };
      }
      if (!isInside(root.real, target)) return { kind: "outside" };
      followedLink = true;
      current = target;
    } else {
      current = next;
    }
  }
  let info;
  try {
    info = await stat(current);
  } catch (err) {
    const code = errorCode(err);
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "absent" };
    return { kind: "error", code };
  }
  const via = followedLink ? toPosix(path.relative(root.real, current)) : null;
  if (info.isFile()) return { kind: "file", real: current, via };
  if (info.isDirectory()) return { kind: "directory", real: current, via };
  return { kind: "other", real: current, via };
}
