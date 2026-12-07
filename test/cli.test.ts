import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { main, type CliIO } from "../src/cli.js";
import { cleanup, makeRepo, read, runGit } from "./helpers.js";

after(cleanup);

const SLOPPY = "export function a(x: { id: number }) {\n  console.log('x', x.id);\n  try {\n    run();\n  } catch {}\n  return x;\n}\ndeclare function run(): void;\n";

function io(cwd: string, opts: { tty?: boolean; stdin?: string; answer?: boolean } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const value: CliIO = {
    cwd,
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    isTTY: opts.tty ?? false,
    readStdin: () => opts.stdin ?? "",
    confirm: async (q) => {
      asked.push(q);
      return opts.answer ?? false;
    },
    env: { NO_COLOR: "1" },
  };
  return { io: value, out: () => out.join(""), err: () => err.join(""), asked };
}

describe("fixslop CLI", () => {
  it("lists findings and exits 1 when some remain", async () => {
    const root = makeRepo({}, { "src/a.ts": SLOPPY });
    const t = io(root);
    assert.equal(await main(["--base", "main"], t.io), 1);
    assert.match(t.out(), /^fixslop · 1 file vs main \([0-9a-f]{7}\) · 3 findings \(1 safe to fix\)/);
    assert.match(t.out(), /src\/a\.ts:2 +console\.log left in non-test code +safe fix: remove/);
    assert.match(t.out(), /Next: {2}fixslop --fix {3}apply 1 safe fix/);
  });

  it("exits 0 with nothing to report", async () => {
    const t = io(makeRepo({}, { "src/a.ts": "const a = 1;\nexport default a;\n" }));
    assert.equal(await main(["--base", "main"], t.io), 0);
    assert.match(t.out(), /no leftovers found/);
  });

  it("--fix asks before changing files, and does nothing on no", async () => {
    const root = makeRepo({}, { "src/a.ts": SLOPPY });
    const t = io(root, { tty: true, answer: false });
    assert.equal(await main(["--base", "main", "--fix"], t.io), 1);
    assert.match(t.asked[0] ?? "", /Apply 1 safe fix to 1 file\? \[y\/N\]/);
    assert.match(t.out(), /^-  console\.log\('x', x\.id\);$/m);
    assert.equal(read(root, "src/a.ts"), SLOPPY);
  });

  it("--fix applies after yes and lists what's left", async () => {
    const root = makeRepo({}, { "src/a.ts": SLOPPY });
    const t = io(root, { tty: true, answer: true });
    assert.equal(await main(["--base", "main", "--fix"], t.io), 1);
    assert.doesNotMatch(read(root, "src/a.ts"), /console\.log/);
    assert.match(t.out(), /applied 1 safe fix in 1 file/);
    assert.match(t.out(), /Left for you to review \(2\)/);
  });

  it("--fix without a terminal needs --yes; --dry-run changes nothing", async () => {
    const root = makeRepo({}, { "src/a.ts": SLOPPY });
    const noTty = io(root);
    assert.equal(await main(["--base", "main", "--fix"], noTty.io), 2);
    assert.match(noTty.err(), /Add --yes/);
    assert.equal(await main(["--base", "main", "--fix", "--dry-run"], io(root).io), 1);
    assert.equal(read(root, "src/a.ts"), SLOPPY);
    assert.equal(await main(["--base", "main", "--fix", "--yes"], io(root).io), 1);
    assert.doesNotMatch(read(root, "src/a.ts"), /console\.log/);
  });

  it("--json, --score and --only", async () => {
    const t = io(makeRepo({}, { "src/a.ts": SLOPPY }));
    assert.equal(await main(["--base", "main", "--json", "--score", "--only", "debug-leftover"], t.io), 1);
    const json = JSON.parse(t.out());
    assert.equal(json.findings.length, 1);
    assert.equal(json.findings[0].kind, "safe");
    assert.equal(json.findings[0].replacement, "");
    assert.equal(typeof json.score, "number");
  });

  it("--sarif writes SARIF 2.1.0 with rules, locations and fixes", async () => {
    const t = io(makeRepo({}, { "src/a.ts": SLOPPY }));
    assert.equal(await main(["--base", "main", "--sarif"], t.io), 1);
    const sarif = JSON.parse(t.out());
    assert.equal(sarif.version, "2.1.0");
    const run = sarif.runs[0];
    assert.equal(run.tool.driver.name, "fixslop");
    assert.equal(run.tool.driver.rules.length, 9);
    const log = run.results.find((r: { ruleId: string }) => r.ruleId === "debug-leftover");
    assert.deepEqual(log.locations[0].physicalLocation.region, { startLine: 2, endLine: 2 });
    assert.equal(run.tool.driver.rules[log.ruleIndex].id, "debug-leftover");
    assert.equal(log.fixes[0].artifactChanges[0].replacements[0].insertedContent.text, "");
    assert.equal(await main(["--sarif", "--json"], io(".").io), 2);
  });

  it("explains bad usage with exit code 2", async () => {
    const root = makeRepo({}, {});
    for (const args of [["--nope"], ["--yes"], ["--staged", "--base", "main"], ["--only", "made-up"], ["--base", "no-such-branch"], ["--hook", "vim"]]) {
      const t = io(root);
      assert.equal(await main(args, t.io), 2, args.join(" "));
      assert.match(t.err(), /^fixslop: /);
    }
  });

  it("--list-detectors, --help and --version", async () => {
    const t = io(".");
    await main(["--list-detectors"], t.io);
    assert.equal(t.out().trim().split("\n").length, 9);
    const h = io(".");
    await main(["--help"], h.io);
    assert.match(h.out(), /Usage\n {2}fixslop \[paths\.\.\.\] \[options\]/);
  });
});

