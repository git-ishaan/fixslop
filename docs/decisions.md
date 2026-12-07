# Decisions

One line each: decision — reason — date.

- Named the project `fixslop` instead of `slopfix` — `slopfix` was published on npm on 2026-10-25 by an unrelated tool for AI writing tells in prose; the owner chose `fixslop` — 2026-10-29
- Standalone CLI with an exported library API (`scan`, `planFixes`, `applyPlan`) — the PRD's default answer to "standalone or a neverread module"; neverread can import it later — 2026-10-29
- Parse with `@babel/parser` (8.x), not the TypeScript compiler API or tree-sitter — pure JavaScript (no native or WASM build for `npx`), handles TS + JSX, gives comments and exact offsets; TypeScript 7's JS API is not stable — 2026-10-29
- Require Node 22.18+ — `@babel/parser` 8 requires it; Node 20 is end-of-life — 2026-10-29
- Diff scope = `git diff <merge-base>` against the working tree, plus untracked files — matches what a PR will contain, including work not yet committed — 2026-10-29
- Safe fixes are whole-line edits only: delete comment lines, delete pure debug statements, unwrap no-op try/catch — line edits can't corrupt syntax and map 1:1 to GitHub suggestions — 2026-10-29
- "Pure" console arguments include identifier and property reads — getters with side effects and reading an undeclared variable (which throws) are treated as pure; both are extremely rare in debug output — 2026-10-29
- Unwrapping try/catch requires that names declared in the try block appear nowhere else in the enclosing block, and that the block has no multi-line strings/JSX text — otherwise moving declarations or re-indenting could change behavior — 2026-10-29
- Unused exports use name-based import matching across the repo, plus whole-module targets — conservative: may miss some unused exports, but path aliases can't cause false positives — 2026-10-29
- Duplicate detection renames only names the function declares; properties, literals and outside names must match — avoids reporting structurally similar but different functions — 2026-10-29
- Repo-style learning needs ≥ 10 examples at a minimum density in unchanged code — one or two existing examples aren't a convention — 2026-10-29
- Files using `process.argv` / `process.exit` count as entry points — found by running fixslop on benchcard: its Action script logs on purpose — 2026-10-29
- Removed the "unchanged code" / "existing code" placeholder pattern — it flagged ordinary prose in a doc comment (found by running fixslop on its own source) — 2026-10-29
- `--fix` without a terminal requires `--yes` — never change files silently from a script by accident — 2026-10-29
- Claude Code hook reports leftovers with exit code 2 — Claude Code shows stderr to the agent on exit 2, closing the loop without extra tooling — 2026-10-29
- GitHub Action skips inline comments when the checkout isn't the PR head — line numbers of the default merge commit can differ from the head commit comments are anchored to — 2026-10-29
- Comment de-duplication by fingerprint (detector, file, flagged line text, message) in a hidden HTML comment — stable when lines move, so re-runs don't repost — 2026-10-29
- Suggested features SF1–SF5 from the playbook are not built — they need the owner's approval (S10) — 2026-10-29
- Built SF1 (test cheating, as `test-cheat`), SF2 (`--install-hook`), commented-out code, SARIF, Codex/Gemini/Cursor hooks and Python detectors — the owner approved them before going public — 2026-12-07
- Python is read with a built-in tokenizer (logical lines, comments, masked strings), not a parser dependency — no native/WASM build for `npx` and no Python install; Python rules are line-level only, and `unused-export` / `duplicate-helper` stay JS-only — 2026-12-07
- A Python statement is safe to delete only when its block keeps another statement; otherwise the suggestion replaces it with `pass` — an empty block is a syntax error — 2026-12-07
- Python `print` is not reported with `file=`, `end=`, `flush=` or `sep=`, in files that already print on unchanged lines, or in `commands/` folders and files using argparse/click/typer/fire/docopt — running on pip and wheel showed CLI output flagged as safe to remove — 2026-12-07
- Commented-out code is skipped when it sits between prose lines or finishes the sentence above it — running on pip flagged an env-var example and a sentence ending in `raise X.` — 2026-12-07
- `placeholder` ignores a phrase inside a multi-line comment — pip's prose ("the rest of the code", "hard code here") matched the patterns one line at a time; the same was true for JS `//` comments — 2026-12-07
- `test-cheat` never auto-fixes and only reads the new side of the diff — removing `.only`/`.skip` is a suggestion because it changes which tests run; deleted assertions would need the base version of each file — 2026-12-07
- Gemini hook reports via `additionalContext` with exit 0 rather than exit 2 — exit 2 replaces the tool result the model sees, `additionalContext` adds to it (Gemini CLI hooks reference) — 2026-12-07
- Cursor hook always exits 0 and logs leftovers to stderr — Cursor's afterFileEdit has no documented way to message the agent, and exit 2 means "block" there — 2026-12-07
- Codex hook reads edited files from `apply_patch`'s `*** Add File:` / `*** Update File:` / `*** Move to:` lines — Codex documents that apply_patch puts the patch in `tool_input.command` — 2026-12-07
