import { parseXml, XmlError, type XmlElement, type XmlLimits, DEFAULT_XML_LIMITS } from "./xml.js";

export type TestStatus = "passed" | "failed" | "errored" | "skipped";

export interface TestCase {
  readonly name: string;
  readonly classname: string | null;
  readonly status: TestStatus;
  /** True when the test failed at least once and passed on a rerun (Maven Surefire style). */
  readonly flaky: boolean;
}

export interface JUnitReport {
  readonly cases: readonly TestCase[];
  /** Test cases without a usable `name` attribute; they are counted but cannot be matched. */
  readonly unnamedCases: number;
  /** True when a `<testsuite>`/`<testsuites>` element declares failures or errors in its attributes. */
  readonly declaresFailures: boolean;
}

export class JUnitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JUnitError";
  }
}

const FLAKY_ELEMENTS = new Set(["flakyFailure", "flakyError", "rerunFailure", "rerunError"]);

function positiveCount(value: string | undefined): boolean {
  if (value === undefined) return false;
  const trimmed = value.trim();
  return /^[0-9]+$/.test(trimmed) && Number(trimmed) > 0;
}

function caseStatus(testcase: XmlElement): { status: TestStatus; flaky: boolean } {
  let errored = false;
  let failed = false;
  let skipped = false;
  let flaky = false;
  for (const child of testcase.children) {
    switch (child.name) {
      case "error":
        errored = true;
        break;
      case "failure":
        failed = true;
        break;
      case "skipped":
        skipped = true;
        break;
      default:
        if (FLAKY_ELEMENTS.has(child.name)) flaky = true;
    }
  }
  // An error outranks a failure, which outranks a skip.
  const status: TestStatus = errored ? "errored" : failed ? "failed" : skipped ? "skipped" : "passed";
  return { status, flaky: flaky && status === "passed" };
}

/**
 * Extracts test cases from a JUnit XML report as written by Maven Surefire, Gradle, pytest,
 * jest-junit, Go's gotestsum and similar tools. The root must be `<testsuites>` or `<testsuite>`.
 * Only element names and attributes are read; failure messages and captured output are ignored.
 */
export function parseJUnit(bytes: Uint8Array, limits: XmlLimits = DEFAULT_XML_LIMITS): JUnitReport {
  let root: XmlElement;
  try {
    root = parseXml(bytes, limits);
  } catch (err) {
    if (err instanceof XmlError) throw new JUnitError(`not well-formed XML: ${err.message}`);
    throw err;
  }
  if (root.name !== "testsuites" && root.name !== "testsuite") {
    throw new JUnitError(`root element <${root.name}> is not <testsuites> or <testsuite>`);
  }
  const cases: TestCase[] = [];
  let unnamedCases = 0;
  let declaresFailures = false;
  const visit = (element: XmlElement): void => {
    if (element.name === "testsuite" || element.name === "testsuites") {
      if (positiveCount(element.attributes.get("failures")) || positiveCount(element.attributes.get("errors"))) {
        declaresFailures = true;
      }
    }
    for (const child of element.children) {
      if (child.name === "testcase") {
        const name = child.attributes.get("name");
        if (name === undefined || name.trim() === "") {
          unnamedCases++;
          continue;
        }
        const classname = child.attributes.get("classname");
        cases.push({ name, classname: classname === undefined || classname === "" ? null : classname, ...caseStatus(child) });
      } else if (child.name === "testsuite" || child.name === "testsuites") {
        visit(child);
      }
    }
  };
  visit(root);
  return { cases, unnamedCases, declaresFailures };
}