describe("--hook claude", () => {
  const event = (root: string, file: string) => JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Edit", cwd: root, tool_input: { file_path: join(root, file) } });

  it("fixes the edited file and reports the rest to the agent with exit 2", async () => {
    const root = makeRepo({}, { "src/a.ts": SLOPPY }, { uncommitted: true });
    const t = io(root, { stdin: event(root, "src/a.ts") });
    assert.equal(await main(["--hook", "claude"], t.io), 2);
    assert.doesNotMatch(read(root, "src/a.ts"), /console\.log/);
    assert.match(t.err(), /fixslop found 2 leftovers in .*src[\\/]a\.ts/);
    assert.match(t.err(), /- line \d+: empty catch hides errors/);
  });

  it("exits 0 quietly when the file is clean or the event has no file", async () => {
    const root = makeRepo({}, { "src/b.ts": "const b = 1;\nconsole.error(b);\nexport default b;\n" }, { uncommitted: true });
    const clean = io(root, { stdin: event(root, "src/b.ts") });
    assert.equal(await main(["--hook", "claude"], clean.io), 0);
    assert.equal(clean.err(), "");
    assert.equal(await main(["--hook", "claude"], io(root, { stdin: '{"tool_input":{}}' }).io), 0);
  });
});

describe("--install-hook", () => {
  it("installs a pre-commit hook that blocks commits with staged leftovers", async () => {
    const root = makeRepo({}, {});
    const t = io(root);
    assert.equal(await main(["--install-hook"], t.io), 0);
    const hook = join(root, ".git", "hooks", "pre-commit");
    assert.match(readFileSync(hook, "utf8"), /fixslop --staged --quiet/);
    if (process.platform !== "win32") assert.ok(statSync(hook).mode & 0o100, "executable");
    const again = io(root);
    assert.equal(await main(["--install-hook"], again.io), 0);
    assert.match(again.out(), /already installed/);
  });

  it("never overwrites someone else's hook", async () => {
    const root = makeRepo({}, {});
    const hook = join(root, ".git", "hooks", "pre-commit");
    writeFileSync(hook, "#!/bin/sh\nnpm test\n");
    const t = io(root);
    assert.equal(await main(["--install-hook"], t.io), 2);
    assert.match(t.err(), /already exists.*won't overwrite/s);
    assert.equal(readFileSync(hook, "utf8"), "#!/bin/sh\nnpm test\n");
  });

  it("the installed hook runs and blocks a commit with leftovers", { skip: process.platform === "win32" && "sh hooks" }, async () => {
    const root = makeRepo({}, {});
    await main(["--install-hook"], io(root).io);
    // Point the hook at this build instead of a global install.
    const hook = join(root, ".git", "hooks", "pre-commit");
    const bin = join(process.cwd(), "dist", "src", "bin.js");
    writeFileSync(hook, readFileSync(hook, "utf8").replace("command -v fixslop >/dev/null 2>&1", "false").replace("npx --no-install fixslop", `node "${bin}"`));
    chmodSync(hook, 0o755);
    writeFileSync(join(root, "a.js"), "function a(x) {\n  console.log(x);\n  return x;\n}\nmodule.exports = { a };\n");
    runGit(root, "add", "a.js");
    assert.throws(() => execFileSync("git", ["commit", "-q", "-m", "x"], { cwd: root, stdio: "pipe" }), /leftovers in staged changes/);
    writeFileSync(join(root, "a.js"), "function a(x) {\n  return x;\n}\nmodule.exports = { a };\n");
    runGit(root, "add", "a.js");
    execFileSync("git", ["commit", "-q", "-m", "clean"], { cwd: root, stdio: "pipe" });
    assert.ok(existsSync(hook));
  });
});

describe("--hook codex, gemini, cursor", () => {
  it("codex: reads the files from an apply_patch event and reports with exit 2", async () => {
    const root = makeRepo({}, { "src/a.ts": SLOPPY }, { uncommitted: true });
    const patch = "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-x\n+y\n*** End Patch\n";
    const t = io(root, { stdin: JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "apply_patch", cwd: root, tool_input: { command: patch } }) });
    assert.equal(await main(["--hook", "codex"], t.io), 2);
    assert.doesNotMatch(read(root, "src/a.ts"), /console\.log/);
    assert.match(t.err(), /fixslop found 2 leftovers in src\/a\.ts/);
  });

  it("gemini: reports through additionalContext JSON with exit 0", async () => {
    const root = makeRepo({}, { "src/a.ts": SLOPPY }, { uncommitted: true });
    const t = io(root, { stdin: JSON.stringify({ hook_event_name: "AfterTool", tool_name: "replace", cwd: root, tool_input: { file_path: join(root, "src/a.ts") } }) });
    assert.equal(await main(["--hook", "gemini"], t.io), 0);
    const out = JSON.parse(t.out());
    assert.equal(out.hookSpecificOutput.hookEventName, "AfterTool");
    assert.match(out.hookSpecificOutput.additionalContext, /empty catch hides errors/);
  });

  it("cursor: fixes the file, prints what's left, never blocks", async () => {
    const root = makeRepo({}, { "src/a.ts": SLOPPY }, { uncommitted: true });
    const t = io(root, { stdin: JSON.stringify({ hook_event_name: "afterFileEdit", workspace_roots: [root], file_path: join(root, "src/a.ts"), edits: [] }) });
    assert.equal(await main(["--hook", "cursor"], t.io), 0);
    assert.doesNotMatch(read(root, "src/a.ts"), /console\.log/);
    assert.match(t.err(), /empty catch hides errors/);
  });
});
