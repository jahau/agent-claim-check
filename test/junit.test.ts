import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { JUnitError, parseJUnit } from "../src/junit.js";
import { parseXml, XmlError } from "../src/xml.js";
import { fixture } from "./helpers.js";

const xml = (s: string): Uint8Array => Buffer.from(s, "utf8");
const junit = (name: string) => parseJUnit(readFileSync(fixture("junit", name)));

describe("XML parser", () => {
  it("parses elements, attributes, references, comments, CDATA and processing instructions", () => {
    const root = parseXml(
      xml(`<?xml version="1.0"?><!-- c --><a x='1' y="&lt;&amp;&#65;&#x42;&quot;&apos;&gt;"><?pi data?><b/><![CDATA[<not-an-element>]]><c>t</c></a><!-- after -->`),
    );
    assert.equal(root.name, "a");
    assert.equal(root.attributes.get("x"), "1");
    assert.equal(root.attributes.get("y"), `<&AB"'>`);
    assert.deepEqual(
      root.children.map((c) => c.name),
      ["b", "c"],
    );
  });

  for (const [name, input, message] of [
    ["DOCTYPE with internal subset", `<!DOCTYPE a [<!ENTITY e "x">]><a/>`, /document type declarations are not allowed/],
    ["DOCTYPE without subset", `<!DOCTYPE a><a/>`, /document type declarations are not allowed/],
    ["unknown entity", `<a b="&nbsp;"/>`, /undefined entity/],
    ["unterminated reference", `<a>&amp</a>`, /malformed entity/],
    ["character reference to a control character", `<a>&#x1b;</a>`, /invalid character reference/],
    ["character reference out of range", `<a>&#x110000;</a>`, /invalid character reference/],
    ["raw control character", `<a>\u0001</a>`, /character not allowed/],
    ["mismatched end tag", `<a><b></a></b>`, /does not match/],
    ["unclosed root", `<a><b/>`, /unclosed element <a>/],
    ["two roots", `<a/><b/>`, /after the root element/],
    ["text before root", `x<a/>`, /before the root element/],
    ["text after root", `<a/>x`, /after the root element/],
    ["no root", `<?xml version="1.0"?>`, /no root element/],
    ["duplicate attribute", `<a x="1" x="2"/>`, /duplicate attribute/],
    ["unquoted attribute", `<a x=1/>`, /must be quoted/],
    ["'<' in attribute", `<a x="<"/>`, /not allowed in attribute/],
    ["missing space between attributes", `<a x="1"y="2"/>`, /whitespace between attributes/],
    ["double hyphen in comment", `<a><!-- x -- y --></a>`, /not allowed inside a comment/],
    ["']]>' in text", `<a>]]></a>`, /not allowed in text/],
    ["declaration inside element", `<a><!ENTITY x "y"></a>`, /declarations are not allowed/],
  ] as const) {
    it(`rejects ${name}`, () => {
      assert.throws(() => parseXml(xml(input)), (err: unknown) => err instanceof XmlError && message.test(err.message));
    });
  }

  it("reports line numbers without echoing content", () => {
    assert.throws(
      () => parseXml(xml(`<a>\n<b secret="hunter2">\n</a>`)),
      (err: unknown) => err instanceof XmlError && /line 3/.test(err.message) && !err.message.includes("hunter2"),
    );
  });

  it("enforces size, depth and element limits", () => {
    const limits = { maxBytes: 100, maxDepth: 3, maxElements: 5, maxAttributeLength: 10 };
    assert.throws(() => parseXml(xml(`<a>${" ".repeat(200)}</a>`), limits), /larger than 100 bytes/);
    assert.throws(() => parseXml(xml(`<a><b><c><d/></c></b></a>`), limits), /nested more than 3/);
    assert.throws(() => parseXml(xml(`<a><b/><b/><b/><b/><b/></a>`), limits), /more than 5 elements/);
    assert.throws(() => parseXml(xml(`<a x="12345678901"/>`), limits), /attribute value is too long/);
    assert.doesNotThrow(() => parseXml(xml(`<a><b><c/></b></a>`), limits));
  });

  it("handles deep nesting at the default limit without overflowing the stack", () => {
    const depth = 256;
    assert.doesNotThrow(() => parseXml(xml("<a>".repeat(depth) + "</a>".repeat(depth))));
    assert.throws(() => parseXml(xml("<a>".repeat(depth + 1) + "</a>".repeat(depth + 1))), /nested more than 256/);
  });

  it("accepts a UTF-8 byte order mark and rejects UTF-16 and invalid UTF-8", () => {
    assert.equal(parseXml(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), xml("<a/>")])).name, "a");
    assert.throws(() => parseXml(readFileSync(fixture("junit", "utf16.xml"))), /UTF-16/);
    assert.throws(() => parseXml(readFileSync(fixture("junit", "invalid-utf8.xml"))), /not valid UTF-8/);
  });
});

