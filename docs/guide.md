# fixslop usage guide

Everything you need to clean AI leftovers out of your changes. Read top to bottom the first time; after that, jump to a section.

- [1. Install](#1-install)
- [2. Quick start](#2-quick-start)
- [3. Commands and flags](#3-commands-and-flags)
- [4. Detectors](#4-detectors)
- [5. Configuration and ignores](#5-configuration-and-ignores)
- [6. GitHub Action](#github-action)
- [7. Use it with coding agents](#use-it-with-coding-agents)
- [8. Troubleshooting](#8-troubleshooting)
- [9. FAQ](#9-faq)

## 1. Install

**Requirements:** Node.js 22.18 or newer, and git. No network access is needed to run it.

```bash
npm install -g fixslop
fixslop --version
```

Or run it once without installing: `npx fixslop`.

**From source** (for contributors):

```bash
git clone https://github.com/git-ishaan/fixslop.git
cd fixslop
npm install     # also builds dist/
npm link        # makes the fixslop command available
```

## 2. Quick start

Run it from anywhere inside a git repository with JavaScript, TypeScript or Python:

```bash
fixslop
```

fixslop compares your branch with the default branch (`origin/HEAD`, then `main`, then `master`) and checks only the lines you changed: committed, uncommitted and new files alike. Each finding shows where it is, what it is, how it can be fixed, and one line on why.

Apply the safe fixes:

```bash
fixslop --fix
```

You see the exact diff first, then confirm. Only **safe** fixes are applied; suggestions and review items are listed for you afterwards.

## 3. Commands and flags

```
fixslop [paths...] [options]
```

Give paths (files or folders) to limit the scan, for example `fixslop src/api`.

### Scan

| Flag | What it does |
|------|--------------|
| `--base <ref>` | Compare against this branch or commit instead of the default branch. Uses the merge-base, like a pull request does. |
| `--staged` | Only staged changes (for pre-commit hooks). |
| `--all` | Whole files instead of changed lines (useful for a one-off cleanup). |
| `--only <ids>` | Run only these detectors, comma-separated: `--only debug-leftover,placeholder`. |
| `--list-detectors` | List every detector. |

### Fix

| Flag | What it does |
|------|--------------|
| `--fix` | Apply safe fixes. Prints the diff, then asks `Apply N safe fixes? [y/N]`. |
| `-y, --yes` | Don't ask. Required when there's no terminal (CI, scripts, agents). |
| `--dry-run` | Print the diff and stop. Nothing is changed. |

If two safe fixes overlap (rare), the second one waits and fixslop tells you to run `--fix` once more.

### Output

| Flag | What it does |
|------|--------------|
| `--score` | Also print findings per 1,000 changed lines. Off by default; useful as a trend, not a grade. |
| `--json` | Machine-readable output: every finding with detector, file, lines, kind, message, reason and the replacement text. |
| `--sarif` | [SARIF 2.1.0](#sarif-and-code-scanning) for GitHub code scanning and other CI tools. Fixes are included as SARIF fixes. Can't be combined with `--json` or `--fix`. |
| `-q, --quiet` | Only print findings. |
| `--plain` | ASCII only, no color. |
| `--no-color` | No color. `NO_COLOR` works too. |
| `--hook <agent>` | Run as an agent's after-edit hook: `claude`, `codex`, `gemini` or `cursor` (see [section 7](#use-it-with-coding-agents)). |
| `--install-hook` | Install a git pre-commit hook that checks staged changes (see [section 7](#pre-commit-hook)). |
| `-h, --help`, `-v, --version` | Help and version. |

**Exit codes:** `0` nothing left · `1` findings remain · `2` a usage or runtime problem (the message says what to fix).

### Examples

```bash
fixslop                          # this branch vs the default branch
fixslop --base release/2.0       # compare with another branch
fixslop src --all                # every line of every file under src/
fixslop --fix --dry-run          # see what --fix would change
fixslop --fix --yes              # apply safe fixes without asking
fixslop --only debug-leftover    # just one detector
fixslop --json | jq '.findings[] | select(.kind == "safe")'
```

## 4. Detectors

Each detector looks only at changed lines and follows one conservative rule. When a fix could change what the program does, it becomes a suggestion or a review item instead of a safe fix.

Every detector works on JavaScript and TypeScript. All but `unused-export` and `duplicate-helper` also work on Python; the Python rules are listed under each detector.

### `narrating-comment` (safe: remove)

A single comment line that says nothing the next line doesn't already say.

```ts
// increment the counter      ← removed
counter++;
// return the sum             ← removed
return sum;
```

Kept: comments that explain why (`because`, `so that`, `note`, `workaround`, `must`…), comments with extra information, comments in multi-line blocks, lint/tool directives, and comments above functions or classes (that's documentation).

**Python:** the same rule for `#` comments. Comments above `def`/`class`, Sphinx `#:` doc comments, and labels that start with a symbol or contain `<`, `>`, `=`, `?` or `!` are kept.

### `debug-leftover` (safe: remove, or a suggestion)

`console.log`, `console.debug`, `console.trace`, `console.table`, `console.dir`, `console.time…` and `debugger` in non-test, non-CLI code. `console.error` and `console.warn` are left alone.

The removal is **safe** only when the statement is on its own lines and its arguments can't run code (literals, variables, property reads). `console.log(queue.pop())` would change the program if removed, so it's a suggestion.

Not reported in: test files (`*.test.*`, `*.spec.*`, `test/`, `__tests__/`…), CLI code (`bin/`, `cli/`, `scripts/`, `cli.*`), files with a shebang, and scripts that use `process.argv` or `process.exit`.

**Python:** `print(...)`, `breakpoint()` and `pdb.set_trace()`. A `print` is safe to remove when it's the whole statement, its arguments make no calls, and its block keeps another statement. When it's the only statement in its block, the suggestion replaces it with `pass`. Not reported: `print(..., file=...)`, `end=`, `flush=` or `sep=` (real output), files that already print on lines your branch didn't touch, test files (`test_*.py`, `*_test.py`, `conftest.py`, `tests/`), and CLI code (`cli.py`, `__main__.py`, `manage.py`, `commands/`, files using `sys.argv`, `sys.exit`, `if __name__ == "__main__":`, `argparse`, `click`, `typer`, `fire` or `docopt`).

### `pointless-rethrow` (safe: unwrap, or review)

```ts
try {                          export async function load(url) {
  const res = await fetch(u);    const res = await fetch(u);
  return await res.json();  →    return await res.json();
} catch (err) {                }
  throw err;
}
```

Safe only when there's no `finally`, the catch rethrows the same variable unchanged, and unwrapping can't change scoping: names declared inside the `try` must not appear anywhere else in the enclosing block, and the block has no multi-line strings or JSX text that re-indenting would alter.

**Python:** `try:` with a single `except` whose body is just `raise` (or `raise e` with the caught name), and no `else` or `finally`. Python has no block scope, so the body is dedented as long as it has no comments or multi-line strings.

### `swallowed-error` (suggestion: rethrow)

An empty `catch {}`, or a catch that only logs and carries on (outside CLI code). The suggestion rethrows after any logging. A comment inside the catch counts as a deliberate decision and silences it.

**Python:** `except ...: pass` (or `...`), and handlers that only call `logging`/`logger` or `print`. The suggestion adds a bare `raise`. A comment in the handler silences it, as does `contextlib.suppress(...)`, which says the intent in code.

### `unused-export` (suggestion: drop `export`)

An export added in the branch that nothing in the repository imports (JavaScript and TypeScript only). Not reported for package entry points (`main`, `exports`, `bin`, `types` in `package.json` and their `src/` sources), modules imported with `* as`, `export *`, `import()` or `require()`, framework convention files (`pages/`, `app/`, `routes/`, `*.config.*`, `middleware`) and convention names (`GET`, `POST`, `loader`, `metadata`, `getServerSideProps`…).

### `placeholder` (review)

Comments like `// ... rest of implementation`, `// implementation goes here`, `// TODO: implement`, `// your code here`, and `throw new Error("Not implemented")` added in the branch. There's no automatic fix: something needs finishing. A phrase inside a longer explanation (one line of a multi-line comment) isn't reported.

**Python:** the same `#` comment phrases, and `raise NotImplementedError("not implemented")` with a stub message. A bare `raise NotImplementedError` is the abstract-method idiom and isn't reported.

### `commented-out-code` (safe: remove)

Old code kept in a comment instead of deleted:

```ts
// const total = items.reduce((a, b) => a + b, 0);   ← removed
// return total;                                       ← removed
return sum(items);
```

A comment run counts as code only when it parses (JavaScript/TypeScript, with Babel) or every line is a recognizable statement (Python). Kept: prose (two plain words side by side), JSDoc (`/** */`) with examples, tool directives (`eslint-…`, `@ts-…`, `webpackChunkName`, `# type:`, `# noqa`, `# -*- coding`), labels like `Example: foo()`, code examples in the middle of an explanation (prose above and below), and lines that finish a sentence started on the line above.

### `test-cheat` (suggestion or review)

The shortcuts that make checks pass without fixing anything. Never applied automatically.

| Language | Finds | Fix |
|----------|-------|-----|
| JS/TS tests | `it.only`, `describe.only`, `fit`, `test.describe.only`; `it.skip`, `xit`, `xdescribe`; `{ skip: true }` / `{ only: true }` in `node:test` | suggestion: remove the `.only`/`.skip`/`x` |
| JS/TS tests | `expect(true).toBe(true)`, `expect(1).toEqual(1)`, `assert.ok(true)`, `assert.equal(1, 1)`; tests with an empty body | review |
| JS/TS anywhere | New `@ts-ignore`, `@ts-nocheck`, `eslint-disable…`, `biome-ignore`; `as any` casts outside tests | review |
| Python tests | `@pytest.mark.skip`, `@pytest.mark.xfail`, `@unittest.skip`, `@unittest.expectedFailure` | suggestion: remove the decorator |
| Python tests | `pytest.skip(...)`, `self.skipTest(...)`, `assert True`, `assert 1 == 1`, `self.assertTrue(True)`; test functions whose body is only `pass`, `...` or a docstring | review |
| Python anywhere | New `# type: ignore`, `# noqa`, `# pyright: ignore`, `# mypy: ignore-errors`, `# pylint: disable` | review |

An explained suppression is kept: ESLint's `// eslint-disable-next-line rule -- reason`, or `// @ts-ignore` followed by a sentence. `@ts-expect-error` isn't reported, because it fails once the error is gone. `test.todo()`, `skipif` and `skipUnless` are fine. Deleted assertions aren't detected yet: fixslop reads the new side of the diff only.

### `duplicate-helper` (review)

A new function with two or more statements whose body matches an existing function's, even with different local variable names. Different property names, literals or called functions don't match, so only true copies are reported. Reuse the original instead. JavaScript and TypeScript only.

### Learning the repository's style

Before reporting, fixslop looks at the code your branch **didn't** change:

- If existing non-test code calls `console.log` at least 10 times (and at least once per 400 lines), console output looks intentional and only `debugger` is reported.
- If existing code has at least 10 narrating-style comments (once per 300 lines), that style is the team's choice and `narrating-comment` is off.

The summary says when this happens (`learned: …`). Turn learning off with `learn: false` in `.fixslop.yml`. Repository-wide learning covers JavaScript and TypeScript; for Python, a file that already prints on unchanged lines keeps its `print` calls.

## 5. Configuration and ignores

### `.fixslop.yml`

Optional, in the repository root (`.fixslop.yaml` works too):

```yaml
detectors:                 # any detector can be turned off
  narrating-comment: false
  unused-export: true
ignore:                    # never scan these paths
  - generated/**
  - "*.gen.ts"
boundaries:                # entry points where logging and catch-and-report are expected
  - src/server/**
tests:                     # extra test locations (debug output allowed)
  - qa/**
learn: true                # learn conventions from existing code (default true)
```

Patterns: `**` matches any depth, `*` anything within a folder name, `?` one character. A pattern without `/` matches that name anywhere (`dist`, `*.gen.ts`). `node_modules`, `dist`, `build`, `out`, `coverage`, `vendor`, `.next` and minified files are always skipped.

### Inline ignores

```ts
console.log(state); // fixslop-ignore                         ← this line, every detector

// fixslop-ignore debug-leftover -- kept for the demo        ← the next line, one detector
console.log("ready");

// fixslop-ignore-file                                       ← the whole file
```

Detector names can be comma- or space-separated. Anything after ` -- ` or `:` is a note for humans. In Python, write the same directives after `#`: `print(state)  # fixslop-ignore`.

## GitHub Action

Runs fixslop on every pull request and posts each finding as an inline review comment. Findings with a fix include a GitHub suggestion, so you click **Commit suggestion** to apply it. One summary comment is kept up to date, and re-runs never post the same finding twice.

```yaml
name: fixslop
on: pull_request

permissions:
  contents: read
  pull-requests: write

jobs:
  fixslop:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          ref: ${{ github.event.pull_request.head.sha }}   # comments are anchored to the PR's head commit
          fetch-depth: 0                                   # the base commit must be available
      - uses: git-ishaan/fixslop@main
```

| Input | Default | What it does |
|-------|---------|--------------|
| `base` | the PR's base commit | Compare against another commit or branch |
| `only` | all | Comma-separated detectors to run |
| `review-comments` | `true` | Inline comments with suggestions |
| `summary-comment` | `true` | One summary comment, updated on every push |
| `fail-on-findings` | `false` | Fail the job when findings remain |
| `github-token` | `github.token` | Token used for comments |

Outputs: `findings` and `safe` (counts). The job summary always lists every finding, even with comments turned off.

Notes:

- Without `ref: ${{ github.event.pull_request.head.sha }}`, checkout uses a temporary merge commit whose line numbers can differ, so the Action skips inline comments (with a warning) and only posts the summary.
- A finding whose lines aren't all visible in the PR diff is commented on its first visible line, without a suggestion block.
- Pull requests from forks get a read-only token, so comments fail there. Use the job summary, or a `pull_request_target` workflow that doesn't run the fork's code.

### SARIF and code scanning

`--sarif` writes [SARIF 2.1.0](https://docs.oasis-open.org/sarif/sarif/v2.1.0/sarif-v2.1.0.html), which GitHub code scanning and most CI dashboards read. Each finding carries its detector as the rule, its lines, and its fix (if it has one) as a SARIF fix.

```yaml
name: fixslop code scanning
on: pull_request

permissions:
  contents: read
  security-events: write

jobs:
  fixslop:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: actions/setup-node@v4
        with:
          node-version: 24
      - run: npx fixslop --base origin/${{ github.base_ref }} --sarif > fixslop.sarif || [ $? -eq 1 ]
      - uses: github/codeql-action/upload-sarif@v4
        with:
          sarif_file: fixslop.sarif
          category: fixslop
```

`|| [ $? -eq 1 ]` keeps the job green when findings exist (exit code 1) but still fails on a real error (exit code 2).

## Use it with coding agents

### Claude Code

Add to `.claude/settings.json` in your project (or `~/.claude/settings.json` for every project):

```json
{
  "hooks": {
    "PostToolUse": [
      { "matcher": "Edit|Write|MultiEdit", "hooks": [{ "type": "command", "command": "fixslop --hook claude" }] }
    ]
  }
}
```

After each edit, fixslop reads the hook event from stdin, applies safe fixes to the edited file's changed lines, and exits `0` when nothing is left. Otherwise it writes the remaining findings to stderr and exits `2`, which Claude Code shows to the agent so it can fix them or add `// fixslop-ignore`.

### Codex

Add to `.codex/hooks.json` in your project (or `~/.codex/hooks.json`):

```json
{
  "hooks": {
    "PostToolUse": [
      { "matcher": "apply_patch|Edit|Write", "hooks": [{ "type": "command", "command": "fixslop --hook codex" }] }
    ]
  }
}
```

fixslop reads the files from the `apply_patch` event (every `*** Add File:` / `*** Update File:` line), applies safe fixes, and reports the rest on stderr with exit code `2`, which Codex hands back to the model. Codex loads project hooks only after you trust them: run `/hooks` to review.

### Gemini CLI

Add to `.gemini/settings.json` in your project (or `~/.gemini/settings.json`):

```json
{
  "hooks": {
    "AfterTool": [
      { "matcher": "write_file|replace", "hooks": [{ "type": "command", "command": "fixslop --hook gemini" }] }
    ]
  }
}
```

What's left is sent back as `additionalContext`, which Gemini CLI appends to the tool result the model sees, and the hook exits `0`.

### Cursor

Add to `.cursor/hooks.json` in your project (or `~/.cursor/hooks.json`):

```json
{
  "version": 1,
  "hooks": {
    "afterFileEdit": [{ "command": "fixslop --hook cursor" }]
  }
}
```

Safe fixes are applied after every edit. Cursor's `afterFileEdit` hook has no documented way to send a message back to the agent, so the remaining findings go to the hook's output log and the hook always exits `0`. To have the agent act on them, also add the final-step rule below.

### Any agent or workflow

- **Final step:** ask the agent to run `fixslop --fix --yes` before it finishes (for example in `AGENTS.md`: "Before you're done, run `fixslop --fix --yes` and address what it reports.").

### Pre-commit hook

```bash
fixslop --install-hook
```

This writes a `pre-commit` hook into the repository (honoring `core.hooksPath`). It runs `fixslop --staged --quiet` (or `npx --no-install fixslop` when fixslop isn't installed globally) and blocks the commit when staged lines have leftovers. Skip it once with `git commit --no-verify`. Delete the file to remove it. fixslop never overwrites an existing hook: it tells you the one line to add instead (`fixslop --staged --quiet || exit 1`), which also works in hook managers like husky or lefthook.

## 8. Troubleshooting

| Message | Cause and fix |
|---------|---------------|
| `Not inside a git repository` | Run fixslop inside your project's git repository. |
| `Could not find a base branch (tried origin/HEAD, main and master)` | Pass `--base <branch>`, or `--all` to scan whole files. In a fresh clone, `git remote set-head origin --auto` sets `origin/HEAD`. |
| `--base "x" is not a commit or branch in this repository` | Fetch it first (`git fetch origin x`) or check the name. In CI, check out with `fetch-depth: 0`. |
| `--fix needs confirmation, but there's no terminal to ask` | Add `--yes` in scripts, CI and agent hooks. |
| `.fixslop.yml: unknown detector "x"` | Run `fixslop --list-detectors` for the valid names. |
| `skipped <file>: couldn't be parsed` | The file has a syntax error or unsupported syntax. fixslop never guesses at files it can't parse. |
| Action: `GitHub API … failed: 403` | Add `permissions: pull-requests: write`. Pull requests from forks get a read-only token. |
| Action: `inline comments are skipped` | Check out the head commit: `ref: ${{ github.event.pull_request.head.sha }}`. |
| A finding is wrong | Add `// fixslop-ignore <detector>` and please open a false-positive issue with the snippet. |

## 9. FAQ

**Does fixslop say whether code was written by AI?** No. It finds patterns that are worth cleaning up whoever wrote them, and it never labels authorship.

**Can a safe fix break my code?** Safe fixes only delete comments, debug statements whose arguments can't run code, or a `try`/`catch` that rethrows unchanged (when no names change scope). Everything else is a suggestion you review. The test suite runs a sample project's tests after `--fix` to check this.

**Why didn't it flag the `console.log` I added?** It might be in a test or CLI file, the repository may use `console.log` on purpose (look for `learned:` in the output), or the line isn't part of your diff.

**Does it scan existing code?** Not by default. Use `--all` for a one-off cleanup of whole files.

**Which languages?** JavaScript and TypeScript (including JSX), and Python. Go is on the roadmap.

**Does Python support need Python installed?** No. fixslop reads Python with its own small tokenizer, so nothing beyond Node is required.

**Can I use it as a library?** Yes: `import { scan, planFixes, applyPlan } from "fixslop"`.
