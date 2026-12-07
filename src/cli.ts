import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createRequire } from "node:module";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { DETECTORS } from "./detectors/index.js";
import { applyPlan, planFixes, unifiedDiff, type FixPlan } from "./fix.js";
import { UserError, type Finding } from "./model.js";
import { toSarif } from "./sarif.js";
import { scan, type ScanResult } from "./scan.js";

const { version } = createRequire(import.meta.url)("../../package.json") as { version: string };

const HELP = `fixslop ${version}
Find and fix AI leftovers in your changes: narrating comments, debug logs,
commented-out code, skipped tests, placeholders, swallowed errors, duplicate
helpers and unused exports. JavaScript, TypeScript and Python.

Usage
  fixslop [paths...] [options]

  Scans the lines your branch changed (committed or not) against the default branch.
  Give paths to limit the scan to files or folders.

Examples
  fixslop                      list findings in this branch
  fixslop --fix                preview safe fixes, then apply them after you confirm
  fixslop --fix --yes          apply safe fixes without asking (CI, scripts, agents)
  fixslop src --all            scan whole files under src/, not just changed lines
  fixslop --staged             scan staged changes (pre-commit)

Scan
      --base <ref>         Compare against this branch or commit (default: origin/HEAD, main or master)
      --staged             Only staged changes
      --all                Whole files instead of changed lines
      --only <ids>         Run only these detectors (comma-separated)
      --list-detectors     Show every detector and exit

Fix
      --fix                Apply safe fixes. Shows the diff first and asks to confirm.
  -y, --yes                Don't ask (required when there's no terminal)
      --dry-run            Show the fix diff without changing files

Output
      --score              Also print findings per 1,000 changed lines
      --json               Machine-readable output
      --sarif              SARIF 2.1.0 output (GitHub code scanning and other CI tools)
  -q, --quiet              Only print findings, no summary
      --plain              ASCII output without color
      --no-color           Disable color (NO_COLOR is respected too)
  -h, --help               Show this help
  -v, --version            Show the version

Agents and git
      --hook <agent>       Run as an agent's after-edit hook: read the event from stdin, fix the
                           edited file, report anything left. Agents: claude, codex, gemini, cursor
      --install-hook       Install a git pre-commit hook that checks staged changes

Exit codes: 0 nothing left to do · 1 findings remain · 2 usage or runtime error
Config: .fixslop.yml · ignore a line with // fixslop-ignore (# fixslop-ignore in Python)
Docs: https://github.com/git-ishaan/fixslop/blob/main/docs/guide.md`;

