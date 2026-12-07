import type { Expression, Node, Statement } from "@babel/types";
import type { Detector, Finding, PyFile, SourceFile } from "../model.js";
import { callArgs, hasSibling } from "../python.js";
import { indentOf, lineText, replaceLines, standsAlone, touchesChanged, walk } from "../source.js";

/** console methods used for temporary debugging. console.error/warn are usually intentional and are left alone. */
export const DEBUG_METHODS = new Set(["log", "debug", "trace", "dir", "dirxml", "table", "count", "time", "timeEnd", "timeLog"]);

/**
 * Arguments whose evaluation can't have side effects, so deleting the call can't change behavior.
 * Calls, assignments, updates, `new`, `await`, getters on unknown objects via computed access with calls, etc. are not pure.
 */
function isPure(e: Node): boolean {
  switch (e.type) {
    case "StringLiteral":
    case "NumericLiteral":
    case "BooleanLiteral":
    case "NullLiteral":
    case "BigIntLiteral":
    case "RegExpLiteral":
    case "Identifier":
    case "ThisExpression":
      return true;
    case "TemplateLiteral":
      return e.expressions.every(isPure);
    case "MemberExpression":
      return isPure(e.object) && (!e.computed || isPure(e.property));
    case "OptionalMemberExpression":
      return isPure(e.object) && (!e.computed || isPure(e.property));
    case "ArrayExpression":
      return e.elements.every((el) => el === null || (el.type !== "SpreadElement" && isPure(el)));
    case "ObjectExpression":
      return e.properties.every((p) => p.type === "ObjectProperty" && !p.computed && isPure(p.value));
    case "BinaryExpression":
      return e.operator !== "in" && e.operator !== "instanceof" && isPure(e.left) && isPure(e.right);
    case "LogicalExpression":
      return isPure(e.left) && isPure(e.right);
    case "UnaryExpression":
      return e.operator !== "delete" && isPure(e.argument);
    case "ConditionalExpression":
      return isPure(e.test) && isPure(e.consequent) && isPure(e.alternate);
    case "TSAsExpression":
    case "TSNonNullExpression":
    case "TSSatisfiesExpression":
    case "ParenthesizedExpression":
      return isPure(e.expression);
    default:
      return false;
  }
}

function debugCall(s: Statement): { method: string; args: Node[] } | undefined {
  if (s.type !== "ExpressionStatement") return undefined;
  const call = s.expression;
  if (call.type !== "CallExpression" && call.type !== "OptionalCallExpression") return undefined;
  const callee = call.callee as Expression;
  if ((callee.type !== "MemberExpression" && callee.type !== "OptionalMemberExpression") || callee.computed) return undefined;
  if (callee.object.type !== "Identifier" || callee.object.name !== "console" || callee.property.type !== "Identifier") return undefined;
  if (!DEBUG_METHODS.has(callee.property.name)) return undefined;
  return { method: callee.property.name, args: call.arguments as Node[] };
}

/** Learned per repo: when the project uses console.log on purpose, only `debugger` is reported. */
export const CONSOLE_CONVENTION = "debug-leftover:console";

export const debugLeftover: Detector = {
  id: "debug-leftover",
  description: "console.log, print(), debugger or breakpoint() left in non-test, non-CLI code",
  detect(file, repo) {
    if (file.isTest || file.isBoundary) return [];
    const findings: Finding[] = [];
    const consoleAllowed = repo.learned.has(CONSOLE_CONVENTION);
    walk(file.ast.program, (n, ancestors) => {
      if (!n.loc || !touchesChanged(file, n.loc.start.line, n.loc.end.line)) return;
      const parent = ancestors.at(-1);
      const inBlock = parent !== undefined && ["BlockStatement", "Program", "SwitchCase", "StaticBlock"].includes(parent.type);
      // Comments on their own lines above stay; a comment on the same line fails standsAlone.
      const removable = inBlock && standsAlone(file, n.start ?? 0, n.end ?? 0);
      if (n.type === "DebuggerStatement") {
        findings.push(finding(file, n, "debugger statement left in", "Execution pauses here whenever devtools are open.", removable));
        return;
      }
      if (consoleAllowed || !n.type.endsWith("Statement")) return;
      const call = debugCall(n as Statement);
      if (!call) return;
      const pure = call.args.every((a) => a.type !== "SpreadElement" && isPure(a));
      findings.push(
        finding(
          file,
          n,
          `console.${call.method} left in non-test code`,
          pure ? "Looks like temporary debugging output." : "Looks like temporary debugging output. Its arguments run code, so check before removing.",
          removable && pure,
        ),
      );
    });
    return findings;
  },
  python: debugLeftoverPython,
};

const BREAKPOINT = /^(?:breakpoint\(\)|(?:import (?:i?pdb|pudb)\s*;\s*)?(?:i?pdb|pudb)\.set_trace\(\))$/;

/**
 * print() and breakpoints in non-test, non-CLI Python. Safe to remove when the statement is the whole logical line,
 * its arguments make no calls (so evaluating them can't have side effects), and its block keeps another statement.
 */
function debugLeftoverPython(file: PyFile): Finding[] {
  if (file.isTest || file.isBoundary) return [];
  const findings: Finding[] = [];
  // print() on lines the branch didn't touch means this file prints on purpose.
  const printsOnPurpose = file.lines.some((l) => !touchesChanged(file, l.line, l.endLine) && callArgs(l.code, /^print$/) !== undefined);
  file.lines.forEach((l, idx) => {
    if (!touchesChanged(file, l.line, l.endLine)) return;
    let message: string;
    let reason: string;
    let pure: boolean;
    if (BREAKPOINT.test(l.code)) {
      message = "breakpoint left in";
      reason = "Execution stops here and waits for the debugger.";
      pure = true;
    } else {
      const args = callArgs(l.code, /^print$/);
      // file=, end=, flush= and sep= shape real output (progress lines, stderr); debugging never bothers.
      if (args === undefined || printsOnPurpose || /\b(?:file|end|flush|sep)\s*=/.test(args)) return;
      pure = !/\(|:=|\bawait\b|\byield\b/.test(args);
      message = "print() left in non-test code";
      reason = pure ? "Looks like temporary debugging output." : "Looks like temporary debugging output. Its arguments run code, so check before removing.";
    }
    const f: Finding = { detector: "debug-leftover", file: file.path, line: l.line, endLine: l.endLine, message, reason, kind: "suggestion" };
    if (hasSibling(file, idx)) {
      f.edit = replaceLines(file, l.line, l.endLine, []);
      if (pure) f.kind = "safe";
    } else {
      // The only statement in its block: replacing it with `pass` keeps the block valid.
      f.edit = replaceLines(file, l.line, l.endLine, [`${indentOf(lineText(file, l.line))}pass`]);
    }
    findings.push(f);
  });
  return findings;
}

function finding(file: SourceFile, n: Node, message: string, reason: string, safe: boolean): Finding {
  const line = n.loc?.start.line ?? 0;
  const endLine = n.loc?.end.line ?? line;
  const f: Finding = { detector: "debug-leftover", file: file.path, line, endLine, message, reason, kind: safe ? "safe" : "suggestion" };
  if (safe) f.edit = replaceLines(file, line, endLine, []);
  else if (standsAlone(file, n.start ?? 0, n.end ?? 0)) f.edit = replaceLines(file, line, endLine, []);
  return f;
}
