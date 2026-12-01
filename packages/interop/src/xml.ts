/**
 * Minimal, dependency-free XML reader/writer helpers. Sufficient for the
 * machine-written XML the DJ apps emit (rekordbox, Traktor NML, Apple plist):
 * elements, attributes, text, CDATA, comments, processing instructions and a
 * DOCTYPE without an internal subset that defines entities. Not validating.
 */

export interface XmlElement {
  name: string;
  attrs: Record<string, string>;
  children: XmlElement[];
  /** Concatenated character data directly inside this element. */
  text: string;
}

export class XmlParseError extends Error {
  constructor(message: string, offset: number) {
    super(`${message} (at offset ${offset})`);
    this.name = 'XmlParseError';
  }
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

export function decodeEntities(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]*);/g, (whole, ent: string) => {
    if (ent[0] === '#') {
      const code =
        ent[1] === 'x' || ent[1] === 'X' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return whole;
      return String.fromCodePoint(code);
    }
    const v = NAMED_ENTITIES[ent];
    return v ?? whole;
  });
}

/** Escape for both attribute values (double quoted) and text content. */
export function escapeXml(s: string): string {
  let out = '';
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    switch (ch) {
      case '&':
        out += '&amp;';
        break;
      case '<':
        out += '&lt;';
        break;
      case '>':
        out += '&gt;';
        break;
      case '"':
        out += '&quot;';
        break;
      case "'":
        out += '&apos;';
        break;
      default:
        // Control characters are illegal in XML 1.0 except tab/LF/CR; write
        // tab/LF/CR as char refs so attribute-value normalization keeps them.
        if (c === 0x09 || c === 0x0a || c === 0x0d) out += `&#${c};`;
        else if (c < 0x20 || c === 0xfffe || c === 0xffff) out += '';
        else out += ch;
    }
  }
  return out;
}

function isNameChar(c: number): boolean {
  // Anything that is not whitespace or a markup delimiter.
  return !(
    c === 0x20 ||
    c === 0x09 ||
    c === 0x0a ||
    c === 0x0d ||
    c === 0x3e /* > */ ||
    c === 0x2f /* / */ ||
    c === 0x3d /* = */ ||
    c === 0x3c /* < */ ||
    c === 0x22 ||
    c === 0x27 ||
    Number.isNaN(c)
  );
}

/** Parse a document and return its root element. */
export function parseXml(src: string): XmlElement {
  let i = 0;
  const n = src.length;
  if (src.charCodeAt(0) === 0xfeff) i = 1;
  const stack: XmlElement[] = [];
  let root: XmlElement | null = null;

  const skipWs = () => {
    while (i < n) {
      const c = src.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) i++;
      else break;
    }
  };

  while (i < n) {
    const lt = src.indexOf('<', i);
    if (lt < 0) {
      if (stack.length) stack[stack.length - 1]!.text += decodeEntities(src.slice(i));
      break;
    }
    if (lt > i && stack.length) stack[stack.length - 1]!.text += decodeEntities(src.slice(i, lt));
    i = lt;
    if (src.startsWith('<!--', i)) {
      const end = src.indexOf('-->', i + 4);
      if (end < 0) throw new XmlParseError('Unterminated comment', i);
      i = end + 3;
      continue;
    }
    if (src.startsWith('<![CDATA[', i)) {
      const end = src.indexOf(']]>', i + 9);
      if (end < 0) throw new XmlParseError('Unterminated CDATA', i);
      if (stack.length) stack[stack.length - 1]!.text += src.slice(i + 9, end);
      i = end + 3;
      continue;
    }
    if (src.startsWith('<?', i)) {
      const end = src.indexOf('?>', i + 2);
      if (end < 0) throw new XmlParseError('Unterminated processing instruction', i);
      i = end + 2;
      continue;
    }
    if (src.startsWith('<!', i)) {
      // DOCTYPE (possibly with an internal subset in brackets).
      let depth = 0;
      let j = i + 2;
      for (; j < n; j++) {
        const ch = src[j];
        if (ch === '[') depth++;
        else if (ch === ']') depth--;
        else if (ch === '>' && depth <= 0) break;
      }
      i = j + 1;
      continue;
    }
    if (src[i + 1] === '/') {
      const end = src.indexOf('>', i + 2);
      if (end < 0) throw new XmlParseError('Unterminated end tag', i);
      const name = src.slice(i + 2, end).trim();
      const top = stack.pop();
      if (!top || top.name !== name) {
        throw new XmlParseError(
          `Mismatched end tag </${name}>${top ? ` for <${top.name}>` : ''}`,
          i,
        );
      }
      i = end + 1;
      continue;
    }
    // Start tag.
    i++;
    const nameStart = i;
    while (i < n && isNameChar(src.charCodeAt(i))) i++;
    const name = src.slice(nameStart, i);
    if (!name) throw new XmlParseError('Empty element name', i);
    const el: XmlElement = { name, attrs: {}, children: [], text: '' };
    let selfClose = false;
    for (;;) {
      skipWs();
      if (i >= n) throw new XmlParseError(`Unterminated start tag <${name}>`, nameStart);
      const c = src[i];
      if (c === '>') {
        i++;
        break;
      }
      if (c === '/' && src[i + 1] === '>') {
        i += 2;
        selfClose = true;
        break;
      }
      const aStart = i;
      while (i < n && isNameChar(src.charCodeAt(i))) i++;
      const aName = src.slice(aStart, i);
      if (!aName) throw new XmlParseError(`Bad attribute in <${name}>`, i);
      skipWs();
      if (src[i] !== '=') throw new XmlParseError(`Expected = after attribute ${aName}`, i);
      i++;
      skipWs();
      const q = src[i];
      if (q !== '"' && q !== "'")
        throw new XmlParseError(`Expected quote for attribute ${aName}`, i);
      const vEnd = src.indexOf(q, i + 1);
      if (vEnd < 0) throw new XmlParseError(`Unterminated attribute ${aName}`, i);
      // Attribute-value normalization: literal whitespace chars become spaces.
      const raw = src.slice(i + 1, vEnd).replace(/[\t\n\r]/g, ' ');
      el.attrs[aName] = decodeEntities(raw);
      i = vEnd + 1;
    }
    if (stack.length) stack[stack.length - 1]!.children.push(el);
    else if (!root) root = el;
    else throw new XmlParseError('Multiple root elements', nameStart);
    if (!selfClose) stack.push(el);
  }
  if (stack.length)
    throw new XmlParseError(`Unclosed element <${stack[stack.length - 1]!.name}>`, n);
  if (!root) throw new XmlParseError('No root element', 0);
  return root;
}

export function child(el: XmlElement, name: string): XmlElement | undefined {
  return el.children.find((c) => c.name === name);
}

export function childrenNamed(el: XmlElement, name: string): XmlElement[] {
  return el.children.filter((c) => c.name === name);
}

/** Serialize attributes, skipping undefined values. */
export function attrs(pairs: Array<[string, string | number | undefined]>): string {
  let out = '';
  for (const [k, v] of pairs) {
    if (v === undefined) continue;
    out += ` ${k}="${escapeXml(String(v))}"`;
  }
  return out;
}