const OPTIONS = {
  base: { type: "string" },
  staged: { type: "boolean" },
  all: { type: "boolean" },
  only: { type: "string" },
  "list-detectors": { type: "boolean" },
  fix: { type: "boolean" },
  yes: { type: "boolean", short: "y" },
  "dry-run": { type: "boolean" },
  score: { type: "boolean" },
  json: { type: "boolean" },
  sarif: { type: "boolean" },
  quiet: { type: "boolean", short: "q" },
  plain: { type: "boolean" },
  "no-color": { type: "boolean" },
  hook: { type: "string" },
  "install-hook": { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
} as const;

export interface CliIO {
  cwd: string;
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  isTTY: boolean;
  readStdin: () => string;
  confirm: (question: string) => Promise<boolean>;
  env: NodeJS.ProcessEnv;
}

export async function main(argv: string[], io: CliIO = processIO()): Promise<number> {
  let args: ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>;
  try {
    args = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (err) {
    io.stderr(`fixslop: ${(err as Error).message}\nRun fixslop --help for usage.\n`);
    return 2;
  }
  const o = args.values;
  const color = !o.plain && !o["no-color"] && !io.env.NO_COLOR && io.isTTY;
  const ui = new Ui(color, o.plain === true, io);

  if (o.help) return ui.print(HELP), 0;
  if (o.version) return ui.print(version), 0;
  if (o["list-detectors"]) {
    for (const d of DETECTORS) ui.print(`${d.id.padEnd(20)}${d.description}`);
    return 0;
  }

  try {
    if (o.hook !== undefined) return await runHook(o.hook, io);
    if (o["install-hook"]) return installHook(io, ui);
    if (o.sarif && (o.json || o.fix)) throw new UserError(`--sarif can't be combined with ${o.json ? "--json" : "--fix"}.`);
    if (o.staged && o.base !== undefined) throw new UserError("--staged and --base can't be combined: staged changes are always compared with the last commit.");
    if ((o.yes || o["dry-run"]) && !o.fix) throw new UserError(`${o.yes ? "--yes" : "--dry-run"} only makes sense with --fix.`);
    const only = o.only?.split(",").map((s) => s.trim()).filter(Boolean);

    const result = scan({ cwd: io.cwd, base: o.base, staged: o.staged === true, all: o.all === true, paths: args.positionals, only });
    if (!o.fix) {
      if (o.sarif) io.stdout(`${JSON.stringify(toSarif(result, version), null, 2)}\n`);
      else if (o.json) io.stdout(`${JSON.stringify(toJson(result, undefined, o.score === true), null, 2)}\n`);
      else ui.report(result, o.quiet === true, o.score === true);
      return result.findings.length > 0 ? 1 : 0;
    }

    const plan = planFixes(result.scanned, result.findings);
    const fixable = plan.files.reduce((n, p) => n + p.findings.length, 0);
    if (fixable === 0) {
      if (o.json) io.stdout(`${JSON.stringify(toJson(result, { applied: 0, deferred: 0 }, o.score === true), null, 2)}\n`);
      else {
        ui.report(result, o.quiet === true, o.score === true);
        ui.print("\n  Nothing safe to fix automatically.");
      }
      return result.findings.length > 0 ? 1 : 0;
    }

    if (!o.json) for (const p of plan.files) ui.print(`${unifiedDiff(p, color)}\n`);
    if (o["dry-run"]) {
      if (!o.json) ui.print(`  ${fixable} safe fix${fixable === 1 ? "" : "es"} shown (dry run, nothing changed).`);
      else io.stdout(`${JSON.stringify(toJson(result, { applied: 0, deferred: plan.deferred.length }, o.score === true), null, 2)}\n`);
      return 1;
    }
    let go = o.yes === true;
    if (!go) {
      if (!io.isTTY) throw new UserError("--fix needs confirmation, but there's no terminal to ask. Add --yes to apply without asking.");
      go = await io.confirm(`Apply ${fixable} safe fix${fixable === 1 ? "" : "es"} to ${plan.files.length} file${plan.files.length === 1 ? "" : "s"}? [y/N] `);
    }
    if (!go) {
      ui.print("  No changes made.");
      return 1;
    }
    applyPlan(result.root, plan);
    // Scan again: removing a line can expose a new finding (a comment that now narrates the next line).
    const after = scan({ cwd: io.cwd, base: o.base, staged: o.staged === true, all: o.all === true, paths: args.positionals, only });
    const left = after.findings;
    const newlySafe = left.filter((f) => f.kind === "safe").length;
    if (o.json) {
      io.stdout(`${JSON.stringify(toJson(after, { applied: fixable, deferred: newlySafe }, o.score === true), null, 2)}\n`);
    } else {
      ui.print(`  ${ui.green("✓")} applied ${fixable} safe fix${fixable === 1 ? "" : "es"} in ${plan.files.length} file${plan.files.length === 1 ? "" : "s"}`);
      if (newlySafe > 0) ui.print(`  ${newlySafe} more safe fix${newlySafe === 1 ? "" : "es"} became possible; run fixslop --fix again to apply ${newlySafe === 1 ? "it" : "them"}.`);
      if (left.length > 0) {
        ui.print(`\n  Left for you to review (${left.length}):`);
        ui.findings(left);
      }
    }
    return left.length > 0 ? 1 : 0;
  } catch (err) {
    if (err instanceof UserError) {
      io.stderr(`fixslop: ${err.message}\n`);
      return 2;
    }
    io.stderr(`fixslop: unexpected error: ${(err as Error).stack ?? String(err)}\nPlease report this at https://github.com/git-ishaan/fixslop/issues\n`);
    return 2;
  }
}

const HOOK_AGENTS = ["claude", "codex", "gemini", "cursor"];

/** Paths of the files an agent's hook event says were edited. */
function editedPaths(kind: string, event: Record<string, unknown>): string[] {
  if (kind === "cursor") return typeof event.file_path === "string" ? [event.file_path] : [];
  const input = (event.tool_input ?? {}) as Record<string, unknown>;
  if (typeof input.file_path === "string") return [input.file_path];
  // Codex edits files with apply_patch; the patch names every file it adds or updates.
  if (kind === "codex" && typeof input.command === "string") {
    return [...input.command.matchAll(/^\*\*\* (?:Add File|Update File|Move to): (.+)$/gm)].map((m) => (m[1] as string).trim());
  }
  return [];
}

/**
 * After-edit hook for coding agents. Safe fixes are applied silently. What's left is reported the way each agent
 * shows it to the model: stderr with exit code 2 (Claude Code PostToolUse, Codex PostToolUse), JSON additionalContext
 * (Gemini CLI AfterTool), or stderr with exit 0 for Cursor's afterFileEdit, which has no documented way to reply.
 */
async function runHook(kind: string, io: CliIO): Promise<number> {
  if (!HOOK_AGENTS.includes(kind)) throw new UserError(`Unknown --hook "${kind}". Supported: ${HOOK_AGENTS.join(", ")}.`);
  let event: Record<string, unknown>;
  try {
    event = JSON.parse(io.readStdin() || "{}") as Record<string, unknown>;
  } catch {
    throw new UserError(`--hook ${kind} expects the hook event as JSON on stdin.`);
  }
  const paths = editedPaths(kind, event);
  if (paths.length === 0) return 0;
  const roots = event.workspace_roots;
  const cwd = typeof event.cwd === "string" ? event.cwd : Array.isArray(roots) && typeof roots[0] === "string" ? roots[0] : io.cwd;
  const result = scan({ cwd, paths });
  const plan = planFixes(result.scanned, result.findings);
  if (plan.files.length > 0) applyPlan(result.root, plan);
  const left = result.findings.filter((f) => !plan.files.some((p) => p.findings.includes(f)));
  if (left.length === 0) return 0;
  const where = paths.length === 1 ? paths[0] : `${paths.length} files`;
  const lines = [`fixslop found ${left.length} leftover${left.length === 1 ? "" : "s"} in ${where} to handle (or mark with a fixslop-ignore comment):`];
  for (const f of left) lines.push(`- ${paths.length === 1 ? "" : `${f.file} `}line ${f.line}: ${f.message}. ${f.reason}`);
  const message = `${lines.join("\n")}\n`;
  if (kind === "gemini") {
    io.stdout(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "AfterTool", additionalContext: message } })}\n`);
    return 0;
  }
  io.stderr(message);
  return kind === "cursor" ? 0 : 2;
}

const HOOK_MARKER = "# Installed by fixslop --install-hook.";
const PRE_COMMIT = `#!/bin/sh
${HOOK_MARKER} Checks staged changes for AI leftovers.
# Skip it once with: git commit --no-verify
if command -v fixslop >/dev/null 2>&1; then
  fixslop --staged --quiet
else
  npx --no-install fixslop --staged --quiet
fi
status=$?
if [ "$status" -eq 1 ]; then
  echo "fixslop: leftovers in staged changes. Run fixslop --fix to apply the safe fixes, then git add and commit again." >&2
fi
exit $status
`;

/** Writes the git pre-commit hook (honoring core.hooksPath). Never overwrites a hook someone else wrote. */
function installHook(io: CliIO, ui: Ui): number {
  let hookPath: string;
  try {
    hookPath = resolve(io.cwd, execFileSync("git", ["rev-parse", "--git-path", "hooks/pre-commit"], { cwd: io.cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim());
  } catch {
    throw new UserError("Not inside a git repository. Run --install-hook from your project's folder.");
  }
  if (existsSync(hookPath)) {
    const current = readFileSync(hookPath, "utf8");
    if (current.includes(HOOK_MARKER)) return ui.print(`fixslop pre-commit hook is already installed at ${hookPath}`), 0;
    throw new UserError(`A pre-commit hook already exists at ${hookPath}. fixslop won't overwrite it. Add this line to it instead:\n  fixslop --staged --quiet || exit 1`);
  }
  mkdirSync(dirname(hookPath), { recursive: true });
  writeFileSync(hookPath, PRE_COMMIT);
  chmodSync(hookPath, 0o755);
  ui.print(`${ui.green("✓")} installed the pre-commit hook at ${hookPath}`);
  ui.print("  Every commit now checks the staged lines. Skip it once with git commit --no-verify; delete the file to remove it.");
  return 0;
}

