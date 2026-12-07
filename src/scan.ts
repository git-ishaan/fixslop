import { realpathSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { loadConfig, type Config } from "./config.js";
import { DETECTOR_IDS, DETECTORS } from "./detectors/index.js";
import { changedLines, listFiles, repoRoot, type ChangedLines } from "./git.js";
import { isIgnored, readIgnores } from "./ignore.js";
import { learnConventions } from "./learn.js";
import { UserError, type Finding, type ScannedFile } from "./model.js";
import { createRepo, isScannable, loadSource } from "./repo.js";

export interface ScanOptions {
  cwd: string;
  /** Compare against this branch or commit (default: the remote default branch). */
  base?: string | undefined;
  /** Scan staged changes only (pre-commit). */
  staged?: boolean;
  /** Scan whole files instead of changed lines. */
  all?: boolean;
  /** Limit the scan to these paths (relative to cwd). */
  paths?: string[] | undefined;
  /** Run only these detectors. */
  only?: string[] | undefined;
}

export interface ScanResult {
  root: string;
  /** What changed lines were compared against, for the summary. */
  base: string;
  config: Config;
  scanned: ScannedFile[];
  /** Files that were in scope but couldn't be parsed. */
  skipped: string[];
  findings: Finding[];
  learned: Map<string, string>;
  /** Lines in scope (changed lines, or whole files with --all). */
  linesInScope: number;
}

export function scan(opts: ScanOptions): ScanResult {
  const root = repoRoot(opts.cwd);
  const config = loadConfig(root, DETECTOR_IDS);
  for (const id of opts.only ?? []) {
    if (!DETECTOR_IDS.includes(id)) throw new UserError(`Unknown detector "${id}". Detectors: ${DETECTOR_IDS.join(", ")}.`);
  }

  let targets: ChangedLines;
  let base: string;
  if (opts.all) {
    targets = new Map(listFiles(root).map((p) => [p, "all" as const]));
    base = "whole files";
  } else {
    ({ lines: targets, base } = changedLines(root, { base: opts.base, staged: opts.staged === true }));
  }
  if (opts.paths && opts.paths.length > 0) {
    // Compare real paths: the repo root from git has symlinks resolved (e.g. /var → /private/var on macOS).
    const wanted = opts.paths.map((p) => relative(root, realPath(resolve(opts.cwd, p))).split(sep).join("/"));
    for (const w of wanted) if (w.startsWith("..")) throw new UserError(`${w} is outside the repository at ${root}.`);
    targets = new Map([...targets].filter(([p]) => wanted.some((w) => p === w || p.startsWith(`${w}/`) || w === "")));
  }

  const scanned: ScannedFile[] = [];
  const skipped: string[] = [];
  for (const [path, lines] of [...targets].sort(([a], [b]) => a.localeCompare(b))) {
    if (!isScannable(path, config)) continue;
    const file = loadSource(root, path, lines, config);
    if (file) scanned.push(file);
    else skipped.push(path);
  }

  const enabled = (id: string) => config.detectors[id] !== false && (opts.only === undefined || opts.only.includes(id));
  const repo = createRepo(root, () => listFiles(root), scanned, config);
  if (config.learn && scanned.length > 0 && !opts.all) learnConventions(repo, enabled);

  const findings: Finding[] = [];
  for (const file of scanned) {
    const ignores = readIgnores(file);
    if (ignores.file) continue;
    for (const d of DETECTORS) {
      if (!enabled(d.id) || repo.learned.has(d.id)) continue;
      const found = file.lang === "js" ? d.detect(file, repo) : (d.python?.(file) ?? []);
      for (const f of found) if (!isIgnored(f, ignores)) findings.push(f);
    }
  }
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.detector.localeCompare(b.detector));
  const linesInScope = scanned.reduce((sum, f) => sum + f.changed.size, 0);
  return { root, base, config, scanned, skipped, findings, learned: repo.learned, linesInScope };
}

function realPath(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return p; // a path that doesn't exist (yet) is compared as given
  }
}
