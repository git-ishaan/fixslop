import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { DETECTORS } from "./detectors/index.js";
import { applyPlan, planFixes, unifiedDiff, type FixPlan } from "./fix.js";
import { UserError, type Finding } from "./model.js";
import { scan, type ScanResult } from "./scan.js";

const { version } = createRequire(import.meta.url)("../../package.json") as { version: string };

const HELP = `fixslop ${version}
Find and fix AI leftovers in your changes: narrating comments, debug logs,
placeholders, swallowed errors, duplicate helpers and unused exports.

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
  -q, --quiet              Only print findings, no summary
      --plain              ASCII output without color
      --no-color           Disable color (NO_COLOR is respected too)
  -h, --help               Show this help
  -v, --version            Show the version

Agents
      --hook claude        Run as a Claude Code PostToolUse hook: read the event from stdin,
                           fix the edited file, report anything left for the agent

Exit codes: 0 nothing left to do · 1 findings remain · 2 usage or runtime error
Config: .fixslop.yml · ignore a line with // fixslop-ignore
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
  quiet: { type: "boolean", short: "q" },
  plain: { type: "boolean" },
  "no-color": { type: "boolean" },
  hook: { type: "string" },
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
    if (o.staged && o.base !== undefined) throw new UserError("--staged and --base can't be combined: staged changes are always compared with the last commit.");
    if ((o.yes || o["dry-run"]) && !o.fix) throw new UserError(`${o.yes ? "--yes" : "--dry-run"} only makes sense with --fix.`);
    const only = o.only?.split(",").map((s) => s.trim()).filter(Boolean);

    const result = scan({ cwd: io.cwd, base: o.base, staged: o.staged === true, all: o.all === true, paths: args.positionals, only });
    if (!o.fix) {
      if (o.json) io.stdout(`${JSON.stringify(toJson(result, undefined, o.score === true), null, 2)}\n`);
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

/**
 * Claude Code PostToolUse hook. Safe fixes are applied silently. Anything left is written to stderr with
 * exit code 2, which Claude Code shows to the agent so it can address it (or add // fixslop-ignore).
 */
async function runHook(kind: string, io: CliIO): Promise<number> {
  if (kind !== "claude") throw new UserError(`Unknown --hook "${kind}". Supported: claude.`);
  let event: unknown;
  try {
    event = JSON.parse(io.readStdin() || "{}");
  } catch {
    throw new UserError("--hook claude expects the hook event as JSON on stdin.");
  }
  const input = (event as { tool_input?: { file_path?: unknown } }).tool_input;
  const path = typeof input?.file_path === "string" ? input.file_path : undefined;
  if (!path) return 0;
  const cwd = typeof (event as { cwd?: unknown }).cwd === "string" ? ((event as { cwd: string }).cwd) : io.cwd;
  const result = scan({ cwd, paths: [path] });
  const plan = planFixes(result.scanned, result.findings);
  if (plan.files.length > 0) applyPlan(result.root, plan);
  const left = result.findings.filter((f) => !plan.files.some((p) => p.findings.includes(f)));
  if (left.length === 0) return 0;
  io.stderr(`fixslop found ${left.length} leftover${left.length === 1 ? "" : "s"} in ${path} to handle (or mark with // fixslop-ignore):\n`);
  for (const f of left) io.stderr(`- line ${f.line}: ${f.message}. ${f.reason}\n`);
  return 2;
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

