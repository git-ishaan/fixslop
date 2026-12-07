import type { CallExpression, Expression, Node } from "@babel/types";
import type { Detector, Finding, PyFile, PyLine, SourceFile } from "../model.js";
import { blockBody } from "../python.js";
import { lineText, replaceLines, touchesChanged, walk } from "../source.js";
import { clip } from "./narrating-comment.js";

const TEST_FUNCTIONS = new Set(["describe", "it", "test", "context", "suite", "specify"]);
/** Prefixed test functions: x = skipped, f = focused (Jasmine, Mocha, Jest, Vitest). */
const PREFIXED = new Map([
  ["xit", "skip"],
  ["xdescribe", "skip"],
  ["xtest", "skip"],
  ["xcontext", "skip"],
  ["xspecify", "skip"],
  ["fit", "only"],
  ["fdescribe", "only"],
]);

/** Comments that switch a checker off. An explanation (` -- why`, or a sentence after the directive) keeps it quiet. */
const JS_SUPPRESSIONS: { re: RegExp; what: string }[] = [
  { re: /^\s*@ts-ignore\b/, what: "type check turned off with @ts-ignore" },
  { re: /^\s*@ts-nocheck\b/, what: "type checking turned off for the file with @ts-nocheck" },
  { re: /^\s*eslint-disable(?:-next-line|-line)?\b/, what: "lint rule turned off with eslint-disable" },
  { re: /^\s*biome-ignore\b/, what: "lint rule turned off with biome-ignore" },
];

const PY_SUPPRESSIONS: { re: RegExp; what: string }[] = [
  { re: /^\s*type:\s*ignore\b/, what: "type check turned off with # type: ignore" },
  { re: /^\s*noqa\b/i, what: "lint check turned off with # noqa" },
  { re: /^\s*pyright:\s*ignore\b/, what: "type check turned off with # pyright: ignore" },
  { re: /^\s*mypy:\s*ignore-errors\b/, what: "type checking turned off for the file with # mypy: ignore-errors" },
  { re: /^\s*pylint:\s*disable\b/, what: "lint rule turned off with # pylint: disable" },
];

const SUPPRESSION_REASON = "Silencing the checker hides the problem instead of fixing it. Fix the underlying error, or explain why it's safe.";

/** True when the comment explains itself: ESLint's ` -- reason`, or two or more words after a ts directive. */
function explained(text: string): boolean {
  if (/\s--\s*\S/.test(text)) return true;
  const rest = text.replace(/^\s*@ts-(?:ignore|nocheck)\b:?/, "");
  return rest !== text && rest.trim().split(/\s+/).filter(Boolean).length >= 2;
}

function finding(file: { path: string }, line: number, endLine: number, message: string, reason: string, kind: Finding["kind"] = "review"): Finding {
  return { detector: "test-cheat", file: file.path, line, endLine, message, reason, kind };
}

/** `it.only(` / `describe.skip(` / `test.describe.only(`: returns the modifier and the offsets of `.only`. */
function modifierOf(call: CallExpression): { mod: "only" | "skip"; start: number; end: number } | undefined {
  const callee = call.callee as Expression;
  if (callee.type === "MemberExpression" && !callee.computed && callee.property.type === "Identifier" && (callee.property.name === "only" || callee.property.name === "skip")) {
    let root: Node = callee.object;
    while (root.type === "MemberExpression") root = root.object;
    if (root.type !== "Identifier" || !TEST_FUNCTIONS.has(root.name)) return undefined;
    return { mod: callee.property.name, start: callee.object.end ?? 0, end: callee.property.end ?? 0 };
  }
  if (callee.type === "Identifier" && PREFIXED.has(callee.name)) {
    return { mod: PREFIXED.get(callee.name) as "only" | "skip", start: callee.start ?? 0, end: (callee.start ?? 0) + 1 };
  }
  return undefined;
}

const isLiteral = (n: Node | undefined): boolean =>
  n !== undefined && (n.type === "NumericLiteral" || n.type === "StringLiteral" || n.type === "BooleanLiteral" || n.type === "NullLiteral" || (n.type === "Identifier" && n.name === "undefined"));

const isUnconditional = (v: Node) => (v.type === "BooleanLiteral" && v.value) || (v.type === "StringLiteral" && v.value !== "");

