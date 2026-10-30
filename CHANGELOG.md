# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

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
