import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { scan, type ScanOptions } from "../src/scan.js";

const created: string[] = [];

export function cleanup(): void {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, stdio: "pipe", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });

function writeAll(root: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

/**
 * A throwaway git repository: `base` is committed on main, then a `feature` branch gets `branch`
 * (committed unless `uncommitted` is set). Returns the repo path.
 */
export function makeRepo(base: Record<string, string>, branch: Record<string, string> = {}, opts: { uncommitted?: boolean } = {}): string {
  const root = mkdtempSync(join(tmpdir(), "fixslop-test-"));
  created.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "test");
  git(root, "config", "commit.gpgsign", "false");
  writeAll(root, { ".gitkeep": "", ...base });
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  git(root, "switch", "-q", "-c", "feature");
  writeAll(root, branch);
  if (!opts.uncommitted && Object.keys(branch).length > 0) {
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "feature");
  }
  return root;
}

/** Scan a repo built from `base` + `branch` and return its findings. */
export function findingsFor(base: Record<string, string>, branch: Record<string, string>, opts: Partial<ScanOptions> = {}) {
  const root = makeRepo(base, branch);
  return scan({ cwd: root, base: "main", ...opts }).findings;
}

export const read = (root: string, path: string) => readFileSync(join(root, path), "utf8");
export const runGit = git;
