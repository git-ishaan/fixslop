import type { Node, Statement } from "@babel/types";
import type { Detector, Finding, PyFile, SourceFile } from "../model.js";
import { lineIndexAt, ownLineComments, rawLines } from "../python.js";
import { lineText, replaceLines, standsAlone, touchesChanged, walk } from "../source.js";

/**
 * Comment words that carry no meaning of their own. A comment is "narrating" when every remaining word
 * is an identifier or an action of the next statement.
 */
const STOPWORDS = new Set(
  "a an the to of and or in on at for from with by into as is are be it its this that these those we our now then here new value values variable var function method result data".split(" "),
);

/** Words that explain intent. Any of them means the comment is kept. */
const WHY_WORDS = /\b(because|since|so that|otherwise|unless|until|why|note|hack|workaround|careful|important|warning|must|should|avoid|prevent|ensure|keep|required|todo|fixme|xxx|see|http|eslint|prettier|ts-|istanbul|c8|@\w+|=>|\?)/i;

/** Statement shapes → the verbs a narrating comment would use for them. */
function actionsOf(stmt: Node): string[] {
  const verbs: string[] = [];
  walk(stmt, (n) => {
    switch (n.type) {
      case "UpdateExpression":
        verbs.push(n.operator === "++" ? "increment" : "decrement", "increase", "decrease", "add", "subtract", "one", "by");
        break;
      case "AssignmentExpression":
        verbs.push("set", "assign", "update", "store", "save");
        if (n.operator === "+=") verbs.push("add", "increment", "increase", "append");
        if (n.operator === "-=") verbs.push("subtract", "decrement", "decrease");
        break;
      case "VariableDeclaration":
        verbs.push("declare", "define", "create", "initialize", "initialise", "init", "set", "get", "store", "assign");
        break;
      case "ReturnStatement":
        verbs.push("return", "returns");
        break;
      case "IfStatement":
      case "ConditionalExpression":
        verbs.push("check", "if", "whether", "when");
        break;
      case "ForStatement":
      case "ForOfStatement":
      case "ForInStatement":
      case "WhileStatement":
        verbs.push("loop", "iterate", "through", "over", "each", "every", "all", "for");
        break;
      case "NewExpression":
        verbs.push("create", "new", "instantiate", "construct");
        break;
      case "CallExpression":
        verbs.push("call", "invoke", "run");
        break;
      case "AwaitExpression":
        verbs.push("await", "wait");
        break;
      case "ThrowStatement":
        verbs.push("throw", "raise", "error");
        break;
      case "ImportDeclaration":
        verbs.push("import");
        break;
    }
  });
  return verbs;
}

/** Just the statement node itself (no children), so a loop contributes its verbs but not its body's. */
const shallow = (n: Node): Node => ({ type: n.type } as Node);

/** Identifier and literal words in a statement, split on camelCase, snake_case and dots. */
function wordsOf(stmt: Node, file: SourceFile): Set<string> {
  const words = new Set<string>();
  walk(stmt, (n) => {
    if (n.type === "Identifier" || n.type === "PrivateName" || n.type === "JSXIdentifier") {
      for (const w of splitWords(n.type === "PrivateName" ? n.id.name : n.name)) words.add(w);
    } else if (n.type === "StringLiteral") {
      for (const w of splitWords(n.value)) words.add(w);
    } else if (n.type === "MemberExpression" && n.property.type === "Identifier") {
      for (const w of splitWords(n.property.name)) words.add(w);
    }
  });
  // Keywords like "return", "await" and "throw" are matched through actionsOf; plain source text covers the rest.
  for (const w of splitWords(file.text.slice(stmt.start ?? 0, stmt.end ?? 0))) words.add(w);
  return words;
}

