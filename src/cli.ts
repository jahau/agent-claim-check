#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { evaluate, reportPaths } from "./evaluate.js";
import { inspectGit, validateBaseRef } from "./git.js";
import { resolveProjectRoot } from "./paths.js";
import { thresholdReached, toJson, toText, type FailOn } from "./report.js";
import { MAX_SPEC_BYTES, parseSpec, SpecError } from "./spec.js";
import { VERSION } from "./version.js";

export const EXIT_OK = 0;
export const EXIT_THRESHOLD = 1;
export const EXIT_ERROR = 2;

const USAGE = `agent-claim-check ${VERSION}
Checks coding-task acceptance criteria against observable evidence. Read-only; never runs
commands from the claims file, never runs tests and never sends anything over the network.

Usage:
  agent-claim-check check <claims.json> [options]
  agent-claim-check schema <claims|report>
  agent-claim-check --help | --version

Options for check:
  --root <dir>              Project root that criteria paths are relative to (default: current directory)
  --base <ref>              Compare the working tree with this commit, branch or tag (default: HEAD,
                            or git.base in the claims file)
  --merge-base              Compare with the merge base of HEAD and --base instead of --base itself
  --format <text|json>      Report format (default: text)
  --fail-on <missing|unverified>
                            Exit with code 1 when any criterion is missing (or missing or unverified)

Exit codes: 0 report written, threshold not reached; 1 threshold reached; 2 usage or input error.
`;

export interface Io {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  cwd: string;
}

interface CheckArgs {
  claims: string;
  root: string | null;
  base: string | null;
  mergeBase: boolean;
  format: "text" | "json";
  failOn: FailOn | null;
}

class UsageError extends Error {}

function parseCheckArgs(args: readonly string[]): CheckArgs {
  const out: CheckArgs = { claims: "", root: null, base: null, mergeBase: false, format: "text", failOn: null };
  const positional: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    const inline = eq > 0 ? arg.slice(eq + 1) : null;
    const value = (): string => {
      if (inline !== null) return inline;
      const next = args[++i];
      if (next === undefined) throw new UsageError(`${flag} needs a value`);
      return next;
    };
    if (flag.startsWith("--") && flag !== "--") {
      if (seen.has(flag)) throw new UsageError(`${flag} was given more than once`);
      seen.add(flag);
    }
    switch (flag) {
      case "--root":
        out.root = value();
        break;
      case "--base":
        out.base = value();
        break;
      case "--merge-base":
        if (inline !== null) throw new UsageError("--merge-base takes no value");
        out.mergeBase = true;
        break;
      case "--format": {
        const v = value();
        if (v !== "text" && v !== "json") throw new UsageError("--format must be text or json");
        out.format = v;
        break;
      }
      case "--fail-on": {
        const v = value();
        if (v !== "missing" && v !== "unverified") throw new UsageError("--fail-on must be missing or unverified");
        out.failOn = v;
        break;
      }
      case "--":
        positional.push(...args.slice(i + 1));
        i = args.length;
        break;
      default:
        if (arg.startsWith("-") && arg !== "-") throw new UsageError(`unknown option ${arg}`);
        positional.push(arg);
    }
  }
  if (positional.length !== 1) throw new UsageError("check needs exactly one claims file");
  out.claims = positional[0]!;
  return out;
}

async function runCheck(args: CheckArgs, io: Io): Promise<number> {
  let bytes: Buffer;
  try {
    const handle = await open(args.claims, "r");
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new SpecError(["claims file: not a regular file"]);
      if (info.size > MAX_SPEC_BYTES) throw new SpecError([`claims file: larger than ${MAX_SPEC_BYTES} bytes`]);
      bytes = await handle.readFile();
    } finally {
      await handle.close();
    }
  } catch (err) {
    if (err instanceof SpecError) throw err;
    const code = (err as NodeJS.ErrnoException).code ?? "UNKNOWN";
    throw new SpecError([`claims file ${JSON.stringify(args.claims)}: could not be read (${code})`]);
  }
  const spec = parseSpec(bytes);

  let root;
  try {
    root = await resolveProjectRoot(args.root ?? io.cwd);
  } catch {
    throw new UsageError(`project root ${JSON.stringify(args.root ?? ".")} is not an accessible directory`);
  }

  const base = args.base ?? spec.git.base;
  const mergeBase = args.mergeBase || spec.git.mergeBase;
  if (args.base !== null) {
    const error = validateBaseRef(args.base);
    if (error !== null) throw new UsageError(`--base ${error}`);
  }
  if (mergeBase && base === null) throw new UsageError("--merge-base needs --base (or git.base in the claims file)");

  const git = await inspectGit(root.real, { base: base ?? undefined, mergeBase, trackedQuery: reportPaths(spec) });
  const results = await evaluate(spec, root, git);
  const report = { spec, git, results, failOn: args.failOn };
  io.stdout(args.format === "json" ? toJson(report) : toText(report));
  return thresholdReached(results, args.failOn) ? EXIT_THRESHOLD : EXIT_OK;
}

async function runSchema(args: readonly string[], io: Io): Promise<number> {
  const which = args[0];
  if (args.length !== 1 || (which !== "claims" && which !== "report")) throw new UsageError("schema needs one argument: claims or report");
  const file = which === "claims" ? "claims-1.0.schema.json" : "report-1.0.schema.json";
  // dist/cli.js in the package; build-test/src/cli.js when running the tests.
  for (const rel of [`../schemas/${file}`, `../../schemas/${file}`]) {
    try {
      io.stdout(await readFile(new URL(rel, import.meta.url), "utf8"));
      return EXIT_OK;
    } catch {
      // try the next location
    }
  }
  throw new Error("bundled schema not found");
}

export async function main(argv: readonly string[], io: Io): Promise<number> {
  try {
    const [command, ...rest] = argv;
    switch (command) {
      case "check":
        return await runCheck(parseCheckArgs(rest), io);
      case "schema":
        return await runSchema(rest, io);
      case "--version":
      case "-V":
        io.stdout(`${VERSION}\n`);
        return EXIT_OK;
      case "--help":
      case "-h":
      case "help":
        io.stdout(USAGE);
        return EXIT_OK;
      case undefined:
        io.stderr(USAGE);
        return EXIT_ERROR;
      default:
        throw new UsageError(`unknown command ${JSON.stringify(command)}`);
    }
  } catch (err) {
    if (err instanceof SpecError) {
      io.stderr(`agent-claim-check: invalid claims file:\n${err.problems.map((p) => `  - ${p}`).join("\n")}\n`);
      return EXIT_ERROR;
    }
    if (err instanceof UsageError) {
      io.stderr(`agent-claim-check: ${err.message}\nRun "agent-claim-check --help" for usage.\n`);
      return EXIT_ERROR;
    }
    io.stderr(`agent-claim-check: unexpected error: ${(err as Error).name}\n`);
    return EXIT_ERROR;
  }
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  const io: Io = {
    stdout: (t) => process.stdout.write(t),
    stderr: (t) => process.stderr.write(t),
    cwd: process.cwd(),
  };
  main(process.argv.slice(2), io).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      process.exitCode = EXIT_ERROR;
    },
  );
}
