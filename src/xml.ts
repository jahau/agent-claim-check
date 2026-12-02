/**
 * A small, strict, non-validating XML parser for test-result files.
 *
 * Safety properties, by construction rather than by configuration:
 * - Document type declarations (`<!DOCTYPE ...>`) are rejected, so there are no external entities,
 *   no external DTDs, no parameter entities and no entity-expansion ("billion laughs") attacks.
 * - Only the five predefined entities and numeric character references are recognised.
 * - Nothing is fetched, included or executed; processing instructions are skipped.
 * - Input size, nesting depth, element count and attribute sizes are bounded.
 *
 * Text content is checked for well-formedness but not stored: callers only need element names and
 * attributes, and failure messages in test reports often contain secrets.
 */

export interface XmlElement {
  readonly name: string;
  readonly attributes: ReadonlyMap<string, string>;
  readonly children: XmlElement[];
}

export interface XmlLimits {
  maxBytes: number;
  maxDepth: number;
  maxElements: number;
  maxAttributeLength: number;
}

export const DEFAULT_XML_LIMITS: XmlLimits = {
  maxBytes: 32 * 1024 * 1024,
  maxDepth: 256,
  maxElements: 2_000_000,
  maxAttributeLength: 64 * 1024,
};

export class XmlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "XmlError";
  }
}

const PREDEFINED: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

function isNameStart(c: number): boolean {
  return (
    (c >= 0x41 && c <= 0x5a) || // A-Z
    (c >= 0x61 && c <= 0x7a) || // a-z
    c === 0x5f || // _
    c === 0x3a || // :
    c >= 0xc0
  );
}

function isNameChar(c: number): boolean {
  return isNameStart(c) || (c >= 0x30 && c <= 0x39) || c === 0x2d || c === 0x2e || c === 0xb7;
}

function isSpace(c: number): boolean {
  return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;
}

function isXmlChar(cp: number): boolean {
  return (
    cp === 0x09 ||
    cp === 0x0a ||
    cp === 0x0d ||
    (cp >= 0x20 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff)
  );
}

/** Decodes bytes as UTF-8, rejecting other encodings and invalid sequences. */
export function decodeXmlBytes(bytes: Uint8Array, limits: XmlLimits = DEFAULT_XML_LIMITS): string {
  if (bytes.length > limits.maxBytes) {
    throw new XmlError(`file is larger than ${limits.maxBytes} bytes`);
  }
  if (bytes.length >= 2 && ((bytes[0] === 0xfe && bytes[1] === 0xff) || (bytes[0] === 0xff && bytes[1] === 0xfe))) {
    throw new XmlError("UTF-16 encoded files are not supported; use UTF-8");
  }
  let start = 0;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) start = 3;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(start));
  } catch {
    throw new XmlError("file is not valid UTF-8");
  }
}

export function parseXml(bytes: Uint8Array, limits: XmlLimits = DEFAULT_XML_LIMITS): XmlElement {
  return new Parser(decodeXmlBytes(bytes, limits), limits).parseDocument();
}

class Parser {
  private pos = 0;
  private elements = 0;

  constructor(
    private readonly src: string,
    private readonly limits: XmlLimits,
  ) {}

  private fail(message: string): never {
    // Report a line number only: never echo document content, which may be sensitive.
    let line = 1;
    for (let i = 0; i < this.pos && i < this.src.length; i++) if (this.src.charCodeAt(i) === 0x0a) line++;
    throw new XmlError(`${message} (line ${line})`);
  }

  private startsWith(s: string): boolean {
    return this.src.startsWith(s, this.pos);
  }

  private skipSpace(): void {
    while (this.pos < this.src.length && isSpace(this.src.charCodeAt(this.pos))) this.pos++;
  }

  private readName(): string {
    const start = this.pos;
    if (this.pos >= this.src.length || !isNameStart(this.src.charCodeAt(this.pos))) this.fail("expected a name");
    this.pos++;
    while (this.pos < this.src.length && isNameChar(this.src.charCodeAt(this.pos))) this.pos++;
    return this.src.slice(start, this.pos);
  }

  private skipUntil(terminator: string, what: string): string {
    const end = this.src.indexOf(terminator, this.pos);
    if (end < 0) this.fail(`unterminated ${what}`);
    const content = this.src.slice(this.pos, end);
    this.checkChars(content);
    this.pos = end + terminator.length;
    return content;
  }

  private checkChars(text: string): void {
    for (const ch of text) {
      if (!isXmlChar(ch.codePointAt(0)!)) this.fail("character not allowed in XML");
    }
  }

