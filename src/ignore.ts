import type { Finding, SourceFile } from "./model.js";
import { lineText } from "./source.js";

const DIRECTIVE = /\bfixslop-ignore(-file)?\b(.*)$/;

interface Ignores {
  file: boolean;
  /** Line → detector ids ignored on it ("*" for all). */
  lines: Map<number, Set<string>>;
}

/**
 * Reads ignore comments:
 *   // fixslop-ignore-file                      skip the whole file
 *   foo(); // fixslop-ignore                     ignore this line
 *   // fixslop-ignore debug-leftover             on its own line: ignore the next line, for these detectors only
 */
export function readIgnores(file: SourceFile): Ignores {
  const result: Ignores = { file: false, lines: new Map() };
  for (const c of file.ast.comments ?? []) {
    const m = DIRECTIVE.exec(c.value);
    if (!m) continue;
    if (m[1]) {
      result.file = true;
      continue;
    }
    // Detector ids may follow; a reason after " -- " or ":" is just for humans.
    const idText = (m[2] ?? "").split(/\s--\s|\s--$|:/)[0] ?? "";
    const ids = idText.split(/[\s,]+/).map((s) => s.trim()).filter((s) => /^[a-z][a-z-]*$/.test(s));
    const line = c.loc?.start.line ?? 0;
    const alone = lineText(file, line).trim().startsWith(c.type === "CommentLine" ? "//" : "/*");
    const target = alone ? (c.loc?.end.line ?? line) + 1 : line;
    const set = result.lines.get(target) ?? new Set<string>();
    if (ids.length === 0) set.add("*");
    for (const id of ids) set.add(id);
    result.lines.set(target, set);
  }
  return result;
}

export function isIgnored(finding: Finding, ignores: Ignores): boolean {
  if (ignores.file) return true;
  for (let l = finding.line; l <= finding.endLine; l++) {
    const set = ignores.lines.get(l);
    if (set && (set.has("*") || set.has(finding.detector))) return true;
  }
  return false;
}
