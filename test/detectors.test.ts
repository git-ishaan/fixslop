import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { cleanup, findingsFor } from "./helpers.js";

after(cleanup);

/** Findings of one detector when `code` is added to a new file. */
const added = (detector: string, code: string, path = "src/a.ts", extra: Record<string, string> = {}) =>
  findingsFor(extra, { [path]: code }, { only: [detector] });

describe("narrating-comment", () => {
  it("flags comments that only repeat the next statement (safe: remove)", () => {
    const f = added("narrating-comment", "let count = 0;\n// increment the count\ncount++;\n// return the total\nexport function t(total: number) {\n  return total;\n}\n");
    assert.deepEqual(f.map((x) => [x.line, x.kind]), [[2, "safe"]]);
    assert.equal(f[0]?.edit?.text, "");
  });

  it("flags 'return the sum' above return sum", () => {
    const f = added("narrating-comment", "export function s(a: number[]) {\n  let sum = 0;\n  // return the sum\n  return sum;\n}\n");
    assert.equal(f.length, 1);
  });

  it("keeps comments that explain why, add information, or are part of a block", () => {
    const code = [
      "let count = 0;",
      "// increment because the API is 1-based",
      "count++;",
      "// retry three times before giving up",
      "count++;",
      "// first line of a block",
      "// increment the count",
      "count++;",
      "// eslint-disable-next-line no-plusplus",
      "count++;",
      "",
    ].join("\n");
    assert.deepEqual(added("narrating-comment", code), []);
  });
});

describe("placeholder", () => {
  it("flags placeholder comments and not-implemented stubs (review)", () => {
    const f = added("placeholder", "export function a() {\n  // ... rest of implementation\n}\nexport function b() {\n  throw new Error('Not implemented');\n}\n// TODO: implement caching\n");
    assert.deepEqual(f.map((x) => [x.line, x.kind]), [[2, "review"], [5, "review"], [7, "review"]]);
    assert.equal(f[0]?.edit, undefined);
  });

  it("doesn't mistake prose about code for a placeholder", () => {
    assert.deepEqual(added("placeholder", "/** Learns the repository's own style from unchanged code, so existing code isn't flagged. */\nexport const x = 1;\n"), []);
    assert.deepEqual(added("placeholder", "// Set up the temp directories first, so the directories\n// are available to the rest of the code.\nexport const y = 1;\n"), []);
  });

  it("ignores ordinary TODOs, spread syntax and real errors", () => {
    assert.deepEqual(added("placeholder", "// TODO: add tests for edge cases\nexport const a = (x: number[]) => [...x];\nexport function c() {\n  throw new Error('invalid input');\n}\n"), []);
  });
});

describe("swallowed-error", () => {
  it("flags empty catches and log-only catches with a rethrow suggestion", () => {
    const f = added("swallowed-error", "export function a() {\n  try {\n    run();\n  } catch {}\n}\nexport function b() {\n  try {\n    run();\n  } catch (e) {\n    console.error(e);\n  }\n}\ndeclare function run(): void;\n");
    assert.deepEqual(f.map((x) => [x.line, x.kind]), [[4, "suggestion"], [9, "suggestion"]]);
    assert.equal(f[0]?.edit?.text, "  } catch (error) {\n    throw error;\n  }\n");
    assert.match(f[1]?.edit?.text ?? "", /console\.error\(e\);\n {4}throw e;/);
  });

  it("allows catches that explain themselves, handle the error, or sit in CLI code", () => {
    const code = "try { run(); } catch { /* optional feature */ }\ntry { run(); } catch (e) { report(e); return; }\ndeclare function run(): void;\ndeclare function report(e: unknown): void;\n";
    assert.deepEqual(added("swallowed-error", code), []);
    assert.deepEqual(added("swallowed-error", "try { run(); } catch (e) { console.error(e); }\ndeclare function run(): void;\n", "bin/tool.ts"), []);
  });
});

describe("pointless-rethrow", () => {
  it("unwraps try/catch that rethrows unchanged (safe)", () => {
    const f = added("pointless-rethrow", "export async function a(u: string) {\n  try {\n    const r = await fetch(u);\n    return r.json();\n  } catch (err) {\n    throw err;\n  }\n}\n");
    assert.equal(f[0]?.kind, "safe");
    assert.equal(f[0]?.edit?.text, "  const r = await fetch(u);\n  return r.json();\n");
  });

  it("is only a review when unwrapping could change scoping or strings", () => {
    const clash = "export function a() {\n  const r = 1;\n  try {\n    const r = 2;\n    use(r);\n  } catch (e) {\n    throw e;\n  }\n  return r;\n}\ndeclare function use(x: number): void;\n";
    assert.equal(added("pointless-rethrow", clash)[0]?.kind, "review");
    const template = "export function a() {\n  try {\n    use(`line one\n    line two`);\n  } catch (e) {\n    throw e;\n  }\n}\ndeclare function use(x: string): void;\n";
    assert.equal(added("pointless-rethrow", template)[0]?.kind, "review");
  });

  it("ignores catches that change the error or have finally", () => {
    const code = "try { run(); } catch (e) { throw new Error('wrapped', { cause: e }); }\ntry { run(); } catch (e) { throw e; } finally { done(); }\ndeclare function run(): void;\ndeclare function done(): void;\n";
    assert.deepEqual(added("pointless-rethrow", code), []);
  });
});

