import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Edit, Finding, FixKind, SourceFile } from "./model.js";

export interface FilePlan {
  file: SourceFile;
  findings: Finding[];
  /** The fixed text of the whole file. */
  after: string;
}

export interface FixPlan {
  files: FilePlan[];
  /** Findings with an edit that overlapped another edit; they're picked up by the next run. */
  deferred: Finding[];
}

/** Picks non-overlapping edits of the given kinds and computes the resulting file contents. */
export function planFixes(files: SourceFile[], findings: Finding[], kinds: readonly FixKind[] = ["safe"]): FixPlan {
  const plan: FixPlan = { files: [], deferred: [] };
  const byFile = new Map(files.map((f) => [f.path, f]));
  const grouped = new Map<string, Finding[]>();
  for (const f of findings) {
    if (!f.edit || !kinds.includes(f.kind)) continue;
    grouped.set(f.file, [...(grouped.get(f.file) ?? []), f]);
  }
  for (const [path, list] of grouped) {
    const file = byFile.get(path);
    if (!file) continue;
    const chosen: Finding[] = [];
    for (const f of [...list].sort((a, b) => (a.edit as Edit).start - (b.edit as Edit).start)) {
      const prev = chosen.at(-1)?.edit;
      if (prev && (f.edit as Edit).start < prev.end) plan.deferred.push(f);
      else chosen.push(f);
    }
    let after = file.text;
    for (const f of [...chosen].reverse()) {
      const e = f.edit as Edit;
      after = after.slice(0, e.start) + e.text + after.slice(e.end);
    }
    plan.files.push({ file, findings: chosen, after });
  }
  return plan;
}

export function applyPlan(root: string, plan: FixPlan): void {
  for (const p of plan.files) writeFileSync(join(root, p.file.path), p.after);
}

/** A unified diff of one planned file (two lines of context, nearby changes merged), for previews. */
export function unifiedDiff(p: FilePlan, color = false): string {
  const paint = (code: string, s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const before = splitLines(p.file.text);
  type Op = { kind: " " | "-" | "+"; text: string };
  const ops: Op[] = [];
  const edits = [...p.findings].map((f) => f.edit as Edit).sort((a, b) => a.start - b.start);
  let line = 0;
  for (const e of edits) {
    const from = lineIndex(p.file.lineStarts, e.start);
    const removed = splitLines(p.file.text.slice(e.start, e.end));
    for (; line < from; line++) ops.push({ kind: " ", text: before[line] as string });
    for (const t of removed) ops.push({ kind: "-", text: t });
    if (e.text !== "") for (const t of splitLines(e.text)) ops.push({ kind: "+", text: t });
    line = from + removed.length;
  }
  for (; line < before.length; line++) ops.push({ kind: " ", text: before[line] as string });

  const CONTEXT = 2;
  const out = [paint("1", `--- a/${p.file.path}`), paint("1", `+++ b/${p.file.path}`)];
  const changed = ops.map((o, i) => (o.kind === " " ? -1 : i)).filter((i) => i >= 0);
  let i = 0;
  while (i < changed.length) {
    // Grow the hunk while the next change is within 2 × context lines.
    let j = i;
    while (j + 1 < changed.length && (changed[j + 1] as number) - (changed[j] as number) <= CONTEXT * 2 + 1) j++;
    const from = Math.max(0, (changed[i] as number) - CONTEXT);
    const to = Math.min(ops.length, (changed[j] as number) + CONTEXT + 1);
    const oldStart = ops.slice(0, from).filter((o) => o.kind !== "+").length + 1;
    const newStart = ops.slice(0, from).filter((o) => o.kind !== "-").length + 1;
    const slice = ops.slice(from, to);
    out.push(paint("36", `@@ -${oldStart},${slice.filter((o) => o.kind !== "+").length} +${newStart},${slice.filter((o) => o.kind !== "-").length} @@`));
    for (const o of slice) out.push(o.kind === "-" ? paint("31", `-${o.text}`) : o.kind === "+" ? paint("32", `+${o.text}`) : ` ${o.text}`);
    i = j + 1;
  }
  return out.join("\n");
}

const splitLines = (s: string) => s.replace(/\r?\n$/, "").split(/\r?\n/);

function lineIndex(starts: readonly number[], offset: number): number {
  let i = 0;
  while (i + 1 < starts.length && (starts[i + 1] as number) <= offset) i++;
  return i;
}