function toJson(result: ScanResult, fix: { applied: number; deferred: number } | undefined, score: boolean) {
  return {
    version,
    base: result.base,
    files: result.scanned.length,
    linesInScope: result.linesInScope,
    findings: result.findings.map((f) => ({
      detector: f.detector,
      file: f.file,
      line: f.line,
      endLine: f.endLine,
      kind: f.kind,
      message: f.message,
      reason: f.reason,
      ...(f.edit ? { replacement: f.edit.text } : {}),
    })),
    learned: Object.fromEntries(result.learned),
    skipped: result.skipped,
    ...(fix ? { fix } : {}),
    ...(score ? { score: scoreOf(result) } : {}),
  };
}

/** Findings per 1,000 lines in scope. Off by default; it's a trend number, not a grade. */
const scoreOf = (r: ScanResult) => (r.linesInScope === 0 ? 0 : Math.round((r.findings.length / r.linesInScope) * 10000) / 10);

const ACTION_LABEL: Record<string, string> = {
  "narrating-comment": "safe fix: remove",
  "debug-leftover": "safe fix: remove",
  "pointless-rethrow": "safe fix: unwrap",
  "commented-out-code": "safe fix: remove",
};

class Ui {
  constructor(
    private color: boolean,
    private plain: boolean,
    private io: CliIO,
  ) {}

