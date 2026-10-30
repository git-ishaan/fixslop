import type { Detector, Finding } from "../model.js";
import { touchesChanged, walk } from "../source.js";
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
    for (const c of file.ast.comments ?? []) {
      if (!c.loc || !touchesChanged(file, c.loc.start.line, c.loc.end.line)) continue;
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
};
