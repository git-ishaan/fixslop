import type { BlockStatement, CatchClause, Node, Statement, TryStatement } from "@babel/types";
import type { Detector, Finding, SourceFile } from "../model.js";
import { indentOf, lineText, replaceLines, standsAlone, touchesChanged, walk } from "../source.js";

const LOG_METHODS = new Set(["log", "error", "warn", "info", "debug", "trace"]);

/** console.x(...) or logger.x(...) as a statement. */
function isLogStatement(s: Statement): boolean {
  if (s.type !== "ExpressionStatement" || s.expression.type !== "CallExpression") return false;
  const callee = s.expression.callee;
  return callee.type === "MemberExpression" && callee.property.type === "Identifier" && LOG_METHODS.has(callee.property.name) && callee.object.type === "Identifier" && /^(console|logger|log)$/i.test(callee.object.name);
}

/** Comments inside a block mean the author decided something on purpose. */
const hasComment = (block: BlockStatement) => (block.innerComments?.length ?? 0) > 0 || block.body.some((s) => (s.leadingComments?.length ?? 0) > 0 || (s.trailingComments?.length ?? 0) > 0);

/**
 * Replacement lines for a catch clause that rethrows, keeping the author's indentation.
 * A missing parameter becomes `error`.
 */
function rethrowLines(file: SourceFile, handler: CatchClause, keep: Statement[]): string[] | undefined {
  const first = handler.loc?.start.line ?? 0;
  const last = handler.loc?.end.line ?? 0;
  if (!standsAloneFromLine(file, handler)) return undefined;
  const lead = lineText(file, first);
  const prefix = lead.slice(0, lead.indexOf("catch"));
  const closing = indentOf(lineText(file, last));
  const name = handler.param?.type === "Identifier" ? handler.param.name : handler.param ? undefined : "error";
  if (name === undefined) return undefined; // destructured parameter: leave it to the human
  const inner = `${closing}  `;
  const kept = keep.map((s) => `${inner}${file.text.slice(s.start ?? 0, s.end ?? 0).trim()}`);
  return [`${prefix}catch (${name}) {`, ...kept, `${inner}throw ${name};`, `${closing}}`];
}

/** The catch clause starts a line (after `}` of the try block) and nothing follows it on its last line. */
function standsAloneFromLine(file: SourceFile, handler: CatchClause): boolean {
  const lead = lineText(file, handler.loc?.start.line ?? 0);
  const before = lead.slice(0, lead.indexOf("catch")).trim();
  const end = handler.end ?? 0;
  const lineEnd = file.lineStarts[handler.loc?.end.line ?? 0] ?? file.text.length;
  return (before === "" || before === "}") && file.text.slice(end, lineEnd).trim() === "";
}

export const swallowedError: Detector = {
  id: "swallowed-error",
  description: "A catch block that hides the error",
  detect(file) {
    const findings: Finding[] = [];
    walk(file.ast.program, (n) => {
      if (n.type !== "CatchClause" || !n.loc || !touchesChanged(file, n.loc.start.line, n.loc.end.line)) return;
      const body = n.body.body;
      if (hasComment(n.body)) return;
      const empty = body.length === 0;
      const onlyLogs = body.length > 0 && body.every(isLogStatement);
      if (!empty && !(onlyLogs && !file.isBoundary)) return;
      const lines = rethrowLines(file, n, body);
      const finding: Finding = {
        detector: "swallowed-error",
        file: file.path,
        line: n.loc.start.line,
        endLine: n.loc.end.line,
        message: empty ? "empty catch hides errors" : "catch only logs and carries on",
        reason: empty
          ? "Errors here disappear silently. Rethrow, handle them, or add a comment saying why ignoring is safe."
          : "Callers can't tell this failed. Rethrow after logging, or handle the error, unless continuing is intended.",
        kind: lines ? "suggestion" : "review",
      };
      if (lines) finding.edit = replaceLines(file, n.loc.start.line, n.loc.end.line, lines);
      findings.push(finding);
    });
    return findings;
  },
};

/** Names declared at the top level of a block with let/const/class/function/enum (they'd move scope if unwrapped). */
function blockScopedNames(block: BlockStatement): string[] | undefined {
  const names: string[] = [];
  for (const s of block.body) {
    if (s.type === "VariableDeclaration" && s.kind !== "var") {
      for (const d of s.declarations) {
        if (d.id.type !== "Identifier") return undefined; // destructuring: too many names to reason about safely
        names.push(d.id.name);
      }
    } else if ((s.type === "ClassDeclaration" || s.type === "FunctionDeclaration" || s.type === "TSEnumDeclaration") && s.id) {
      names.push(s.id.name);
    }
  }
  return names;
}

