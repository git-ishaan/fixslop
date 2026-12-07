# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.2.0] - 2026-12-07

### Added

- Python support (`.py`) through a built-in tokenizer, no Python install needed: `narrating-comment`, `debug-leftover` (`print`, `breakpoint()`, `pdb.set_trace()`), `pointless-rethrow`, `swallowed-error`, `placeholder`, `commented-out-code` and `test-cheat`. `# fixslop-ignore` works like `// fixslop-ignore`.
- `commented-out-code` detector: old code kept in a comment is removed as a safe fix.
- `test-cheat` detector: focused and skipped tests, assertions that can't fail, empty tests, and new `@ts-ignore`, `eslint-disable`, `as any`, `# type: ignore`, `# noqa` and similar suppressions.
- `--sarif` writes SARIF 2.1.0 for GitHub code scanning and other CI tools, with fixes included.
- `--install-hook` installs a git pre-commit hook that checks staged changes and never overwrites an existing hook.
- `--hook codex`, `--hook gemini` and `--hook cursor`, alongside `--hook claude`.

### Fixed

- `placeholder` no longer reports a phrase that's one line of a longer comment (for example "…available to the rest of the code.").

## [0.1.0] - 2026-10-29

### Added

- CLI that scans the lines your branch changed (committed, uncommitted and untracked) against the default branch, or whole files with `--all`, or staged changes with `--staged`.
- Seven detectors for JavaScript and TypeScript: `narrating-comment`, `debug-leftover`, `pointless-rethrow`, `swallowed-error`, `unused-export`, `placeholder`, `duplicate-helper`.
- `--fix` with a diff preview and confirmation; applies only fixes that can't change behavior. `--yes`, `--dry-run`.
- Repository-style learning: existing `console.log` use or narrating comments turn the matching check off.
- `.fixslop.yml` (detectors, ignore, boundaries, tests, learn) and inline `// fixslop-ignore`, `// fixslop-ignore <detector>`, `// fixslop-ignore-file`.
- `--json`, `--score`, `--only`, `--list-detectors`, `--plain`, `--quiet`, `NO_COLOR`.
- `--hook claude` for Claude Code PostToolUse hooks.
- GitHub Action: inline review comments with one-click suggestions, no duplicates on re-runs, an updated summary comment, job summary, `fail-on-findings`.
- Library API: `scan`, `planFixes`, `applyPlan`, `unifiedDiff`, `DETECTORS`.