describe("JUnit reports", () => {
  it("reads Maven Surefire results including errors, skips and flaky reruns", () => {
    const report = junit("surefire.xml");
    const byName = Object.fromEntries(report.cases.map((c) => [c.name, c]));
    assert.equal(byName.allowsBurst?.status, "passed");
    assert.equal(byName.rejectsEleventh?.status, "failed");
    assert.equal(byName.refills?.status, "passed");
    assert.equal(byName.refills?.flaky, true);
    assert.equal(byName.concurrent?.status, "skipped");
    assert.equal(byName.loadsConfig?.status, "errored");
    assert.equal(byName.allowsBurst?.classname, "com.example.RateLimiterTest");
    assert.equal(report.declaresFailures, true);
  });

  it("does not keep failure messages or captured output", () => {
    const report = junit("surefire.xml");
    assert.ok(!JSON.stringify(report).includes("supersecret123"));
  });

  it("reads pytest results with character references", () => {
    const report = junit("pytest.xml");
    assert.equal(report.cases.length, 3);
    assert.ok(report.cases.every((c) => c.status === "passed"));
    const umlaut = String.fromCodePoint(0xe4);
    assert.ok(report.cases.some((c) => c.name === `test_city_${umlaut}${umlaut}`));
    assert.equal(report.declaresFailures, false);
  });

  it("reads nested jest-junit suites", () => {
    const report = junit("jest-nested.xml");
    assert.deepEqual(
      report.cases.map((c) => c.name),
      ["client returns data", "client retries once", "server starts"],
    );
  });

  it("flags suites that declare failures they do not list", () => {
    const report = junit("declared-failures.xml");
    assert.equal(report.declaresFailures, true);
    assert.ok(report.cases.every((c) => c.status === "passed"));
  });

  it("counts test cases without a name", () => {
    const report = junit("unnamed.xml");
    assert.equal(report.unnamedCases, 1);
    assert.equal(report.cases.length, 1);
  });

  it("accepts a byte order mark and CRLF line endings", () => {
    assert.equal(junit("bom-crlf.xml").cases[0]?.name, "with BOM and CRLF");
  });

  for (const [file, message] of [
    ["xxe.xml", /document type declarations are not allowed/],
    ["billion-laughs.xml", /document type declarations are not allowed/],
    ["external-dtd.xml", /document type declarations are not allowed/],
    ["unknown-entity.xml", /undefined entity/],
    ["unclosed.xml", /unclosed element/],
    ["mismatched.xml", /does not match/],
    ["not-junit.xml", /root element <html> is not <testsuites> or <testsuite>/],
    ["empty.xml", /no root element/],
    ["utf16.xml", /UTF-16/],
    ["invalid-utf8.xml", /not valid UTF-8/],
  ] as const) {
    it(`rejects ${file}`, () => {
      assert.throws(() => junit(file), (err: unknown) => err instanceof JUnitError && message.test(err.message));
    });
  }
});