const sourceOf = (file: SourceFile, n: Node) => file.text.slice(n.start ?? 0, n.end ?? 0);

/** `expect(true).toBe(true)`, `expect(1).toEqual(1)`, `assert(true)`, `assert.equal(1, 1)`: checks that can't fail. */
function isTautology(file: SourceFile, call: CallExpression): boolean {
  const callee = call.callee;
  const args = call.arguments as Node[];
  if (callee.type === "MemberExpression" && callee.property.type === "Identifier" && callee.object.type === "CallExpression") {
    const inner = callee.object;
    if (inner.callee.type !== "Identifier" || inner.callee.name !== "expect") return false;
    const actual = inner.arguments[0] as Node | undefined;
    if (!isLiteral(actual)) return false;
    const matcher = callee.property.name;
    if (["toBe", "toEqual", "toStrictEqual"].includes(matcher)) return isLiteral(args[0]) && sourceOf(file, args[0] as Node) === sourceOf(file, actual as Node);
    if (matcher === "toBeTruthy") return actual?.type === "BooleanLiteral" && actual.value;
    if (matcher === "toBeFalsy") return actual?.type === "BooleanLiteral" && !actual.value;
    return false;
  }
  const name = callee.type === "Identifier" ? callee.name : callee.type === "MemberExpression" && callee.object.type === "Identifier" && callee.object.name === "assert" && callee.property.type === "Identifier" ? `assert.${callee.property.name}` : "";
  if (name === "assert" || name === "assert.ok") return args[0]?.type === "BooleanLiteral" && args[0].value;
  if (["assert.equal", "assert.strictEqual", "assert.deepEqual", "assert.deepStrictEqual"].includes(name)) return isLiteral(args[0]) && isLiteral(args[1]) && sourceOf(file, args[0] as Node) === sourceOf(file, args[1] as Node);
  return false;
}

function detectJs(file: SourceFile): Finding[] {
  const findings: Finding[] = [];
  for (const c of file.ast.comments ?? []) {
    if (!c.loc || !touchesChanged(file, c.loc.start.line, c.loc.end.line)) continue;
    const hit = JS_SUPPRESSIONS.find((s) => s.re.test(c.value));
    if (hit && !explained(c.value)) findings.push(finding(file, c.loc.start.line, c.loc.end.line, hit.what, SUPPRESSION_REASON));
  }
  walk(file.ast.program, (n) => {
    if (!n.loc || !touchesChanged(file, n.loc.start.line, n.loc.end.line)) return;
    if ((n.type === "TSAsExpression" || n.type === "TSTypeAssertion") && n.typeAnnotation.type === "TSAnyKeyword" && !file.isTest) {
      findings.push(finding(file, n.loc.start.line, n.loc.start.line, "type check bypassed with a cast to any", "Casting to any switches type checking off for this value. Fix the type, or use a narrower cast."));
      return;
    }
    if (n.type !== "CallExpression" || !file.isTest) return;
    const mod = modifierOf(n);
    if (mod) {
      const line = n.loc.start.line;
      const lineStart = file.lineStarts[line - 1] as number;
      const text = lineText(file, line);
      const fixed = text.slice(0, mod.start - lineStart) + text.slice(mod.end - lineStart);
      const focused = mod.mod === "only";
      const f = finding(
        file,
        line,
        line,
        focused ? "test focused: every other test is skipped" : `test skipped: "${clip(sourceOf(file, n.callee))}"`,
        focused ? "A focused test makes the runner skip the rest of the suite. Remove the focus before merging." : "A skipped test can hide a failure. Fix the test, or remove it if it's no longer needed.",
        "suggestion",
      );
      f.edit = replaceLines(file, line, line, [fixed]);
      findings.push(f);
      return;
    }
    const callee = n.callee;
    // Options like { skip: true } or { only: "reason" } in node:test. A computed value is conditional, like pytest's skipif.
    if (callee.type === "Identifier" && TEST_FUNCTIONS.has(callee.name)) {
      for (const a of n.arguments) {
        if (a.type !== "ObjectExpression") continue;
        for (const p of a.properties) {
          if (p.type === "ObjectProperty" && p.key.type === "Identifier" && (p.key.name === "skip" || p.key.name === "only") && isUnconditional(p.value)) {
            findings.push(finding(file, p.loc?.start.line ?? n.loc.start.line, p.loc?.start.line ?? n.loc.start.line, `test ${p.key.name === "only" ? "focused" : "skipped"} with { ${p.key.name} }`, "A skipped or focused test can hide a failure. Remove the option before merging."));
          }
        }
      }
      const body = n.arguments.at(-1);
      if ((body?.type === "ArrowFunctionExpression" || body?.type === "FunctionExpression") && body.body.type === "BlockStatement" && body.body.body.length === 0 && (body.body.innerComments?.length ?? 0) === 0 && callee.name !== "describe" && callee.name !== "suite" && callee.name !== "context") {
        findings.push(finding(file, n.loc.start.line, n.loc.start.line, "test has an empty body", "An empty test always passes. Write the check, or use test.todo()."));
      }
    }
    if (isTautology(file, n)) findings.push(finding(file, n.loc.start.line, n.loc.end.line, `assertion can't fail: ${clip(sourceOf(file, n))}`, "It always passes, so it checks nothing. Assert on the real result."));
  });
  return findings;
}