describe("debug-leftover", () => {
  it("removes console.log with pure arguments and debugger (safe)", () => {
    const f = added("debug-leftover", "export function a(x: { id: number }) {\n  console.log('x', x.id);\n  debugger;\n  return x;\n}\n");
    assert.deepEqual(f.map((x) => [x.line, x.kind]), [[2, "safe"], [3, "safe"]]);
  });

  it("only suggests removal when arguments run code", () => {
    const f = added("debug-leftover", "export function a(x: number[]) {\n  console.log(x.pop());\n  return x;\n}\n");
    assert.equal(f[0]?.kind, "suggestion");
  });

  it("allows console in tests, CLI code, console.error/warn, and statements sharing a line", () => {
    assert.deepEqual(added("debug-leftover", "console.log('ok');\n", "src/a.test.ts"), []);
    assert.deepEqual(added("debug-leftover", "console.log('ok');\n", "scripts/build.ts"), []);
    assert.deepEqual(added("debug-leftover", "#!/usr/bin/env node\nconsole.log('ok');\n", "src/main.js"), []);
    assert.deepEqual(added("debug-leftover", "const mode = process.argv[2];\nconsole.log(mode);\n", "action/run.mjs"), []);
    assert.deepEqual(added("debug-leftover", "console.error('failed');\nconsole.warn('careful');\n"), []);
    assert.equal(added("debug-leftover", "if (x) console.log(x);\ndeclare const x: number;\n")[0]?.kind, "suggestion");
  });
});

describe("duplicate-helper", () => {
  const util = "export function formatPrice(cents: number, currency: string) {\n  const value = (cents / 100).toFixed(2);\n  const symbol = currency === 'EUR' ? '€' : '$';\n  return symbol + value;\n}\n";

  it("flags a new function with the same body as an existing one, whatever the names", () => {
    const copy = "export function priceText(c: number, cur: string) {\n  const v = (c / 100).toFixed(2);\n  const s = cur === 'EUR' ? '€' : '$';\n  return s + v;\n}\n";
    const f = findingsFor({ "src/util.ts": util }, { "src/cart.ts": copy }, { only: ["duplicate-helper"] });
    assert.equal(f.length, 1);
    assert.match(f[0]?.message ?? "", /priceText\(\) repeats formatPrice\(\) from src\/util\.ts:1/);
  });

  it("doesn't match functions that use different properties or literals", () => {
    const different = "export function priceText(c: number, cur: string) {\n  const v = (c / 100).toFixed(3);\n  const s = cur === 'EUR' ? '€' : '$';\n  return s + v;\n}\n";
    assert.deepEqual(findingsFor({ "src/util.ts": util }, { "src/cart.ts": different }, { only: ["duplicate-helper"] }), []);
  });
});

describe("unused-export", () => {
  it("flags new exports nothing imports, with a drop-export suggestion", () => {
    const f = findingsFor({ "src/main.ts": "export const keep = 1;\n" }, { "src/lib.ts": "export function helper() {\n  return 1;\n}\n" }, { only: ["unused-export"] });
    assert.equal(f[0]?.kind, "suggestion");
    assert.equal(f[0]?.edit?.text, "function helper() {\n");
  });

  it("knows about imports, entry points, namespace imports and framework files", () => {
    const lib = { "src/lib.ts": "export function helper() {\n  return 1;\n}\n" };
    assert.deepEqual(findingsFor({ "src/main.ts": "import { helper } from './lib';\nhelper();\n" }, lib, { only: ["unused-export"] }), []);
    assert.deepEqual(findingsFor({ "src/main.ts": "import * as lib from './lib.js';\nlib;\n" }, lib, { only: ["unused-export"] }), []);
    assert.deepEqual(findingsFor({ "package.json": '{"main":"dist/lib.js"}' }, lib, { only: ["unused-export"] }), []);
    assert.deepEqual(findingsFor({}, { "app/api/route.ts": "export async function GET() {\n  return new Response('ok');\n}\n" }, { only: ["unused-export"] }), []);
  });
});