  /** Validates character data and resolves references. Returns the decoded text. */
  private decodeText(raw: string): string {
    this.checkChars(raw);
    if (!raw.includes("&")) return raw;
    let out = "";
    let i = 0;
    while (i < raw.length) {
      const amp = raw.indexOf("&", i);
      if (amp < 0) {
        out += raw.slice(i);
        break;
      }
      out += raw.slice(i, amp);
      const semi = raw.indexOf(";", amp);
      if (semi < 0 || semi - amp > 12) this.fail("malformed entity or character reference");
      const ref = raw.slice(amp + 1, semi);
      if (ref.startsWith("#")) {
        const cp = /^#x[0-9a-fA-F]+$/.test(ref)
          ? Number.parseInt(ref.slice(2), 16)
          : /^#[0-9]+$/.test(ref)
            ? Number.parseInt(ref.slice(1), 10)
            : NaN;
        if (!Number.isFinite(cp) || !isXmlChar(cp)) this.fail("invalid character reference");
        out += String.fromCodePoint(cp);
      } else {
        const value = PREDEFINED[ref];
        if (value === undefined) this.fail("undefined entity (only the five predefined XML entities are supported)");
        out += value;
      }
      i = semi + 1;
    }
    return out;
  }

  /** Skips comments, processing instructions and whitespace outside the root element. */
  private skipMisc(): void {
    for (;;) {
      this.skipSpace();
      if (this.startsWith("<!--")) {
        this.pos += 4;
        const body = this.skipUntil("-->", "comment");
        if (body.includes("--")) this.fail("'--' is not allowed inside a comment");
      } else if (this.startsWith("<?")) {
        this.pos += 2;
        this.skipUntil("?>", "processing instruction");
      } else if (this.startsWith("<!")) {
        this.fail("document type declarations are not allowed (no DTDs or entity declarations)");
      } else {
        return;
      }
    }
  }

  parseDocument(): XmlElement {
    this.skipMisc();
    if (this.pos >= this.src.length) this.fail("document has no root element");
    if (!this.startsWith("<")) this.fail("text is not allowed before the root element");
    const root = this.parseElement(1);
    this.skipMisc();
    if (this.pos < this.src.length) this.fail("content is not allowed after the root element");
    return root;
  }

  private parseElement(depth: number): XmlElement {
    if (depth > this.limits.maxDepth) this.fail(`elements are nested more than ${this.limits.maxDepth} levels deep`);
    if (++this.elements > this.limits.maxElements) this.fail(`document has more than ${this.limits.maxElements} elements`);
    this.pos++; // '<'
    const name = this.readName();
    const attributes = new Map<string, string>();
    for (;;) {
      const before = this.pos;
      this.skipSpace();
      if (this.startsWith("/>")) {
        this.pos += 2;
        return { name, attributes, children: [] };
      }
      if (this.startsWith(">")) {
        this.pos++;
        break;
      }
      if (this.pos === before) this.fail("expected whitespace between attributes");
      const attrName = this.readName();
      this.skipSpace();
      if (!this.startsWith("=")) this.fail("expected '=' after attribute name");
      this.pos++;
      this.skipSpace();
      const quote = this.src[this.pos];
      if (quote !== '"' && quote !== "'") this.fail("attribute value must be quoted");
      this.pos++;
      const end = this.src.indexOf(quote, this.pos);
      if (end < 0) this.fail("unterminated attribute value");
      const raw = this.src.slice(this.pos, end);
      if (raw.length > this.limits.maxAttributeLength) this.fail("attribute value is too long");
      if (raw.includes("<")) this.fail("'<' is not allowed in attribute values");
      if (attributes.has(attrName)) this.fail("duplicate attribute");
      this.pos = end + 1;
      attributes.set(attrName, this.decodeText(raw));
    }
    const children: XmlElement[] = [];
    for (;;) {
      if (this.pos >= this.src.length) this.fail(`unclosed element <${name}>`);
      const lt = this.src.indexOf("<", this.pos);
      if (lt < 0) {
        this.pos = this.src.length;
        this.fail(`unclosed element <${name}>`);
      }
      if (lt > this.pos) {
        const text = this.src.slice(this.pos, lt);
        if (text.includes("]]>")) this.fail("']]>' is not allowed in text");
        this.decodeText(text);
        this.pos = lt;
      }
      if (this.startsWith("</")) {
        this.pos += 2;
        const closing = this.readName();
        this.skipSpace();
        if (!this.startsWith(">")) this.fail("expected '>' in end tag");
        this.pos++;
        if (closing !== name) this.fail(`end tag </${closing}> does not match <${name}>`);
        return { name, attributes, children };
      }
      if (this.startsWith("<!--")) {
        this.pos += 4;
        const body = this.skipUntil("-->", "comment");
        if (body.includes("--")) this.fail("'--' is not allowed inside a comment");
      } else if (this.startsWith("<![CDATA[")) {
        this.pos += 9;
        this.skipUntil("]]>", "CDATA section");
      } else if (this.startsWith("<?")) {
        this.pos += 2;
        this.skipUntil("?>", "processing instruction");
      } else if (this.startsWith("<!")) {
        this.fail("declarations are not allowed inside elements");
      } else {
        children.push(this.parseElement(depth + 1));
      }
    }
  }
}