const SKIP_DECORATOR = /^@(?:pytest\.mark\.(?:skip|xfail)|unittest\.skip|unittest\.expectedFailure)(?:\(.*\))?$/;
const PY_LITERAL = /^(?:True|False|None|-?\d[\d_.]*|"[^"]*"|'[^']*')$/;

function detectPython(file: PyFile): Finding[] {
  const findings: Finding[] = [];
  for (const c of file.comments) {
    if (!file.changed.has(c.line)) continue;
    const hit = PY_SUPPRESSIONS.find((s) => s.re.test(c.value));
    if (hit) findings.push(finding(file, c.line, c.line, hit.what, SUPPRESSION_REASON));
  }
  if (!file.isTest) return findings;
  file.lines.forEach((l, idx) => {
    if (!touchesChanged(file, l.line, l.endLine)) return;
    if (SKIP_DECORATOR.test(l.code)) {
      const f = finding(file, l.line, l.endLine, `test skipped: ${clip(lineText(file, l.line).trim())}`, "A skipped or expected-to-fail test can hide a failure. Fix the test, or remove it if it's no longer needed.", "suggestion");
      f.edit = replaceLines(file, l.line, l.endLine, []);
      findings.push(f);
      return;
    }
    if (/^(?:pytest\.skip|self\.skipTest)\(/.test(l.code)) {
      findings.push(finding(file, l.line, l.endLine, "test skipped from inside its body", "A skipped test can hide a failure. Fix the test, or remove it if it's no longer needed."));
      return;
    }
    if (/^(?:async\s+)?def\s+test\w*\s*\(.*\)\s*(?:->.*)?:$/.test(l.code)) {
      const body = blockBody(file, idx).map((j) => file.lines[j] as PyLine);
      const docstringOnly = (b: PyLine) => /^(?:pass|\.\.\.|""|f"")$/.test(b.code);
      if (body.length > 0 && body.every(docstringOnly)) findings.push(finding(file, l.line, l.endLine, "test has an empty body", "An empty test always passes. Write the check, or mark it as a TODO."));
      return;
    }
    // Compare the raw text: string contents are masked in l.code.
    const raw = lineText(file, l.line).trim().replace(/\s+#.*$/, "");
    const m = /^assert\s+(.+?)(?:\s*==\s*(.+?))?(?:\s*,.*)?$/.exec(raw) ?? /^self\.assert(?:True|Equal)\((.+?)(?:,\s*(.+?))?\)$/.exec(raw);
    if (!m || l.line !== l.endLine) return;
    const [, a, b] = m as unknown as [string, string, string | undefined];
    const always = b === undefined ? a === "True" : PY_LITERAL.test(a) && a === b;
    if (always) findings.push(finding(file, l.line, l.endLine, `assertion can't fail: ${clip(raw)}`, "It always passes, so it checks nothing. Assert on the real result."));
  });
  return findings;
}

export const testCheat: Detector = {
  id: "test-cheat",
  description: "A skipped or focused test, an assertion that can't fail, or a silenced type or lint check",
  detect: detectJs,
  python: detectPython,
};
