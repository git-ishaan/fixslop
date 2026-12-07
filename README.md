# fixslop

**Find and fix the leftovers AI coding tools leave in your pull request: narrating comments, debug logs, commented-out code, skipped tests, placeholders, swallowed errors and copy-pasted helpers. JavaScript, TypeScript and Python.**

```bash
fixslop --fix
```

fixslop reads only the lines your branch changed, removes the leftovers that are safe to remove, and lists the rest with a reason and a suggested fix. In CI it posts them as one-click GitHub suggestions.

```
fixslop · 2 files vs main (aec3fe1) · 8 findings (4 safe to fix)

  src/api.ts:2    try/catch only rethrows the same error                 safe fix: unwrap
  src/cart.ts:9   comment repeats the code: "loop over items"            safe fix: remove
  src/cart.ts:11  comment repeats the code: "return the sum"             safe fix: remove
  src/cart.ts:16  console.log left in non-test code                      safe fix: remove
  src/cart.ts:20  priceText() repeats formatPrice() from src/price.ts:1  review
  src/cart.ts:26  export save isn't imported anywhere                    suggestion
  src/cart.ts:29  empty catch hides errors                               suggestion
  src/cart.ts:30  placeholder left: "... rest of implementation"         review

  Next:  fixslop --fix   apply 4 safe fixes (preview first)
```

*(Real output on a sample branch. Each finding also prints one line explaining why; hidden here for space.)*

## What it gives you

- **Fixes, not a score.** `--fix` shows the exact diff, asks, then applies only edits that can't change behavior.
- **Only your changes.** It reads `git diff` against your default branch, so existing code is never flagged.
- **Low noise.** Conservative rules, plus it learns your repo's style: if your code logs with `console.log` on purpose, it stops flagging it.
- **One-click PR suggestions.** The GitHub Action turns every finding into an inline review comment with a ```` ```suggestion ```` block, and never posts the same one twice.
- **Catches test cheating.** A focused or skipped test, an assertion that can't fail, a new `@ts-ignore` or `# type: ignore`: the shortcuts agents take to make checks pass.
- **Built for agents.** One line of config runs it after every edit in Claude Code, Codex, Gemini CLI or Cursor.
- **Fits your CI.** `--sarif` feeds GitHub code scanning, and `--install-hook` adds a git pre-commit check.

## Quick start

```bash
npm install -g fixslop     # or run it once with: npx fixslop
```

Requires Node.js 22.18 or newer and git.

```bash
cd your-project           # any git repository with JavaScript, TypeScript or Python
fixslop                   # list leftovers in this branch
fixslop --fix             # preview the safe fixes, confirm, done
```

The [usage guide](docs/guide.md) covers every flag, the config file, the GitHub Action, agent hooks and troubleshooting.

## What it finds

| Detector | Finds | Fix |
|----------|-------|-----|
| `narrating-comment` | A comment that only repeats the next line (`// increment the counter` above `counter++`) | **safe**: remove |
| `debug-leftover` | `console.log`, `debugger`, `print()`, `breakpoint()` in non-test, non-CLI code | **safe**: remove, when its arguments can't run code; otherwise a suggestion |
| `commented-out-code` | Old code kept in a comment (`// const old = total * 2;`) | **safe**: remove |
| `pointless-rethrow` | `try { … } catch (e) { throw e }`, `except Exception as e: raise e` | **safe**: unwrap, when nothing else can change; otherwise review |
| `swallowed-error` | `catch {}`, `except: pass`, or a handler that only logs and carries on | suggestion: rethrow |
| `test-cheat` | `it.only`, `it.skip`, `@pytest.mark.skip`, `expect(true).toBe(true)`, empty tests, new `@ts-ignore`, `eslint-disable`, `as any`, `# type: ignore`, `# noqa` | suggestion: remove the skip; otherwise review |
| `unused-export` | An export added in the branch that nothing imports | suggestion: drop `export` |
| `placeholder` | `// ... rest of implementation`, `// TODO: implement`, `throw new Error("Not implemented")` | review |
| `duplicate-helper` | A new function with the same body as an existing one (even with renamed variables) | review: reuse the original |

**safe** fixes are applied by `--fix`. **suggestion**s are shown as a diff (and as GitHub suggestions) for you to accept. **review** findings have no automatic edit.