/**
 * Unwrapping moves the try block's declarations into the parent scope. That's only safe when no other code in
 * the parent block mentions those names (no collision, no shadowing of an outer variable used later).
 */
function namesStayPrivate(parent: Node, tryStmt: TryStatement, names: string[]): boolean {
  if (names.length === 0) return true;
  const wanted = new Set(names);
  let clash = false;
  const siblings = (parent as { body?: unknown }).body;
  const list = Array.isArray(siblings) ? (siblings as Node[]) : parent.type === "SwitchCase" ? parent.consequent : [];
  for (const s of list) {
    if (s === tryStmt) continue;
    walk(s, (n) => {
      if (n.type === "Identifier" && wanted.has(n.name)) clash = true;
    });
  }
  return !clash;
}

/** `try { x } catch (e) { throw e }` → `x`. Only when it's provably the same program. */
export const pointlessRethrow: Detector = {
  id: "pointless-rethrow",
  description: "A try/catch that only rethrows the same error",
  detect(file) {
    const findings: Finding[] = [];
    walk(file.ast.program, (n, ancestors) => {
      if (n.type !== "TryStatement" || !n.loc || !n.handler || n.finalizer) return;
      if (!touchesChanged(file, n.loc.start.line, n.loc.end.line)) return;
      if (!isPlainRethrow(n)) return;
      const parent = ancestors.at(-1);
      const unwrap = canUnwrap(file, n, parent);
      const finding: Finding = {
        detector: "pointless-rethrow",
        file: file.path,
        line: n.loc.start.line,
        endLine: n.loc.end.line,
        message: "try/catch only rethrows the same error",
        reason: "Catching and rethrowing unchanged does nothing. The try block's code can stand on its own.",
        kind: unwrap ? "safe" : "review",
      };
      if (unwrap) finding.edit = replaceLines(file, n.loc.start.line, n.loc.end.line, unwrap);
      findings.push(finding);
    });
    return findings;
  },
};

function isPlainRethrow(n: TryStatement): boolean {
  const h = n.handler;
  if (!h || h.param?.type !== "Identifier" || h.body.body.length !== 1 || hasComment(h.body)) return false;
  const only = h.body.body[0] as Statement;
  return only.type === "ThrowStatement" && only.argument.type === "Identifier" && only.argument.name === h.param.name;
}

/** The try block's statements, dedented one level, if removing the wrapper can't change scoping or layout. */
function canUnwrap(file: SourceFile, n: TryStatement, parent: Node | undefined): string[] | undefined {
  const block = n.block;
  if (block.body.length === 0 || hasComment(block) || hasComment(n.handler?.body as BlockStatement)) return undefined;
  if (!parent || !["BlockStatement", "Program", "SwitchCase", "StaticBlock"].includes(parent.type)) return undefined;
  const names = blockScopedNames(block);
  if (!names || !namesStayPrivate(parent, n, names)) return undefined;
  if (!standsAlone(file, n.start ?? 0, n.end ?? 0)) return undefined;
  // Re-indenting would change the contents of multi-line template strings and JSX text.
  let multilineText = false;
  walk(block, (c) => {
    if ((c.type === "TemplateLiteral" || c.type === "JSXText" || c.type === "StringLiteral") && c.loc && c.loc.start.line !== c.loc.end.line) multilineText = true;
  });
  if (multilineText) return undefined;
  const first = block.body[0] as Statement;
  const last = block.body.at(-1) as Statement;
  const from = first.loc?.start.line ?? 0;
  const to = last.loc?.end.line ?? 0;
  // The statements must sit on their own lines between `try {` and `}`.
  if (from <= (n.loc?.start.line ?? 0) || to >= (block.loc?.end.line ?? 0)) return undefined;
  const outer = indentOf(lineText(file, n.loc?.start.line ?? 0));
  const inner = indentOf(lineText(file, from));
  if (!inner.startsWith(outer) || inner.length <= outer.length) return undefined;
  const out: string[] = [];
  for (let l = from; l <= to; l++) {
    const text = lineText(file, l);
    out.push(text.startsWith(inner) ? outer + text.slice(inner.length) : text);
  }
  return out;
}
