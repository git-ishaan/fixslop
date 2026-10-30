import { parse, type ParserPlugin } from "@babel/parser";
import type { File, Node } from "@babel/types";
import type { Edit, SourceFile } from "./model.js";

export const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

export const isSourcePath = (p: string) => SOURCE_EXTENSIONS.some((ext) => p.endsWith(ext)) && !p.endsWith(".d.ts");

/** Parses JavaScript or TypeScript. Returns undefined when the file can't be parsed (it's skipped, not guessed at). */
export function parseSource(path: string, text: string): File | undefined {
  const ts = /\.[mc]?tsx?$/.test(path);
  const jsx = /\.(tsx|jsx|js|mjs|cjs)$/.test(path);
  const plugins: ParserPlugin[] = [...(ts ? (["typescript"] as const) : []), ...(jsx ? (["jsx"] as const) : [])];
  try {
    return parse(text, {
      sourceType: "unambiguous",
      plugins,
      errorRecovery: true,
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: true,
      allowImportExportEverywhere: true,
    });
  } catch {
    return undefined;
  }
}

export function lineStartsOf(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

/** 1-based line containing a character offset. */
function lineAt(lineStarts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((lineStarts[mid] as number) <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

export function lineText(file: SourceFile, line: number): string {
  const start = file.lineStarts[line - 1] ?? file.text.length;
  const end = file.lineStarts[line] ?? file.text.length;
  return file.text.slice(start, end).replace(/\r?\n$/, "");
}

/** True when nothing but whitespace shares the node's first and last lines. */
export function standsAlone(file: SourceFile, start: number, end: number): boolean {
  const first = lineAt(file.lineStarts, start);
  const last = lineAt(file.lineStarts, Math.max(start, end - 1));
  const before = file.text.slice(file.lineStarts[first - 1], start);
  const after = file.text.slice(end, (file.lineStarts[last] ?? file.text.length));
  return before.trim() === "" && after.trim() === "";
}

/** An edit that replaces whole lines `from..to` (inclusive) with `lines` (empty array removes them). */
export function replaceLines(file: SourceFile, from: number, to: number, lines: string[]): Edit {
  const start = file.lineStarts[from - 1] as number;
  const end = file.lineStarts[to] ?? file.text.length;
  const eol = file.text.includes("\r\n") ? "\r\n" : "\n";
  const endsWithNewline = end > start && file.text[end - 1] === "\n";
  const text = lines.length === 0 ? "" : lines.join(eol) + (endsWithNewline ? eol : "");
  return { start, end, text };
}

/** True if any line in `from..to` was changed in this branch. */
export function touchesChanged(file: SourceFile, from: number, to: number): boolean {
  for (let l = from; l <= to; l++) if (file.changed.has(l)) return true;
  return false;
}

const SKIP_KEYS = new Set(["loc", "start", "end", "range", "extra", "leadingComments", "trailingComments", "innerComments", "comments", "tokens"]);

/** Depth-first walk over every AST node, with the chain of ancestors (closest last). */
export function walk(root: Node, visit: (node: Node, ancestors: readonly Node[]) => void): void {
  const ancestors: Node[] = [];
  const go = (node: Node) => {
    visit(node, ancestors);
    ancestors.push(node);
    for (const key of Object.keys(node)) {
      if (SKIP_KEYS.has(key)) continue;
      const value = (node as unknown as Record<string, unknown>)[key];
      if (Array.isArray(value)) {
        for (const child of value) if (isNode(child)) go(child);
      } else if (isNode(value)) go(value);
    }
    ancestors.pop();
  };
  go(root);
}

const isNode = (v: unknown): v is Node => typeof v === "object" && v !== null && typeof (v as { type?: unknown }).type === "string";

export const indentOf = (line: string) => /^\s*/.exec(line)?.[0] ?? "";
