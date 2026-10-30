import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { globToRegExp } from "../src/config.js";
import { applyPlan, planFixes, unifiedDiff } from "../src/fix.js";
import { parseUnifiedDiff } from "../src/git.js";
import { scan } from "../src/scan.js";
import { cleanup, makeRepo, read, runGit } from "./helpers.js";

after(cleanup);

const SLOPPY = "export function a(x: { id: number }) {\n  console.log('x', x.id);\n  return x;\n}\n";

describe("diff scope", () => {
  it("only reports changed lines (A1)", () => {
    const base = { "src/old.ts": "export function old(x: number) {\n  console.log(x);\n  return x;\n}\n", "src/a.ts": "export function a(x: number) {\n  return x;\n}\n" };
    const root = makeRepo(base, { "src/a.ts": "export function a(x: number) {\n  console.log('new');\n  return x;\n}\n" });
    const r = scan({ cwd: root, base: "main", only: ["debug-leftover"] });
    assert.deepEqual(r.findings.map((f) => `${f.file}:${f.line}`), ["src/a.ts:2"]);
    assert.deepEqual(scan({ cwd: root, all: true, only: ["debug-leftover"] }).findings.map((f) => f.file), ["src/a.ts", "src/old.ts"]);
  });

  it("includes uncommitted edits and untracked files, and finds the base on its own", () => {
    const root = makeRepo({ "src/a.ts": "export const a = 1;\n" }, { "src/new.ts": SLOPPY }, { uncommitted: true });
    assert.deepEqual(scan({ cwd: root, only: ["debug-leftover"] }).findings.map((f) => f.file), ["src/new.ts"]);
  });

  it("--staged only sees what's staged", () => {
    const root = makeRepo({ "src/a.ts": "export const a = 1;\n" }, { "src/new.ts": SLOPPY, "src/other.ts": SLOPPY }, { uncommitted: true });
    runGit(root, "add", "src/new.ts");
    assert.deepEqual(scan({ cwd: root, staged: true, only: ["debug-leftover"] }).findings.map((f) => f.file), ["src/new.ts"]);
  });

  it("parses unified diffs with renames, deletions and zero-length hunks", () => {
    const diff = "diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1,0 +2,2 @@\n+a\n+b\n@@ -9 +11 @@\n-c\n+d\n@@ -20,3 +22,0 @@\n-e\ndiff --git a/gone.ts b/gone.ts\n--- a/gone.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n";
    assert.deepEqual([...(parseUnifiedDiff(diff).get("x.ts") ?? [])], [2, 3, 11]);
    assert.equal(parseUnifiedDiff(diff).has("gone.ts"), false);
  });
});

describe("ignores and config (A5)", () => {
  it("respects // fixslop-ignore on the line, the line before, per detector, and for the whole file", () => {
    const code = [
      "export function a(x: number) {",
      "  console.log(x); // fixslop-ignore",
      "  // fixslop-ignore debug-leftover -- kept for the demo",
      "  console.log('demo');",
      "  // fixslop-ignore narrating-comment",
      "  console.log('still reported');",
      "  return x;",
      "}",
      "",
    ].join("\n");
    const root = makeRepo({}, { "src/a.ts": code, "src/b.ts": `// fixslop-ignore-file\n${SLOPPY}` });
    assert.deepEqual(scan({ cwd: root, base: "main", only: ["debug-leftover"] }).findings.map((f) => `${f.file}:${f.line}`), ["src/a.ts:6"]);
  });

  it("reads .fixslop.yml: detectors, ignore, boundaries and tests", () => {
    const config = "detectors:\n  narrating-comment: false\nignore:\n  - generated/**\nboundaries:\n  - src/server/**\ntests:\n  - qa/**\n";
    const root = makeRepo({ ".fixslop.yml": config }, { "generated/x.ts": SLOPPY, "src/server/main.ts": SLOPPY, "qa/check.ts": SLOPPY, "src/a.ts": `${SLOPPY}// return the value\nexport const value = 1;\n` });
    const r = scan({ cwd: root, base: "main" });
    const relevant = r.findings.filter((f) => f.detector === "debug-leftover" || f.detector === "narrating-comment");
    assert.deepEqual(relevant.map((f) => `${f.file}:${f.detector}`), ["src/a.ts:debug-leftover"]);
    assert.equal(r.config.source, ".fixslop.yml");
  });

  it("explains config mistakes", () => {
    assert.throws(() => scan({ cwd: makeRepo({ ".fixslop.yml": "detectors:\n  nope: false\n" }), base: "main" }), /unknown detector "nope"/);
    assert.throws(() => scan({ cwd: makeRepo({ ".fixslop.yml": "colour: red\n" }), base: "main" }), /unknown setting "colour"/);
    assert.throws(() => scan({ cwd: makeRepo({ ".fixslop.yml": "learn: maybe\n" }), base: "main" }), /"learn" must be true or false/);
  });

  it("matches globs like gitignore-style patterns", () => {
    assert.ok(globToRegExp("generated/**").test("generated/a/b.ts"));
    assert.ok(globToRegExp("*.gen.ts").test("src/x.gen.ts"));
    assert.ok(globToRegExp("src/**/*.ts").test("src/a.ts"));
    assert.ok(!globToRegExp("src/*.ts").test("src/a/b.ts"));
  });
});