**Languages:** JavaScript and TypeScript (`.js .jsx .ts .tsx .mjs .cjs .mts .cts`), and Python (`.py`). `unused-export` and `duplicate-helper` are JavaScript/TypeScript only.

## GitHub Action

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
          ref: ${{ github.event.pull_request.head.sha }}
          fetch-depth: 0
      - uses: git-ishaan/fixslop@main
```

Each finding becomes an inline review comment. Ones with a fix carry a GitHub suggestion you can apply with one click. A single summary comment stays up to date on every push, and re-runs never duplicate comments. Inputs (`only`, `fail-on-findings`, …) are in the [guide](docs/guide.md#github-action).

Prefer GitHub code scanning? `npx fixslop --sarif > fixslop.sarif` writes SARIF 2.1.0 for `github/codeql-action/upload-sarif` (example in the [guide](docs/guide.md#sarif-and-code-scanning)).

## Use it with coding agents

Add this to `.claude/settings.json` and Claude Code runs fixslop after every file it edits. Safe fixes are applied silently, and anything left is reported back to the agent:

```json
{
  "hooks": {
    "PostToolUse": [
      { "matcher": "Edit|Write|MultiEdit", "hooks": [{ "type": "command", "command": "fixslop --hook claude" }] }
    ]
  }
}
```

The same works in Codex (`--hook codex`), Gemini CLI (`--hook gemini`) and Cursor (`--hook cursor`); the [guide](docs/guide.md#use-it-with-coding-agents) has each config. For any other agent, run `fixslop --fix --yes` as a final step, or check every commit with `fixslop --install-hook`.

## Privacy

fixslop runs locally and makes **no network requests**. It reads files and `git diff` in your repository, nothing else, and collects no telemetry. The GitHub Action calls only the GitHub API of the repository it runs in.

## Configuration

Everything works with zero config. To tune it, add `.fixslop.yml` to the repository root:

```yaml
detectors:
  narrating-comment: false     # turn a detector off
ignore:
  - generated/**               # never scan these paths
boundaries:
  - src/server/**              # entry points: logging and catch-and-report are expected here
tests:
  - qa/**                      # extra test folders (debug output is fine there)
learn: true                    # learn the repo's style from existing code (default)
```

Silence one line with a comment: `// fixslop-ignore` (`# fixslop-ignore` in Python) on the line or the line above, optionally naming detectors (`// fixslop-ignore debug-leftover -- kept for the demo`). `// fixslop-ignore-file` skips a file.

## How it works

1. **Scope.** `git diff` against the merge-base with your default branch (`origin/HEAD`, `main` or `master`), plus uncommitted and untracked files. Only those lines are checked.
2. **Parse.** Each changed JavaScript/TypeScript file is parsed with [Babel](https://babeljs.io/docs/babel-parser). Python files go through a small built-in tokenizer that finds statements, comments and strings (no Python install needed). Files that don't parse are skipped and listed, never guessed at.
3. **Detect.** Nine small detectors, each with a conservative rule. Cross-file ones (duplicates, unused exports) use an index of the whole repository.
4. **Learn.** Code the branch didn't touch shows what the team does on purpose. A convention used often enough turns the matching check off, and fixslop says so.
5. **Fix.** Safe fixes are whole-line edits that can only delete comments, pure debug statements or a no-op `try` wrapper, so they can't change what the program does. In Python they also never leave a block empty.

## Compared with alternatives

| | What it does | Fixes for you |
|---|---|---|
| **fixslop** | Finds AI leftovers in your diff, applies safe fixes, posts GitHub suggestions | ✅ safe fixes + one-click suggestions |
| [slopscore](https://www.npmjs.com/package/slopscore) | Many detectors and a score per pull request | ❌ scores |
| [SlopCheck](https://github.com/midnightrunai/slopcheck) | A "Vibe Score" comment on pull requests | ❌ scores |
| [antislop](https://docs.rs/crate/antislop/latest) | Fast multi-language slop linter | ❌ detects |
| ESLint / Biome | General linting | Rule by rule; not aimed at agent leftovers or your diff |

fixslop complements a linter: it targets what agents leave behind, scoped to your diff, and fixes it. It never tries to say who or what wrote the code.

## Contributing

Bug reports, false-positive reports (with the snippet!) and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md). Please report security issues privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
