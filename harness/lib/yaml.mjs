// A small YAML subset parser, enough for the repository profile and Markdown frontmatter.
// Supports: block mappings, block sequences (including `- key: v` items), flow maps and
// sequences, quoted and plain scalars, comments, null/bool/number. No anchors, no tags,
// no multi-line block scalars (`|`, `>`): those raise a clear error.

export class YamlError extends Error {}

export function parseYaml(text) {
  const lines = [];
  text.replace(/\r\n?/g, "\n").split("\n").forEach((raw, i) => {
    const stripped = stripComment(raw);
    if (stripped.trim() === "" || stripped.trim() === "---") return;
    const indent = stripped.match(/^ */)[0].length;
    if (/^\s*\t/.test(stripped)) throw new YamlError(`line ${i + 1}: tabs are not allowed`);
    lines.push({ indent, text: stripped.slice(indent).trimEnd(), no: i + 1 });
  });
  if (lines.length === 0) return null;
  const [value, next] = parseBlock(lines, 0, lines[0].indent);
  if (next < lines.length) throw new YamlError(`line ${lines[next].no}: unexpected indentation`);
  return value;
}

function stripComment(line) {
  let inS = false, inD = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "'" && !inD) inS = !inS;
    else if (c === '"' && !inS && line[i - 1] !== "\\") inD = !inD;
    else if (c === "#" && !inS && !inD && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

function parseBlock(lines, i, indent) {
  if (lines[i].text.startsWith("- ") || lines[i].text === "-") return parseSeq(lines, i, indent);
  return parseMap(lines, i, indent);
}

function parseSeq(lines, i, indent) {
  const out = [];
  while (i < lines.length && lines[i].indent === indent && (lines[i].text.startsWith("- ") || lines[i].text === "-")) {
    const rest = lines[i].text === "-" ? "" : lines[i].text.slice(2).trim();
    if (rest === "") {
      if (i + 1 < lines.length && lines[i + 1].indent > indent) {
        const [v, n] = parseBlock(lines, i + 1, lines[i + 1].indent);
        out.push(v);
        i = n;
      } else {
        out.push(null);
        i++;
      }
    } else if (isMapEntry(rest)) {
      // `- key: v` starts an inline mapping; continuation lines are indented past the dash.
      const childIndent = indent + 2;
      const synthetic = [{ indent: childIndent, text: rest, no: lines[i].no }];
      let j = i + 1;
      while (j < lines.length && lines[j].indent >= childIndent) synthetic.push(lines[j++]);
      const [v] = parseMap(synthetic, 0, childIndent);
      out.push(v);
      i = j;
    } else {
      out.push(parseScalar(rest, lines[i].no));
      i++;
    }
  }
  return [out, i];
}

function isMapEntry(text) {
  if (text.startsWith("{") || text.startsWith("[") || text.startsWith('"') || text.startsWith("'")) {
    // A quoted key is still a map entry.
    const m = text.match(/^("(?:[^"\\]|\\.)*"|'[^']*')\s*:(\s|$)/);
    return !!m;
  }
  return /^[^\s:][^:]*?:(\s|$)/.test(text);
}

function splitKey(text, no) {
  let key, rest;
  const q = text.match(/^("(?:[^"\\]|\\.)*"|'[^']*')\s*:(.*)$/);
  if (q) {
    key = parseScalar(q[1], no);
    rest = q[2];
  } else {
    const idx = text.search(/:(\s|$)/);
    if (idx < 0) throw new YamlError(`line ${no}: expected "key: value"`);
    key = text.slice(0, idx).trim();
    rest = text.slice(idx + 1);
  }
  return [String(key), rest.trim()];
}

function parseMap(lines, i, indent) {
  const out = {};
  while (i < lines.length && lines[i].indent === indent) {
    const line = lines[i];
    if (line.text.startsWith("- ")) throw new YamlError(`line ${line.no}: sequence item where a key was expected`);
    const [key, rest] = splitKey(line.text, line.no);
    if (Object.prototype.hasOwnProperty.call(out, key)) throw new YamlError(`line ${line.no}: duplicate key "${key}"`);
    if (rest === "") {
      if (i + 1 < lines.length && lines[i + 1].indent > indent) {
        const [v, n] = parseBlock(lines, i + 1, lines[i + 1].indent);
        out[key] = v;
        i = n;
      } else if (i + 1 < lines.length && lines[i + 1].indent === indent && lines[i + 1].text.startsWith("- ")) {
        // YAML allows a sequence at the same indent as its parent key.
        const [v, n] = parseSeq(lines, i + 1, indent);
        out[key] = v;
        i = n;
      } else {
        out[key] = null;
        i++;
      }
    } else {
      if (rest === "|" || rest === ">" || /^[|>][-+]?$/.test(rest)) {
        throw new YamlError(`line ${line.no}: block scalars are not supported; use a quoted string`);
      }
      out[key] = parseScalar(rest, line.no);
      i++;
    }
  }
  if (i < lines.length && lines[i].indent > indent) throw new YamlError(`line ${lines[i].no}: unexpected indentation`);
  return [out, i];
}

export function parseScalar(text, no = 0) {
  const t = text.trim();
  if (t.startsWith("{") || t.startsWith("[")) {
    const p = new FlowParser(t, no);
    const v = p.value();
    p.ws();
    if (p.i !== t.length) throw new YamlError(`line ${no}: trailing characters after flow value`);
    return v;
  }
  if (t.startsWith('"')) {
    if (!t.endsWith('"') || t.length < 2) throw new YamlError(`line ${no}: unterminated string`);
    return JSON.parse(t);
  }
  if (t.startsWith("'")) {
    if (!t.endsWith("'") || t.length < 2) throw new YamlError(`line ${no}: unterminated string`);
    return t.slice(1, -1).replace(/''/g, "'");
  }
  return plain(t);
}

function plain(t) {
  if (t === "" || t === "~" || t === "null" || t === "Null" || t === "NULL") return null;
  if (t === "true" || t === "True") return true;
  if (t === "false" || t === "False") return false;
  if (/^-?\d+$/.test(t)) return Number(t);
  if (/^-?\d+\.\d+$/.test(t)) return Number(t);
  return t;
}

class FlowParser {
  constructor(s, no) { this.s = s; this.i = 0; this.no = no; }
  err(m) { return new YamlError(`line ${this.no}: ${m}`); }
  ws() { while (this.i < this.s.length && /\s/.test(this.s[this.i])) this.i++; }
  value() {
    this.ws();
    const c = this.s[this.i];
    if (c === "{") return this.map();
    if (c === "[") return this.seq();
    if (c === '"') {
      const m = this.s.slice(this.i).match(/^"(?:[^"\\]|\\.)*"/);
      if (!m) throw this.err("unterminated string");
      this.i += m[0].length;
      return JSON.parse(m[0]);
    }
    if (c === "'") {
      const m = this.s.slice(this.i).match(/^'(?:[^']|'')*'/);
      if (!m) throw this.err("unterminated string");
      this.i += m[0].length;
      return m[0].slice(1, -1).replace(/''/g, "'");
    }
    let start = this.i;
    while (this.i < this.s.length && !",]}".includes(this.s[this.i])) {
      if (this.s[this.i] === ":" && /\s/.test(this.s[this.i + 1] || "")) break;
      this.i++;
    }
    return plain(this.s.slice(start, this.i).trim());
  }
  map() {
    this.i++;
    const out = {};
    this.ws();
    if (this.s[this.i] === "}") { this.i++; return out; }
    for (;;) {
      this.ws();
      const k = this.value();
      this.ws();
      if (this.s[this.i] !== ":") throw this.err("expected ':' in flow map");
      this.i++;
      this.ws();
      out[String(k)] = this.s[this.i] === "," || this.s[this.i] === "}" ? null : this.value();
      this.ws();
      if (this.s[this.i] === ",") { this.i++; continue; }
      if (this.s[this.i] === "}") { this.i++; return out; }
      throw this.err("expected ',' or '}' in flow map");
    }
  }
  seq() {
    this.i++;
    const out = [];
    this.ws();
    if (this.s[this.i] === "]") { this.i++; return out; }
    for (;;) {
      out.push(this.value());
      this.ws();
      if (this.s[this.i] === ",") { this.i++; continue; }
      if (this.s[this.i] === "]") { this.i++; return out; }
      throw this.err("expected ',' or ']' in flow sequence");
    }
  }
}