describe("test-cheat", () => {
  it("flags focused and skipped tests with a suggestion that removes the modifier", () => {
    const code = "describe('cart', () => {\n  it.only('adds', () => { run(); });\n  it.skip('removes', () => { run(); });\n  xit('empties', () => { run(); });\n  test.describe.only('nested', () => {});\n});\ndeclare function run(): void;\n";
    const f = added("test-cheat", code, "src/cart.test.ts");
    assert.deepEqual(f.map((x) => [x.line, x.kind]), [[2, "suggestion"], [3, "suggestion"], [4, "suggestion"], [5, "suggestion"]]);
    assert.equal(f[0]?.edit?.text, "  it('adds', () => { run(); });\n");
    assert.equal(f[2]?.edit?.text, "  it('empties', () => { run(); });\n");
    assert.equal(f[3]?.edit?.text, "  test.describe('nested', () => {});\n");
  });

  it("flags assertions that can't fail, empty tests and node:test skip options", () => {
    const code = "test('a', () => {\n  expect(true).toBe(true);\n  expect(1).toEqual(1);\n  assert.ok(true);\n  expect(result).toBe(true);\n});\ntest('b', () => {});\ntest('c', { skip: true }, () => { run(); });\ntest('d', { skip: process.platform === 'win32' }, () => { run(); });\ndeclare const result: boolean;\ndeclare function run(): void;\n";
    const f = added("test-cheat", code, "test/a.test.ts");
    assert.deepEqual(f.map((x) => x.line), [2, 3, 4, 7, 8]);
    assert.ok(f.every((x) => x.kind === "review"));
  });

  it("flags unexplained @ts-ignore, eslint-disable and casts to any, anywhere", () => {
    const code = "// @ts-ignore\nconst a: number = 'x' as any;\n// eslint-disable-next-line no-console -- the CLI prints on purpose\nconsole.log(a);\n// @ts-ignore the library's types are wrong here\nexport const b = a;\n";
    const f = added("test-cheat", code);
    assert.deepEqual(f.map((x) => [x.line, x.message]), [[1, "type check turned off with @ts-ignore"], [2, "type check bypassed with a cast to any"]]);
  });

  it("leaves ordinary tests alone", () => {
    assert.deepEqual(added("test-cheat", "test('a', () => {\n  expect(sum(1, 2)).toBe(3);\n});\ntest.todo('later');\ndeclare function sum(a: number, b: number): number;\n", "src/a.test.ts"), []);
  });

  it("python: skip decorators, skipped bodies, empty tests, tautologies and silenced checks", () => {
    const code = ["import pytest", "", "@pytest.mark.skip(reason='flaky')", "def test_a():", "    assert run() == 3", "", "def test_b():", "    pass", "", "def test_c():", "    assert True", "    assert 1 == 1", "    assert 'a' == 'b'", "    pytest.skip('later')", "", "x = run()  # type: ignore", ""].join("\n");
    const f = added("test-cheat", code, "tests/test_a.py");
    assert.deepEqual(f.map((x) => [x.line, x.kind]), [[3, "suggestion"], [7, "review"], [11, "review"], [12, "review"], [14, "review"], [16, "review"]]);
    assert.equal(f[0]?.edit?.text, "");
  });
});

describe("commented-out-code", () => {
  it("removes comment blocks that are valid code (safe)", () => {
    const code = "export function a(x: number) {\n  // const old = x * 2;\n  // return old;\n  /* if (x > 1) {\n    log(x);\n  } */\n  return x;\n}\ndeclare function log(x: number): void;\n";
    const f = added("commented-out-code", code);
    assert.deepEqual(f.map((x) => [x.line, x.endLine, x.kind]), [[2, 3, "safe"], [4, 6, "safe"]]);
    assert.equal(f[0]?.edit?.text, "");
  });

  it("finds code commented out under an explanation, and keeps the explanation", () => {
    const code = "export function a(x: number) {\n  // The old version doubled it first:\n  // const old = x * 2;\n  return x;\n}\n";
    assert.deepEqual(added("commented-out-code", code).map((x) => [x.line, x.endLine]), [[3, 3]]);
  });

  it("keeps prose, directives, labels and JSDoc examples", () => {
    const code = [
      "// Load the config (see README) before anything else",
      "// e.g. load(config)",
      "// Example: load(config)",
      "// eslint-disable-next-line no-console",
      "// @ts-expect-error: wrong upstream types",
      "/* webpackChunkName: \"cart\" */",
      "/**",
      " * load(config);",
      " */",
      "export const config = {};",
      "",
    ].join("\n");
    assert.deepEqual(added("commented-out-code", code), []);
  });

  it("python: code in comments, not prose or pragmas", () => {
    const code = ["#!/usr/bin/env python3", "# -*- coding: utf-8 -*-", "def a(x):", "    # old = compute(x)", "    # if old:", "    #     return old", "    # return the cached value if it exists", "    # type: ignore", "    return x", ""].join("\n");
    const f = added("commented-out-code", code, "app/a.py");
    assert.deepEqual(f.map((x) => [x.line, x.endLine]), [[4, 6]]);
  });
});
