import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { after, describe, it } from "node:test";
import { applyPlan, planFixes } from "../src/fix.js";
import { tokenizePython } from "../src/python.js";
import { scan } from "../src/scan.js";
import { cleanup, findingsFor, makeRepo, read } from "./helpers.js";

after(cleanup);

const added = (detector: string, code: string, path = "app/a.py") => findingsFor({}, { [path]: code }, { only: [detector] });

/** True when python3 is available to check that fixed files still compile. */
const hasPython = (() => {
  try {
    execFileSync("python3", ["--version"], { stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
})();

describe("python tokenizer", () => {
  it("splits logical lines, masks strings and keeps comments", () => {
    const t = tokenizePython('x = "a # not a comment"  # real\nitems = [\n    1,  # one\n    2,\n]\ns = """\nline\n"""\nf"{x.pop()}"\n');
    assert.ok(t);
    assert.deepEqual(
      t.lines.map((l) => [l.line, l.endLine, l.code]),
      [
        [1, 1, 'x = ""'],
        [2, 5, "items = [     1,       2, ]"],
        [6, 8, 's = ""'],
        [9, 9, 'f"{x.pop()}"'],
      ],
    );
    assert.deepEqual(t.comments.map((c) => [c.line, c.value, c.alone]), [[1, " real", false], [3, " one", false]]);
    assert.equal(t.lines[2]?.multilineString, true);
  });

  it("gives up on unterminated strings and brackets", () => {
    assert.equal(tokenizePython('x = "open\n'), undefined);
    assert.equal(tokenizePython("x = (1,\n"), undefined);
  });
});

describe("python detectors", () => {
  it("debug-leftover: print and breakpoints, safe only when pure and the block stays valid", () => {
    const code = ["def a(x):", "    print('x', x.id)", "    breakpoint()", "    print(x.pop())", "    return x", "", "def b(x):", "    if x:", "        print(x)", "    print('done', file=sys.stderr)", ""].join("\n");
    const f = added("debug-leftover", code);
    assert.deepEqual(f.map((x) => [x.line, x.kind]), [[2, "safe"], [3, "safe"], [4, "suggestion"], [9, "suggestion"]]);
    assert.equal(f[3]?.edit?.text, "        pass\n", "the only statement in a block becomes pass");
    assert.deepEqual(added("debug-leftover", "print('ok')\n", "tests/test_a.py"), []);
    assert.deepEqual(added("debug-leftover", "import sys\nprint(sys.argv)\n", "tool.py"), []);
  });

  it("narrating-comment: comments that repeat the next statement", () => {
    const code = ["count = 0", "# increment the count", "count += 1", "# return the total", "def total(t):", "    return t", "# retry because the API is flaky", "count += 1", ""].join("\n");
    assert.deepEqual(added("narrating-comment", code).map((x) => [x.line, x.kind]), [[2, "safe"]]);
  });

  it("swallowed-error: except: pass and log-only handlers get a raise suggestion", () => {
    const code = ["try:", "    run()", "except ValueError:", "    pass", "try:", "    run()", "except Exception as e:", "    logger.error(e)", "try:", "    run()", "except KeyError: pass", "try:", "    run()", "except ImportError:", "    pass  # optional dependency", ""].join("\n");
    const f = added("swallowed-error", code);
    assert.deepEqual(f.map((x) => [x.line, x.kind]), [[3, "suggestion"], [7, "suggestion"], [11, "suggestion"]]);
    assert.equal(f[0]?.edit?.text, "except ValueError:\n    raise\n");
    assert.equal(f[1]?.edit?.text, "except Exception as e:\n    logger.error(e)\n    raise\n");
    assert.equal(f[2]?.edit?.text, "except KeyError:\n    raise\n");
  });

  it("pointless-rethrow: try/except that only re-raises unwraps (safe)", () => {
    const code = ["def load(u):", "    try:", "        r = fetch(u)", "        return r.json()", "    except Exception as e:", "        raise e", ""].join("\n");
    const f = added("pointless-rethrow", code);
    assert.equal(f[0]?.kind, "safe");
    assert.equal(f[0]?.edit?.text, "    r = fetch(u)\n    return r.json()\n");
    const withFinally = ["try:", "    run()", "except Exception:", "    raise", "finally:", "    done()", ""].join("\n");
    assert.deepEqual(added("pointless-rethrow", withFinally), []);
    const wrapped = ["try:", "    run()", "except Exception as e:", "    raise RuntimeError('x') from e", ""].join("\n");
    assert.deepEqual(added("pointless-rethrow", wrapped), []);
  });

  it("placeholder: comment phrases and stub NotImplementedError, not the abstract idiom", () => {
    const code = ["def a():", "    # ... rest of implementation", "    pass", "def b():", "    raise NotImplementedError('not implemented')", "def c():", "    raise NotImplementedError", ""].join("\n");
    assert.deepEqual(added("placeholder", code).map((x) => x.line), [2, 5]);
  });

  it("ignores # fixslop-ignore and skips unparseable files", () => {
    const root = makeRepo({}, { "app/a.py": "def a(x):\n    print(x)  # fixslop-ignore\n    return x\n", "app/b.py": 'x = "never closed\n' });
    const r = scan({ cwd: root, base: "main", only: ["debug-leftover"] });
    assert.deepEqual(r.findings, []);
    assert.deepEqual(r.skipped, ["app/b.py"]);
  });

  it("--fix leaves valid Python", { skip: !hasPython && "python3 not installed" }, () => {
    const code = [
      "def a(x):",
      "    # increment x",
      "    x += 1",
      "    print('x', x)",
      "    try:",
      "        y = x * 2",
      "        return y",
      "    except Exception as e:",
      "        raise e",
      "",
      "def b(x):",
      "    # old = x + 1",
      "    # return old",
      "    return x",
      "",
    ].join("\n");
    const root = makeRepo({}, { "app/a.py": code });
    const r = scan({ cwd: root, base: "main" });
    assert.ok(r.findings.filter((f) => f.kind === "safe").length >= 4);
    applyPlan(r.root, planFixes(r.scanned, r.findings));
    const fixed = read(root, "app/a.py");
    assert.equal(fixed, "def a(x):\n    x += 1\n    y = x * 2\n    return y\n\ndef b(x):\n    return x\n");
    execFileSync("python3", ["-c", "import ast, sys; ast.parse(open(sys.argv[1]).read())", `${root}/app/a.py`], { stdio: "pipe" });
  });
});
