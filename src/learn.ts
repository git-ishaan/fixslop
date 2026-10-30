import { CONSOLE_CONVENTION, DEBUG_METHODS } from "./detectors/debug-leftover.js";
import { narratingComment } from "./detectors/narrating-comment.js";
import type { RepoContext, SourceFile } from "./model.js";
import { walk } from "./source.js";

/** A convention needs this many examples, at this density, in code the branch didn't touch. */
const MIN_EXAMPLES = 10;
const CONSOLE_PER_LINES = 400;
const NARRATING_PER_LINES = 300;

/**
 * Learns the repository's own style from unchanged code, so fixslop doesn't flag what the team does on purpose.
 * Results go into `repo.learned`; detectors read them.
 */
export function learnConventions(repo: RepoContext, enabled: (id: string) => boolean): void {
  const files = repo.all().filter((f) => !f.isTest && !f.isBoundary);
  const unchangedLines = files.reduce((sum, f) => sum + (f.lineStarts.length - f.changed.size), 0);
  if (unchangedLines === 0) return;

  if (enabled("debug-leftover")) {
    let logs = 0;
    for (const f of files) {
      walk(f.ast.program, (n) => {
        if (n.type !== "CallExpression" || !n.loc || f.changed.has(n.loc.start.line)) return;
        const c = n.callee;
        if (c.type === "MemberExpression" && c.object.type === "Identifier" && c.object.name === "console" && c.property.type === "Identifier" && DEBUG_METHODS.has(c.property.name)) logs++;
      });
    }
    if (logs >= MIN_EXAMPLES && logs * CONSOLE_PER_LINES >= unchangedLines) {
      repo.learned.set(CONSOLE_CONVENTION, `existing code calls console.log ${logs} times, so console output looks intentional here; only debugger statements are reported`);
    }
  }

  if (enabled("narrating-comment")) {
    let narrating = 0;
    for (const f of files) narrating += narratingComment.detect(unchangedView(f), repo).length;
    if (narrating >= MIN_EXAMPLES && narrating * NARRATING_PER_LINES >= unchangedLines) {
      repo.learned.set("narrating-comment", `existing code already has ${narrating} comments in this style, so narrating comments are not reported`);
    }
  }
}

/** The same file, with "changed" meaning the lines the branch did NOT change. */
function unchangedView(f: SourceFile): SourceFile {
  const unchanged = new Set<number>();
  for (let l = 1; l <= f.lineStarts.length; l++) if (!f.changed.has(l)) unchanged.add(l);
  return { ...f, changed: unchanged };
}