describe("repo-style learning (F5)", () => {
  it("stops flagging console.log when existing code logs on purpose", () => {
    const logger = Array.from({ length: 12 }, (_, i) => `export function f${i}() {\n  console.log('step ${i}');\n}\n`).join("");
    const r = scan({ cwd: makeRepo({ "src/log.ts": logger }, { "src/a.ts": SLOPPY }), base: "main" });
    assert.deepEqual(r.findings.filter((f) => f.detector === "debug-leftover"), []);
    assert.match([...r.learned.values()][0] ?? "", /console\.log 12 times/);
    const off = makeRepo({ "src/log.ts": logger, ".fixslop.yml": "learn: false\n" }, { "src/a.ts": SLOPPY });
    assert.equal(scan({ cwd: off, base: "main" }).findings.filter((f) => f.detector === "debug-leftover").length, 1);
  });
});

describe("--fix (A3, A4)", () => {
  it("previews and applies only safe fixes", () => {
    const code = "export function a(x: { id: number }) {\n  // return x\n  console.log('x', x.id);\n  try {\n    run();\n  } catch {}\n  return x;\n}\ndeclare function run(): void;\n";
    const root = makeRepo({}, { "src/a.ts": code });
    const r = scan({ cwd: root, base: "main" });
    const plan = planFixes(r.scanned, r.findings);
    const preview = unifiedDiff(plan.files[0]!);
    assert.match(preview, /^--- a\/src\/a\.ts\n\+\+\+ b\/src\/a\.ts\n@@ -1,/);
    assert.match(preview, /^-  console\.log\('x', x\.id\);$/m);
    assert.equal(read(root, "src/a.ts"), code, "preview doesn't touch files");
    applyPlan(r.root, plan);
    const after = read(root, "src/a.ts");
    assert.doesNotMatch(after, /console\.log/);
    assert.match(after, /catch \{\}/, "suggestions are never applied");
  });

  it("keeps the fixture project's tests passing after --fix", () => {
    const fixture = fileURLToPath(new URL("../../test/fixtures/project", import.meta.url));
    const root = makeRepo({});
    cpSync(fixture, root, { recursive: true });
    const r = scan({ cwd: root, base: "main" });
    assert.ok(r.findings.filter((f) => f.kind === "safe").length >= 4, "fixture has safe fixes to apply");
    applyPlan(r.root, planFixes(r.scanned, r.findings));
    execFileSync(process.execPath, ["--test"], { cwd: root, stdio: "pipe" });
    const again = scan({ cwd: root, base: "main" });
    assert.equal(again.findings.filter((f) => f.kind === "safe").length, 0, "nothing safe left after one pass");
  });

  it("keeps CRLF line endings", () => {
    const root = makeRepo({});
    writeFileSync(join(root, "a.js"), "function a(x) {\r\n  console.log(x);\r\n  return x;\r\n}\r\nmodule.exports = { a };\r\n");
    const r = scan({ cwd: root, base: "main", only: ["debug-leftover"] });
    applyPlan(r.root, planFixes(r.scanned, r.findings));
    assert.equal(read(root, "a.js"), "function a(x) {\r\n  return x;\r\n}\r\nmodule.exports = { a };\r\n");
  });
});
