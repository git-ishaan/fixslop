import { readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { isBoundaryPath, isTestPath, globToRegExp, matchesAny, type Config } from "./config.js";
import type { FunctionShape, RepoContext, RepoIndex, ScannedFile, SourceFile } from "./model.js";
import { isPythonPath, makePyFile } from "./python.js";
import { isSourcePath, lineStartsOf, parseSource, SOURCE_EXTENSIONS, walk } from "./source.js";
import type { Node } from "@babel/types";

const MAX_FILE_BYTES = 1_000_000;
const ALWAYS_SKIPPED = [/(?:^|\/)(?:node_modules|dist|build|out|coverage|vendor|\.next|\.nuxt|\.output|\.venv|venv|__pycache__|site-packages|\.tox)\//, /\.min\.[cm]?js$/, /\.(?:bundle|chunk)\.[cm]?js$/];

export function isScannable(path: string, config: Config): boolean {
  return (isSourcePath(path) || isPythonPath(path)) && !matchesAny(path, ALWAYS_SKIPPED) && !matchesAny(path, config.ignore.map(globToRegExp));
}

/** Reads and parses one file. Returns undefined for unreadable, oversized or unparseable files. */
export function loadSource(root: string, path: string, changed: Set<number> | "all", config: Config): ScannedFile | undefined {
  const abs = join(root, path);
  let text: string;
  try {
    if (statSync(abs).size > MAX_FILE_BYTES) return undefined;
    text = readFileSync(abs, "utf8");
  } catch {
    return undefined;
  }
  const lineStarts = lineStartsOf(text);
  // A final newline starts an empty last "line" that isn't really there.
  const lineCount = text.endsWith("\n") ? lineStarts.length - 1 : lineStarts.length;
  const lines = changed === "all" ? new Set(Array.from({ length: lineCount }, (_, i) => i + 1)) : changed;
  const base = { path, text, lineStarts, changed: lines, isTest: isTestPath(path, config), isBoundary: isBoundaryPath(path, text, config) };
  if (isPythonPath(path)) return makePyFile(base);
  const ast = parseSource(path, text);
  return ast ? { ...base, lang: "js", ast } : undefined;
}

/** Builds the repository context for JavaScript and TypeScript (the cross-file detectors and learning are JS-only). */
export function createRepo(root: string, allPaths: () => string[], scanned: ScannedFile[], config: Config): RepoContext {
  let files: SourceFile[] | undefined;
  let index: RepoIndex | undefined;
  const byPath = new Map(scanned.filter((f) => f.lang === "js").map((f) => [f.path, f]));
  const repo: RepoContext = {
    root,
    learned: new Map(),
    all() {
      files ??= allPaths()
        .filter((p) => isSourcePath(p) && isScannable(p, config))
        .map((p) => byPath.get(p) ?? loadSource(root, p, new Set(), config))
        .filter((f): f is SourceFile => f?.lang === "js");
      return files;
    },
    index() {
      index ??= buildIndex(root, repo.all());
      return index;
    },
  };
  return repo;
}

function buildIndex(root: string, files: SourceFile[]): RepoIndex {
  const index: RepoIndex = { importedNames: new Set(), wholeModuleTargets: new Set(), functions: [], entryPoints: entryPoints(root, files) };
  const known = new Set(files.map((f) => f.path));
  for (const file of files) {
    const target = (spec: unknown) => (typeof spec === "string" ? resolveImport(file.path, spec, known) : undefined);
    walk(file.ast.program, (n) => {
      switch (n.type) {
        case "ImportDeclaration":
          for (const s of n.specifiers) {
            if (s.type === "ImportSpecifier") index.importedNames.add(s.imported.type === "Identifier" ? s.imported.name : s.imported.value);
            else if (s.type === "ImportNamespaceSpecifier") addTarget(index, target(n.source.value));
          }
          break;
        case "ExportNamedDeclaration":
          if (n.source) for (const s of n.specifiers) if (s.type === "ExportSpecifier") index.importedNames.add(s.local.type === "Identifier" ? s.local.name : s.local.value);
          break;
        case "ExportAllDeclaration":
          addTarget(index, target(n.source.value));
          break;
        case "ImportExpression":
          if (n.source.type === "StringLiteral") addTarget(index, target(n.source.value));
          break;
        case "CallExpression": {
          const arg = n.arguments[0];
          const isRequire = n.callee.type === "Identifier" && n.callee.name === "require";
          const isDynamicImport = n.callee.type === "Import";
          if ((isRequire || isDynamicImport) && arg?.type === "StringLiteral") addTarget(index, target(arg.value));
          break;
        }
        case "TSImportType":
          addTarget(index, target(n.source.value));
          break;
      }
      const fn = functionShape(file, n);
      if (fn) index.functions.push(fn);
    });
  }
  return index;
}

const addTarget = (index: RepoIndex, path: string | undefined) => {
  if (path) index.wholeModuleTargets.add(path);
};

/** Resolves a relative import ("./util", "../x.js") to a repository file path, trying TypeScript's extension rules. */
function resolveImport(from: string, spec: string, known: Set<string>): string | undefined {
  if (!spec.startsWith(".")) return undefined;
  const base = posix.normalize(posix.join(posix.dirname(from), spec));
  const stripped = base.replace(/\.(?:[cm]?js|jsx)$/, "");
  const candidates = [base, ...SOURCE_EXTENSIONS.map((e) => stripped + e), ...SOURCE_EXTENSIONS.map((e) => `${base}/index${e}`)];
  return candidates.find((c) => known.has(c));
}

/** package.json entry points, plus the src/*.ts files that compile to them. */
function entryPoints(root: string, files: SourceFile[]): Set<string> {
  const out = new Set<string>();
  const packages = [""];
  for (const f of files) {
    const m = /^(.*\/)?src\//.exec(f.path);
    if (m?.[1] && !packages.includes(m[1])) packages.push(m[1]);
  }
  for (const dir of packages) {
    let pkg: unknown;
    try {
      pkg = JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8"));
    } catch {
      continue;
    }
    const paths: string[] = [];
    const collect = (v: unknown) => {
      if (typeof v === "string") paths.push(v);
      else if (v && typeof v === "object") for (const x of Object.values(v)) collect(x);
    };
    const p = pkg as Record<string, unknown>;
    for (const key of ["main", "module", "types", "typings", "exports", "bin", "browser"]) collect(p[key]);
    for (const raw of paths) {
      const rel = posix.normalize(posix.join(dir, raw.replace(/^\.\//, "")));
      const noExt = rel.replace(/\.(?:d\.ts|[cm]?[jt]sx?)$/, "");
      out.add(rel);
      for (const ext of SOURCE_EXTENSIONS) {
        out.add(noExt + ext);
        out.add(noExt.replace(/(^|\/)(?:dist|build|lib|out)\/(?:src\/)?/, "$1src/") + ext);
      }
    }
  }
  return out;
}

/** Functions with real bodies (two or more statements), reduced to a comparable shape. */
export function functionShape(file: SourceFile, n: Node): FunctionShape | undefined {
  let name: string | undefined;
  let fn: Node | undefined;
  if (n.type === "FunctionDeclaration" && n.id) {
    name = n.id.name;
    fn = n;
  } else if (n.type === "VariableDeclarator" && n.id.type === "Identifier" && n.init && (n.init.type === "ArrowFunctionExpression" || n.init.type === "FunctionExpression")) {
    name = n.id.name;
    fn = n.init;
  }
  if (!name || !fn || (fn.type !== "FunctionDeclaration" && fn.type !== "ArrowFunctionExpression" && fn.type !== "FunctionExpression")) return undefined;
  if (fn.body.type !== "BlockStatement" || fn.body.body.length < 2) return undefined;
  const shape = normalize(fn, name);
  if (shape.length < 120) return undefined; // too small to be a meaningful duplicate
  return { name, file: file.path, line: n.loc?.start.line ?? 0, shape };
}

const SHAPE_SKIP = new Set(["loc", "start", "end", "range", "extra", "leadingComments", "trailingComments", "innerComments", "typeAnnotation", "returnType", "typeParameters"]);

/** Names the function declares itself: parameters, local variables, inner functions, catch parameters. */
function localNames(fn: Node): Set<string> {
  const names = new Set<string>();
  const addPattern = (p: Node | null | undefined): void => {
    if (!p) return;
    if (p.type === "Identifier") names.add(p.name);
    else if (p.type === "ObjectPattern") for (const prop of p.properties) addPattern(prop.type === "RestElement" ? prop.argument : (prop.value as Node));
    else if (p.type === "ArrayPattern") for (const el of p.elements) addPattern(el);
    else if (p.type === "AssignmentPattern") addPattern(p.left);
    else if (p.type === "RestElement") addPattern(p.argument);
    else if (p.type === "TSParameterProperty") addPattern(p.parameter);
  };
  walk(fn, (n) => {
    if (n.type === "FunctionDeclaration" || n.type === "FunctionExpression" || n.type === "ArrowFunctionExpression") n.params.forEach(addPattern);
    if (n.type === "VariableDeclarator") addPattern(n.id);
    if (n.type === "FunctionDeclaration" && n.id && n !== fn) names.add(n.id.name);
    if (n.type === "CatchClause") addPattern(n.param);
  });
  return names;
}

/**
 * Node types, operators and literal values in order. Names the function declares become #0, #1… by first use;
 * property names and outside names (imports, globals) stay as they are, so only true copies match.
 */
function normalize(fn: Node, ownName: string): string {
  const locals = localNames(fn);
  const numbers = new Map<string, number>();
  const parts: string[] = [];
  const name = (id: string) => {
    if (id === ownName) return "SELF";
    if (!locals.has(id)) return id;
    if (!numbers.has(id)) numbers.set(id, numbers.size);
    return `#${numbers.get(id)}`;
  };
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      parts.push("[");
      node.forEach(visit);
      parts.push("]");
      return;
    }
    if (!node || typeof node !== "object") return;
    const n = node as Record<string, unknown> & { type?: string };
    if (typeof n.type !== "string") return;
    if (n.type === "Identifier") {
      parts.push(name(n.name as string));
      return;
    }
    parts.push(n.type);
    if (typeof n.operator === "string") parts.push(n.operator);
    if ("value" in n && (typeof n.value === "string" || typeof n.value === "number" || typeof n.value === "boolean")) parts.push(JSON.stringify(n.value));
    for (const key of Object.keys(n)) {
      if (SHAPE_SKIP.has(key) || key === "type" || key === "operator" || key === "value") continue;
      const child = n[key] as { type?: string; name?: string } | undefined;
      // Non-computed property names are part of the shape verbatim.
      const isPropertyName = (key === "property" || key === "key") && !n.computed && child?.type === "Identifier";
      if (isPropertyName) parts.push(`.${child.name}`);
      else visit(child);
    }
  };
  visit((fn as { params?: unknown }).params);
  visit((fn as { body?: unknown }).body);
  return parts.join(" ");
}
