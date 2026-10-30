import assert from "node:assert/strict";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { main, type CliIO } from "../src/cli.js";
import { cleanup, makeRepo, read } from "./helpers.js";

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
    assert.equal(t.out().trim().split("\n").length, 7);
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
