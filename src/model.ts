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

/** One parsed source file and what changed in it. */
export interface SourceFile {
  /** Path relative to the repository root, with forward slashes. */
  path: string;
  text: string;
  ast: File;
  /** Start offset of every line (index 0 is line 1). */
  lineStarts: number[];
  /** 1-based line numbers changed in this branch. Every line when the file is scanned in full. */
  changed: Set<number>;
  isTest: boolean;
  /** Entry points and CLI code, where logging and catch-and-report are expected. */
  isBoundary: boolean;
}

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
  detect(file: SourceFile, repo: RepoContext): Finding[];
}

/** A problem with the user's input, flags or environment. The CLI prints the message and exits with code 2. */
export class UserError extends Error {
  override name = "UserError";
}