  private paint = (code: string, s: string) => (this.color ? `\x1b[${code}m${s}\x1b[0m` : s);
  bold = (s: string) => this.paint("1", s);
  dim = (s: string) => this.paint("2", s);
  green = (s: string) => this.paint("32", s);
  yellow = (s: string) => this.paint("33", s);

  print(s: string) {
    this.io.stdout(`${this.plain ? toAscii(s) : s}\n`);
  }

  label(f: Finding): string {
    if (f.kind === "safe") return this.green(ACTION_LABEL[f.detector] ?? "safe fix");
    if (f.kind === "suggestion") return this.yellow("suggestion");
    return "review";
  }

  findings(list: Finding[]) {
    const where = list.map((f) => `${f.file}:${f.line}`);
    const width = Math.min(48, Math.max(...where.map((w) => w.length)));
    const msgWidth = Math.min(64, Math.max(...list.map((f) => f.message.length)));
    list.forEach((f, i) => {
      this.print(`  ${(where[i] as string).padEnd(width)}  ${f.message.padEnd(msgWidth)}  ${this.label(f)}`);
      this.print(`  ${"".padEnd(width)}  ${this.dim(f.reason)}`);
    });
  }

  report(r: ScanResult, quiet: boolean, score: boolean) {
    const safe = r.findings.filter((f) => f.kind === "safe").length;
    if (!quiet) {
      const files = `${r.scanned.length} ${r.scanned.length === 1 ? "file" : "files"}`;
      const summary = r.findings.length === 0 ? this.green("no leftovers found") : `${r.findings.length} finding${r.findings.length === 1 ? "" : "s"}${safe ? ` (${safe} safe to fix)` : ""}`;
      this.print(`${this.bold("fixslop")} · ${files} vs ${r.base} · ${summary}`);
      for (const [, why] of r.learned) this.print(this.dim(`  learned: ${why}`));
      for (const s of r.skipped) this.print(this.dim(`  skipped ${s}: couldn't be parsed`));
      if (r.config.source) this.print(this.dim(`  config: ${r.config.source}`));
      if (r.findings.length > 0) this.print("");
    }
    if (r.findings.length > 0) this.findings(r.findings);
    if (score) this.print(`\n  score: ${scoreOf(r)} findings per 1,000 changed lines (${r.linesInScope} lines)`);
    if (!quiet && safe > 0) this.print(`\n  Next:  fixslop --fix   apply ${safe} safe fix${safe === 1 ? "" : "es"} (preview first)`);
  }
}

const ASCII: Record<string, string> = { "·": "-", "…": "...", "✓": "ok", "—": "-", "–": "-", "→": "->" };
const toAscii = (s: string) => s.replace(/[·…✓—–→]/g, (c) => ASCII[c] ?? c);

function processIO(): CliIO {
  return {
    cwd: process.cwd(),
    stdout: (s) => process.stdout.write(s),
    stderr: (s) => process.stderr.write(s),
    isTTY: process.stdout.isTTY === true && process.stdin.isTTY === true,
    readStdin: () => {
      try {
        return readFileSync(0, "utf8");
      } catch {
        return "";
      }
    },
    confirm: async (q) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const answer = await rl.question(q);
      rl.close();
      return /^y(es)?$/i.test(answer.trim());
    },
    env: process.env,
  };
}

