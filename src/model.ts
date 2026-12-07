import type { File } from "@babel/types";

/**
 * How a finding can be resolved.
 * - safe:       an edit that can't change behavior (removing a comment, a pure debug statement, a no-op wrapper).
 *               Applied by `--fix`.
 * - suggestion: an edit a human should look at. Shown as a GitHub suggested change; never applied automatically.
 * - review:     no edit; something for a human to finish or decide.
 */
export type FixKind = "safe" | "suggestion" | "review";

/** Replace the text between two character offsets of a file. */
export interface Edit {
  start: number;
  end: number;
  text: string;
}

export interface Finding {
  detector: string;
  file: string;
  /** 1-based lines the finding covers (and that its edit replaces). */
  line: number;
  endLine: number;
  /** Short, neutral description: "comment repeats the code". */
  message: string;
  /** Why it was flagged and what to do, one or two sentences. */
  reason: string;
  kind: FixKind;
  /** Present for "safe" and "suggestion" findings. Always covers whole lines from `line` to `endLine`. */
  edit?: Edit;
}

/** Any scanned file: its text and what changed in it. */
export interface TextFile {
  /** Path relative to the repository root, with forward slashes. */
  path: string;
  text: string;
  /** Start offset of every line (index 0 is line 1). */
  lineStarts: number[];
  /** 1-based line numbers changed in this branch. Every line when the file is scanned in full. */
  changed: Set<number>;
  isTest: boolean;
  /** Entry points and CLI code, where logging and catch-and-report are expected. */
  isBoundary: boolean;
}

/** One parsed JavaScript or TypeScript file. */
export interface SourceFile extends TextFile {
  lang: "js";
  ast: File;
}

/** A comment in a Python file. */
export interface PyComment {
  line: number;
  /** Text after the `#`. */
  value: string;
  /** Nothing but whitespace before the `#` on its line. */
  alone: boolean;
}

/** One logical Python line: a statement, possibly spread over several physical lines. */
export interface PyLine {
  line: number;
  endLine: number;
  /** Width of the leading whitespace on the first line. */
  indent: number;
  /** The code with comments removed and every string literal replaced by `""` (f-string expressions kept as `f"{…}"`). */
  code: string;
  /** A string literal spans more than one physical line. */
  multilineString: boolean;
}

/** One tokenized Python file. */
export interface PyFile extends TextFile {
  lang: "py";
  comments: PyComment[];
  lines: PyLine[];
}

export type ScannedFile = SourceFile | PyFile;

/** A function anywhere in the repository, reduced to its shape for duplicate detection. */
export interface FunctionShape {
  name: string;
  file: string;
  line: number;
  /** Normalized structure: node types, operators and literals, with local names numbered by first use. */
  shape: string;
}

/** Cross-file facts, built once per run and only when a detector asks for them. */
export interface RepoIndex {
  /** Every name imported or re-exported by name anywhere in the repository. */
  importedNames: Set<string>;
  /** Files that something imports with `* as`, `export *`, `import()` or `require()`. Their exports all count as used. */
  wholeModuleTargets: Set<string>;
  functions: FunctionShape[];
  /** Package entry points (package.json main/module/exports/bin/types and their src/ equivalents). */
  entryPoints: Set<string>;
}

/** Facts about the whole repository. */
export interface RepoContext {
  root: string;
  /** Every JS/TS source file in the repository, parsed (loaded on first use). */
  all(): SourceFile[];
  index(): RepoIndex;
  /** Conventions learned from code the branch didn't change, keyed by convention id, with the reason shown to the user. */
  learned: Map<string, string>;
}

export interface Detector {
  id: string;
  description: string;
  /** JavaScript and TypeScript. */
  detect(file: SourceFile, repo: RepoContext): Finding[];
  /** Python, for detectors that support it. */
  python?: (file: PyFile) => Finding[];
}

/** A problem with the user's input, flags or environment. The CLI prints the message and exits with code 2. */
export class UserError extends Error {
  override name = "UserError";
}
