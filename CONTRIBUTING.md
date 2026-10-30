# Contributing to fixslop

Thanks for helping. Small, focused pull requests are easiest to review. False-positive reports are especially valuable: include the snippet and what you expected.

## Setup

Requires Node.js 22.18 or newer and git.

```bash
git clone https://github.com/git-ishaan/fixslop.git
cd fixslop
npm install                 # installs and builds
npm test                    # builds, then runs the test suite
bash scripts/examples.sh    # runs every documented command
node dist/src/bin.js --all src action scripts   # fixslop must find nothing in its own code
```

## Project layout

```
src/git.ts          base branch, changed lines from git diff
src/source.ts       parsing (Babel), line math, AST walking, whole-line edits
src/config.ts       .fixslop.yml, globs, test and entry-point paths
src/ignore.ts       // fixslop-ignore comments
src/repo.ts         lazy whole-repo index (imports, entry points, function shapes)
src/learn.ts        repository-style learning
src/detectors/      one file per detector, registered in detectors/index.ts
src/scan.ts         ties it together
src/fix.ts          fix planning, applying, diff previews
src/cli.ts          flags, terminal output, --fix flow, Claude Code hook
action/             GitHub Action
test/               tests (each builds throwaway git repositories) and fixtures
```

## Adding or changing a detector

1. Write `src/detectors/<id>.ts` exporting a `Detector` (`id`, `description`, `detect(file, repo)`), and register it in `src/detectors/index.ts`.
2. Only report lines in `file.changed` (use `touchesChanged`).
3. Pick the fix kind honestly: `safe` only if the edit can't change behavior in any program, `suggestion` if a human should look, `review` if there's no edit.
4. Add positive **and** negative tests to `test/detectors.test.ts`.
5. Document it in `README.md` and `docs/guide.md`, and add a line to `docs/decisions.md` for any judgment call.

## Rules

- No network calls from the CLI.
- Neutral wording: describe the code ("repeats the code", "left in"), never the author.
- New dependencies need a reason in the pull request description.
- Use [Conventional Commits](https://www.conventionalcommits.org/) for commit messages (`feat: detect empty finally blocks`).
