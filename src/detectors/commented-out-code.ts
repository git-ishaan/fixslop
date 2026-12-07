import type { Detector, Finding, PyFile, SourceFile } from "../model.js";
import { tokenizePython } from "../python.js";
import { lineText, parseSource, replaceLines, standsAlone, touchesChanged } from "../source.js";

/** Tool directives and pragmas look like code to a parser but must stay. */
const DIRECTIVE = /^\s*(?:@ts-|eslint|prettier|istanbul|c8\b|biome|jshint|jscs|global\s|webpack|vite-ignore|fixslop|#|type:|noqa|pylint:|pyright:|mypy:|fmt:|isort:|ruff:|pragma|-\*-|!|coding[:=])/i;
/** Prose that happens to parse: "e.g. foo()" is a member call to a parser. */
const PROSE = /\b(?:e\.g|i\.e|etc|vs)\./i;

function finding(file: { path: string }, from: number, to: number, edit: Finding["edit"]): Finding {
  return {
    detector: "commented-out-code",
    file: file.path,
    line: from,
    endLine: to,
    message: from === to ? "commented-out code" : `commented-out code (${to - from + 1} lines)`,
    reason: "Old code kept in a comment goes stale. Delete it: version control keeps the history.",
    kind: "safe",
    ...(edit ? { edit } : {}),
  };
}

type Run = { from: number; to: number; lines: string[] };

const JS_KEYWORDS = new Set(
  "const let var return if else new typeof await export import from function class async throw case of in instanceof void delete yield default extends static get set as type interface enum declare readonly public private protected abstract implements namespace keyof satisfies".split(" "),
);

/** Two plain words side by side ("load the config") mean prose; code puts a keyword or punctuation between names. */
function isProse(line: string, keywords: Set<string>): boolean {
  if (DIRECTIVE.test(line) || PROSE.test(line)) return true;
  const masked = line.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""');
  for (const m of masked.matchAll(/\b([A-Za-z_$][\w$]*)\s+(?=([A-Za-z_$][\w$]*)\b)/g)) {
    if (!keywords.has(m[1] as string) && !keywords.has(m[2] as string)) return true;
  }
  return false;
}

/**
 * Runs of code-looking comment lines inside blocks of consecutive comments. A run is dropped when it's an example in
 * the middle of an explanation (prose above and below it), or when the prose line above it is an unfinished
 * sentence ("…so this can never" / "raise Conflict."), which means the run is that sentence's second half.
 */
function runs(comments: { line: number; text: string }[], keywords: Set<string>): Run[] {
  const blocks: { line: number; text: string }[][] = [];
  for (const c of comments) {
    const last = blocks.at(-1);
    if (last && (last.at(-1) as { line: number }).line === c.line - 1) last.push(c);
    else blocks.push([c]);
  }
  const out: Run[] = [];
  for (const block of blocks) {
    const kinds = block.map((c) => (c.text.trim() === "" ? "empty" : isProse(c.text, keywords) ? "prose" : "code"));
    let k = 0;
    while (k < block.length) {
      if (kinds[k] !== "code") {
        k++;
        continue;
      }
      let end = k;
      while (end + 1 < block.length && kinds[end + 1] !== "prose") end++;
      while (kinds[end] === "empty") end--;
      const above = kinds.slice(0, k).lastIndexOf("prose");
      const below = kinds.indexOf("prose", end + 1);
      const unfinished = above >= 0 && !/[.:!?;)]\s*$/.test((block[above] as { text: string }).text);
      if (!(above >= 0 && below >= 0) && !unfinished) {
        out.push({ from: (block[k] as { line: number }).line, to: (block[end] as { line: number }).line, lines: block.slice(k, end + 1).map((c) => c.text) });
      }
      k = end + 1;
    }
  }
  return out;
}

/** Line-comment runs, and each non-JSDoc block comment as one unit. Every comment must stand alone on its lines. */
function groupsJs(file: SourceFile): Run[] {
  const lineComments: { line: number; text: string }[] = [];
  const blocks: Run[] = [];
  for (const c of file.ast.comments ?? []) {
    if (!c.loc || !standsAlone(file, c.start ?? 0, c.end ?? 0)) continue;
    if (c.type === "CommentLine") lineComments.push({ line: c.loc.start.line, text: c.value });
    else if (!c.value.startsWith("*")) blocks.push({ from: c.loc.start.line, to: c.loc.end.line, lines: c.value.replace(/^\s*\*(?!\/)/gm, "").split("\n") }); // `/**` is JSDoc
  }
  return [...runs(lineComments, JS_KEYWORDS), ...blocks];
}