function splitWords(s: string): string[] {
  return s
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** Crude plural/verb-form folding so "items" matches "item" and "counts" matches "count". */
const stem = (w: string) => w.replace(/(ies)$/, "y").replace(/(es|s|ed|ing)$/, "");

/** True when the comment says nothing the next statement doesn't already say. */
function isNarrating(commentText: string, statement: Statement, file: SourceFile): boolean {
  const part = describablePart(statement);
  if (!part) return false;
  const text = commentText.trim();
  if (text.length === 0 || text.length > 80 || WHY_WORDS.test(text)) return false;
  const words = splitWords(text).filter((w) => !STOPWORDS.has(w));
  if (words.length === 0 || words.length > 6) return false;
  // When only the head is compared, the statement still contributes its own verbs ("loop over", "check if").
  const verbs = part === statement ? actionsOf(statement) : actionsOf(shallow(statement));
  const known = new Set([...wordsOf(part, file), ...verbs].map(stem));
  const identifierWords = new Set([...wordsOf(part, file)].map(stem));
  // Every word must be in the code, and at least one must be an actual identifier or literal word.
  return words.every((w) => known.has(stem(w))) && words.some((w) => identifierWords.has(stem(w)));
}

/**
 * The part of a statement a one-line comment can describe: the condition of an `if`, the head of a loop,
 * or a whole simple statement. Function and class declarations are never compared (a comment there is documentation).
 */
function describablePart(stmt: Node): Node | undefined {
  switch (stmt.type) {
    case "ExpressionStatement":
    case "ReturnStatement":
    case "ThrowStatement":
      return stmt;
    case "VariableDeclaration":
      return stmt.declarations.some((d) => d.init && (d.init.type === "ArrowFunctionExpression" || d.init.type === "FunctionExpression" || d.init.type === "ClassExpression")) ? undefined : stmt;
    case "IfStatement":
    case "WhileStatement":
      return stmt.test;
    case "ForOfStatement":
    case "ForInStatement":
      return stmt.loc && stmt.body.loc && stmt.body.loc.start.line === stmt.loc.start.line && stmt.body.type !== "BlockStatement" ? stmt : stmt.right;
    case "ForStatement":
      return stmt.test ?? undefined;
    default:
      return undefined;
  }
}

const LOOP_WORDS = ["loop", "iterate", "through", "over", "each", "every", "all", "for"];

/** Verbs a narrating comment would use for a Python statement, from its keywords and operators. */
function pythonActions(code: string): string[] {
  const verbs: string[] = [];
  const head = /^(\w+)/.exec(code)?.[1] ?? "";
  if (head === "return") verbs.push("return", "returns");
  if (head === "if" || head === "elif" || head === "while") verbs.push("check", "if", "whether", "when");
  if (head === "for" || head === "while") verbs.push(...LOOP_WORDS);
  if (head === "raise") verbs.push("throw", "raise", "error");
  if (head === "import" || head === "from") verbs.push("import");
  if (head === "del") verbs.push("delete", "remove");
  if (head === "await" || /\bawait\b/.test(code)) verbs.push("await", "wait");
  if (/(?<![=!<>])=(?!=)/.test(code)) verbs.push("set", "assign", "update", "store", "save", "declare", "define", "create", "initialize", "initialise", "init", "get");
  if (/\+=/.test(code)) verbs.push("add", "increment", "increase", "append", "one", "by");
  if (/-=/.test(code)) verbs.push("subtract", "decrement", "decrease", "one", "by");
  if (/\w\s*\(/.test(code)) verbs.push("call", "invoke", "run");
  return verbs;
}

/** True when a Python comment says nothing the next statement doesn't already say. */
function isNarratingPython(commentText: string, code: string, raw: string): boolean {
  if (/^(?:async\s+def|def|class)\b|^@/.test(code)) return false; // documentation
  if (/^(?:try|else|finally|with\b.*):$/.test(code)) return false;
  const text = commentText.trim();
  // `#:` is a Sphinx attribute doc comment; labels like "--python" or "setuptools < 60" carry information.
  if (text.length === 0 || text.length > 80 || WHY_WORDS.test(text) || !/^[A-Za-z]/.test(text) || /[<>=?!]/.test(text) || commentText.startsWith(":")) return false;
  const words = splitWords(text).filter((w) => !STOPWORDS.has(w));
  if (words.length === 0 || words.length > 6) return false;
  const identifierWords = new Set(splitWords(raw).map(stem));
  const known = new Set([...identifierWords, ...pythonActions(code).map(stem)]);
  return words.every((w) => known.has(stem(w))) && words.some((w) => identifierWords.has(stem(w)));
}

function narratingPython(file: PyFile): Finding[] {
  const findings: Finding[] = [];
  const own = ownLineComments(file);
  for (const c of own.values()) {
    if (!file.changed.has(c.line) || own.has(c.line - 1) || own.has(c.line + 1)) continue;
    const next = file.lines[lineIndexAt(file, c.line + 1)];
    if (!next) continue;
    const raw = rawLines(file, next.line, next.endLine).join("\n").replace(/#.*$/gm, "");
    if (!isNarratingPython(c.value, next.code, raw)) continue;
    findings.push({
      detector: "narrating-comment",
      file: file.path,
      line: c.line,
      endLine: c.line,
      message: `comment repeats the code: "${clip(c.value.trim())}"`,
      reason: "The next line already says this. Comments are most useful when they explain why.",
      kind: "safe",
      edit: replaceLines(file, c.line, c.line, []),
    });
  }
  return findings;
}

export const narratingComment: Detector = {
  id: "narrating-comment",
  description: "A comment that only repeats what the next line of code says",
  detect(file) {
    const findings: Finding[] = [];
    const statementsByLine = new Map<number, Statement>();
    walk(file.ast.program, (n) => {
      if (isStatementLike(n) && n.loc && !statementsByLine.has(n.loc.start.line)) statementsByLine.set(n.loc.start.line, n as Statement);
    });
    for (const c of file.ast.comments ?? []) {
      if (c.type !== "CommentLine" || !c.loc) continue;
      const line = c.loc.start.line;
      if (!touchesChanged(file, line, line) || !standsAlone(file, c.start ?? 0, c.end ?? 0)) continue;
      // Only single comment lines directly above a statement; multi-line comment blocks usually explain something.
      if (isCommentLine(file, line - 1) || isCommentLine(file, line + 1)) continue;
      const stmt = statementsByLine.get(line + 1);
      if (!stmt || !isNarrating(c.value, stmt, file)) continue;
      findings.push({
        detector: "narrating-comment",
        file: file.path,
        line,
        endLine: line,
        message: `comment repeats the code: "${clip(c.value.trim())}"`,
        reason: "The next line already says this. Comments are most useful when they explain why.",
        kind: "safe",
        edit: replaceLines(file, line, line, []),
      });
    }
    return findings;
  },
  python: narratingPython,
};

const isCommentLine = (file: SourceFile, line: number) => line >= 1 && /^\s*(\/\/|\/\*|\*)/.test(lineText(file, line));

function isStatementLike(n: Node): boolean {
  return n.type.endsWith("Statement") || n.type.endsWith("Declaration") || n.type === "ClassMethod" || n.type === "ClassProperty" || n.type === "ObjectProperty";
}

export const clip = (s: string, max = 60) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

