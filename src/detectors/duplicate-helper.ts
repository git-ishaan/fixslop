import type { Detector, Finding } from "../model.js";
import { functionShape } from "../repo.js";
import { walk } from "../source.js";

/** A function added in this branch with the same body as one that already exists. */
export const duplicateHelper: Detector = {
  id: "duplicate-helper",
  description: "A new function that copies an existing one",
  detect(file, repo) {
    const added: { name: string; line: number; shape: string }[] = [];
    walk(file.ast.program, (n) => {
      const line = n.loc?.start.line ?? 0;
      if (!file.changed.has(line)) return;
      const fn = functionShape(file, n);
      if (fn) added.push(fn);
    });
    if (added.length === 0) return [];
    const findings: Finding[] = [];
    const existing = repo.index().functions;
    for (const fn of added) {
      // The original must be code this branch didn't add: another file, or an unchanged part of this one.
      const original = existing.find((e) => e.shape === fn.shape && !(e.file === file.path && e.line === fn.line) && !isAddedHere(repo, e.file, e.line));
      if (!original) continue;
      findings.push({
        detector: "duplicate-helper",
        file: file.path,
        line: fn.line,
        endLine: fn.line,
        message: `${fn.name}() repeats ${original.name}() from ${original.file}:${original.line}`,
        reason: `The body is the same as ${original.name}() in ${original.file}. Import and reuse it instead of keeping two copies.`,
        kind: "review",
      });
    }
    return findings;
  },
};

function isAddedHere(repo: Parameters<Detector["detect"]>[1], path: string, line: number): boolean {
  const f = repo.all().find((x) => x.path === path);
  return f?.changed.has(line) ?? false;
}
