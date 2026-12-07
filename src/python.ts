import type { PyComment, PyFile, PyLine } from "./model.js";
import { lineText } from "./source.js";

export const isPythonPath = (p: string) => p.endsWith(".py");

const STRING_PREFIXES = new Set(["r", "u", "b", "f", "t", "br", "rb", "fr", "rf", "tr", "rt"]);
const isIdStart = (c: string) => /[A-Za-z_\u0080-￿]/.test(c);
const isIdChar = (c: string | undefined) => c !== undefined && /[\w\u0080-￿]/.test(c);

/**
 * Splits Python source into logical lines and comments, with string contents masked out, so detectors can match
 * statements without being fooled by text inside strings. Returns undefined when a string or bracket never closes.
 * ponytail: a lexer, not a parser. Detectors only make line-level claims (a whole statement is `print(x)`, a block is
 * just `pass`); anything that needs real syntax trees for Python would need a parser dependency.
 */
export function tokenizePython(text: string): { comments: PyComment[]; lines: PyLine[] } | undefined {
  const comments: PyComment[] = [];
  const lines: PyLine[] = [];
  const n = text.length;
  let i = 0;
  let ln = 1;
  let physStart = 0;
  let physHasCode = false;
  let depth = 0;
  let cur: PyLine | undefined;

  const indentWidth = () => {
    let j = physStart;
    while (j < n && (text[j] === " " || text[j] === "\t" || text[j] === "\f")) j++;
    return j - physStart;
  };
  const begin = (): PyLine => {
    cur ??= { line: ln, endLine: ln, indent: indentWidth(), code: "", multilineString: false };
    cur.endLine = ln;
    physHasCode = true;
    return cur;
  };
  /** A newline inside a string or f-string expression: the statement goes on. */
  const innerNewline = () => {
    ln++;
    physStart = i;
    physHasCode = true;
    if (cur) cur.multilineString = true;
  };

  /** `i` is at the opening quote. Returns the masked literal, or undefined if it never closes. */
  function scanString(prefix: string): string | undefined {
    const q = text[i] as string;
    const triple = text.startsWith(q.repeat(3), i);
    const hasExpressions = /[ft]/.test(prefix);
    i += triple ? 3 : 1;
    let exprs = "";
    while (i < n) {
      const c = text[i];
      if (c === "\\") {
        i++;
        if (text[i] === "\r") i++;
        if (text[i] === "\n") {
          i++;
          innerNewline();
        } else i++;
        continue;
      }
      if (triple ? text.startsWith(q.repeat(3), i) : c === q) {
        i += triple ? 3 : 1;
        return hasExpressions ? `f"${exprs}"` : '""';
      }
      if (c === "\n") {
        if (!triple) return undefined;
        i++;
        innerNewline();
        continue;
      }
      if (hasExpressions && c === "{") {
        if (text[i + 1] === "{") {
          i += 2;
          continue;
        }
        i++;
        const e = scanExpression();
        if (e === undefined) return undefined;
        exprs += `{${e}}`;
        continue;
      }
      i++;
    }
    return undefined;
  }

  /** `i` is just after the `{` of an f-string expression. Returns its masked text. */
  function scanExpression(): string | undefined {
    let d = 0;
    let out = "";
    while (i < n) {
      const c = text[i] as string;
      if (c === "'" || c === '"') {
        const s = scanString("");
        if (s === undefined) return undefined;
        out += s;
        continue;
      }
      if (isIdStart(c)) {
        let j = i + 1;
        while (isIdChar(text[j])) j++;
        const word = text.slice(i, j);
        i = j;
        if ((text[j] === "'" || text[j] === '"') && STRING_PREFIXES.has(word.toLowerCase())) {
          const s = scanString(word.toLowerCase());
          if (s === undefined) return undefined;
          out += s;
        } else out += word;
        continue;
      }
      if (c === "{" || c === "(" || c === "[") d++;
      else if (c === "}" || c === ")" || c === "]") {
        if (d === 0) {
          i++;
          return c === "}" ? out : undefined;
        }
        d--;
      }
      if (c === "\n") {
        i++;
        innerNewline();
        out += " ";
        continue;
      }
      out += c;
      i++;
    }
    return undefined;
  }

  while (i < n) {
    const c = text[i] as string;
    if (c === "\n") {
      i++;
      if (cur && depth === 0) {
        lines.push(cur);
        cur = undefined;
      } else if (cur) cur.code += " ";
      ln++;
      physStart = i;
      physHasCode = false;
      continue;
    }
    if (c === "\r" || c === " " || c === "\t" || c === "\f") {
      if (cur && c !== "\r") cur.code += c;
      i++;
      continue;
    }
    if (c === "#") {
      let j = i;
      while (j < n && text[j] !== "\n") j++;
      comments.push({ line: ln, value: text.slice(i + 1, j).replace(/\r$/, ""), alone: !physHasCode });
      i = j;
      continue;
    }
    if (c === "\\" && (text[i + 1] === "\n" || (text[i + 1] === "\r" && text[i + 2] === "\n"))) {
      i += text[i + 1] === "\r" ? 3 : 2;
      if (cur) cur.code += " ";
      ln++;
      physStart = i;
      physHasCode = cur !== undefined;
      continue;
    }
    const line = begin();
    if (c === "'" || c === '"') {
      const s = scanString("");
      if (s === undefined) return undefined;
      line.code += s;
      line.endLine = ln;
      continue;
    }
    if (isIdStart(c)) {
      let j = i + 1;
      while (isIdChar(text[j])) j++;
      const word = text.slice(i, j);
      i = j;
      if ((text[j] === "'" || text[j] === '"') && STRING_PREFIXES.has(word.toLowerCase())) {
        const s = scanString(word.toLowerCase());
        if (s === undefined) return undefined;
        line.code += s;
        line.endLine = ln;
      } else line.code += word;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth = Math.max(0, depth - 1);
    line.code += c;
    i++;
  }
  if (cur) {
    if (depth > 0) return undefined;
    lines.push(cur);
  }
  for (const l of lines) l.code = l.code.trimEnd();
  return { comments, lines };
}

/** The argument text when `code` is exactly one call `name(...)` (with one of the given names), else undefined. */
export function callArgs(code: string, names: RegExp): string | undefined {
  const m = /^([\w.]+)\(/.exec(code);
  if (!m || !names.test(m[1] as string)) return undefined;
  let depth = 0;
  for (let k = m[0].length - 1; k < code.length; k++) {
    const c = code[k];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      depth--;
      if (depth === 0) return k === code.length - 1 ? code.slice(m[0].length, k) : undefined;
    }
  }
  return undefined;
}

/** The physical lines `from..to`, as they are in the file. */
export const rawLines = (file: PyFile, from: number, to: number) => Array.from({ length: to - from + 1 }, (_, k) => lineText(file, from + k));

/** True when a comment sits on any line in `from..to`. */
export const hasCommentIn = (file: PyFile, from: number, to: number) => file.comments.some((c) => c.line >= from && c.line <= to);

/** Index of the logical line that starts on `line`, or -1. */
export function lineIndexAt(file: PyFile, line: number): number {
  let lo = 0;
  let hi = file.lines.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const l = (file.lines[mid] as PyLine).line;
    if (l === line) return mid;
    if (l < line) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}

/**
 * True when deleting logical line `idx` leaves its block non-empty. Python needs at least one statement per block,
 * so a statement can only go when a sibling at the same indent sits right before or after it (or it's at module level).
 */
export function hasSibling(file: PyFile, idx: number): boolean {
  const me = file.lines[idx] as PyLine;
  if (me.indent === 0) return true;
  const prev = file.lines[idx - 1];
  const next = file.lines[idx + 1];
  return (prev !== undefined && prev.indent === me.indent && !prev.code.endsWith(":")) || (next !== undefined && next.indent === me.indent);
}

/** The logical lines of the block that opens with the compound statement at `idx` (its body), as indexes. */
export function blockBody(file: PyFile, idx: number): number[] {
  const head = file.lines[idx] as PyLine;
  const body: number[] = [];
  for (let j = idx + 1; j < file.lines.length; j++) {
    if ((file.lines[j] as PyLine).indent <= head.indent) break;
    body.push(j);
  }
  return body;
}

/** One indentation step in the file's own style: a tab, or the smallest indent used (default four spaces). */
export function indentUnit(file: PyFile): string {
  if (/^\t/m.test(file.text)) return "\t";
  const widths = file.lines.map((l) => l.indent).filter((w) => w > 0);
  return " ".repeat(widths.length > 0 ? Math.min(...widths) : 4);
}

/** Comments that are alone on their line, by line number. */
export const ownLineComments = (file: PyFile) => new Map(file.comments.filter((c) => c.alone).map((c) => [c.line, c]));

export function makePyFile(base: Omit<PyFile, "lang" | "comments" | "lines">): PyFile | undefined {
  const tokens = tokenizePython(base.text);
  return tokens ? { ...base, lang: "py", ...tokens } : undefined;
}