function looksLikeJs(file: SourceFile, text: string): boolean {
  if (!/[;(){}=]/.test(text) || PROSE.test(text) || text.split("\n").some((l) => DIRECTIVE.test(l))) return false;
  const ast = parseSource(file.path, text);
  // errorRecovery keeps going past syntax errors and lists them; any error means it isn't code.
  if (!ast || ((ast as { errors?: unknown[] }).errors?.length ?? 0) > 0 || ast.program.body.length === 0) return false;
  // Labels ("Example: foo()") and lone names or literals are prose far more often than code.
  return ast.program.body.every(
    (s) => s.type !== "LabeledStatement" && !(s.type === "ExpressionStatement" && ["Identifier", "StringLiteral", "NumericLiteral", "BinaryExpression"].includes(s.expression.type)),
  );
}

const PY_KEYWORDS = new Set(
  "and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield None True False".split(" "),
);

const PY_STATEMENT = [
  /^(?:async\s+)?def\s+\w+\s*\(.*\)\s*(?:->.*)?:$/,
  /^class\s+\w+(?:\(.*\))?:$/,
  /^(?:if|elif|while|with|for|except)\b.*:$/,
  /^(?:else|try|finally):$/,
  /^(?:return|yield|raise|del|assert|global|nonlocal)\b/,
  /^import\s+[\w.]+(?:\s+as\s+\w+)?(?:\s*,\s*[\w.]+(?:\s+as\s+\w+)?)*$/,
  /^from\s+[\w.]+\s+import\s+/,
  /^(?:pass|break|continue)$/,
  /^@[\w.]+(?:\(.*\))?$/,
  /^[\w.[\]"', ]+?\s*(?::\s*[\w.[\], ]+?\s*)?(?:[-+*/%|&^]|\/\/|\*\*)?=(?!=)\s*\S/,
  /^(?:await\s+)?[\w.]+\(.*\)$/,
];

/** Every logical line is a recognizable statement, and no two plain words sit side by side (that's prose). */
function looksLikePython(text: string): boolean {
  if (PROSE.test(text) || text.split("\n").some((l) => DIRECTIVE.test(l))) return false;
  if (!/[(=:[]|^\s*(?:import|from|return|raise|del)\b/m.test(text)) return false;
  const tokens = tokenizePython(text);
  if (!tokens || tokens.lines.length === 0 || tokens.comments.length > 0) return false;
  return tokens.lines.every((l) => {
    if (/(?<!\.\.)\.$/.test(l.code) || !PY_STATEMENT.some((re) => re.test(l.code))) return false;
    const words = [...l.code.matchAll(/([A-Za-z_]\w*)\s+(?=([A-Za-z_]\w*))/g)];
    return words.every((w) => PY_KEYWORDS.has(w[1] as string) || PY_KEYWORDS.has(w[2] as string));
  });
}

/** Removes the common leading whitespace of the lines, so indented code inside comments tokenizes. */
function dedent(lines: string[]): string {
  const widths = lines.filter((l) => l.trim() !== "").map((l) => /^\s*/.exec(l)?.[0].length ?? 0);
  const cut = widths.length > 0 ? Math.min(...widths) : 0;
  return lines.map((l) => l.slice(cut)).join("\n");
}

export const commentedOutCode: Detector = {
  id: "commented-out-code",
  description: "Code left in a comment instead of deleted",
  detect(file) {
    return groupsJs(file)
      .filter((g) => touchesChanged(file, g.from, g.to) && looksLikeJs(file, g.lines.join("\n")))
      .map((g) => finding(file, g.from, g.to, replaceLines(file, g.from, g.to, [])));
  },
  python(file: PyFile) {
    const findings: Finding[] = [];
    const own = file.comments.filter((c) => c.alone && !(c.line <= 2 && /^!|coding[:=]/.test(c.value)));
    const groups = runs(own.map((c) => ({ line: c.line, text: c.value })), PY_KEYWORDS);
    for (const g of groups) {
      if (!touchesChanged(file, g.from, g.to) || !looksLikePython(dedent(g.lines))) continue;
      // A comment line that isn't really alone (inside a string) can't be removed line by line.
      if (Array.from({ length: g.to - g.from + 1 }, (_, k) => lineText(file, g.from + k)).some((l) => !/^\s*#/.test(l))) continue;
      findings.push(finding(file, g.from, g.to, replaceLines(file, g.from, g.to, [])));
    }
    return findings;
  },
};
