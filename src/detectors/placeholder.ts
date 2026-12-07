import type { Detector, Finding, PyFile } from "../model.js";
import { ownLineComments } from "../python.js";
import { touchesChanged, walk, lineText } from "../source.js";
import { clip } from "./narrating-comment.js";

/** Phrases agents leave where code was meant to go. Matched in comments only. */
const PATTERNS: RegExp[] = [
  /\.\.\.\s*(?:the\s+)?(?:rest|remaining|existing|other|previous|same)\b/i,
  /\b(?:rest|remainder) of (?:the )?(?:code|implementation|logic|function|file|component|method)\b/i,
  /\b(?:your|the|actual|real)\s+(?:code|logic|implementation)\s+(?:goes\s+)?here\b/i,
  /\b(?:implementation|logic|code)\s+(?:goes\s+)?here\b/i,
  /\bTODO:?\s*(?:implement|add (?:the )?(?:actual|real) (?:logic|implementation))\b/i,
  /\bimplement (?:this|me)\b/i,
  /\bplaceholder (?:implementation|logic|code)\b/i,
];

const NOT_IMPLEMENTED = /^(?:not (?:yet )?implemented|todo|implement me|method not implemented\.?)$/i;

export const placeholder: Detector = {
  id: "placeholder",
  description: "A placeholder left where code was meant to go",
  detect(file) {
    const findings: Finding[] = [];
    const lineComments = new Set((file.ast.comments ?? []).filter((c) => c.type === "CommentLine").map((c) => c.loc?.start.line));
    for (const c of file.ast.comments ?? []) {
      if (!c.loc || !touchesChanged(file, c.loc.start.line, c.loc.end.line)) continue;
      // A phrase on one line of a multi-line explanation is prose, not a placeholder.
      if (c.type === "CommentLine" && (lineComments.has(c.loc.start.line - 1) || lineComments.has(c.loc.start.line + 1))) continue;
      const text = c.value.replace(/^\s*\*+/gm, "").trim();
      if (!PATTERNS.some((re) => re.test(text))) continue;
      findings.push({
        detector: "placeholder",
        file: file.path,
        line: c.loc.start.line,
        endLine: c.loc.end.line,
        message: `placeholder left: "${clip(text.split("\n")[0] ?? text)}"`,
        reason: "Code may be missing here. Finish it or remove the placeholder.",
        kind: "review",
      });
    }
    // throw new Error("Not implemented") added in this branch
    walk(file.ast.program, (n) => {
      if (n.type !== "ThrowStatement" || !n.loc || !touchesChanged(file, n.loc.start.line, n.loc.end.line)) return;
      const arg = n.argument;
      if (arg.type !== "NewExpression" || arg.callee.type !== "Identifier" || !/Error$/.test(arg.callee.name)) return;
      const first = arg.arguments[0];
      const message = first?.type === "StringLiteral" ? first.value : first?.type === "TemplateLiteral" && first.expressions.length === 0 ? (first.quasis[0]?.value.cooked ?? "") : undefined;
      if (message === undefined || !NOT_IMPLEMENTED.test(message.trim())) return;
      findings.push({
        detector: "placeholder",
        file: file.path,
        line: n.loc.start.line,
        endLine: n.loc.end.line,
        message: `stub left: throws "${clip(message)}"`,
        reason: "This code path is a stub. Implement it or remove it before merging.",
        kind: "review",
      });
    });
    return findings;
  },
  python: placeholderPython,
};

/** The same comment phrases after `#`, and `raise NotImplementedError("not implemented")` added in the branch. */
function placeholderPython(file: PyFile): Finding[] {
  const findings: Finding[] = [];
  const own = ownLineComments(file);
  for (const c of file.comments) {
    if (!file.changed.has(c.line) || (c.alone && (own.has(c.line - 1) || own.has(c.line + 1)))) continue;
    const text = c.value.trim();
    if (!PATTERNS.some((re) => re.test(text))) continue;
    findings.push({
      detector: "placeholder",
      file: file.path,
      line: c.line,
      endLine: c.line,
      message: `placeholder left: "${clip(text)}"`,
      reason: "Code may be missing here. Finish it or remove the placeholder.",
      kind: "review",
    });
  }
  // A bare `raise NotImplementedError` is the abstract-method idiom; only a stub message counts.
  for (const l of file.lines) {
    if (l.code !== 'raise NotImplementedError("")' || !touchesChanged(file, l.line, l.endLine)) continue;
    const message = /NotImplementedError\(\s*[rRuU]?(["'])(.*?)\1\s*\)/.exec(lineText(file, l.line))?.[2];
    if (message === undefined || !NOT_IMPLEMENTED.test(message.trim())) continue;
    findings.push({
      detector: "placeholder",
      file: file.path,
      line: l.line,
      endLine: l.endLine,
      message: `stub left: raises "${clip(message)}"`,
      reason: "This code path is a stub. Implement it or remove it before merging.",
      kind: "review",
    });
  }
  return findings;
}
