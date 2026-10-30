# Security policy

## Reporting a vulnerability

Please **do not** open a public issue. Use GitHub's private vulnerability reporting: on the repository, go to **Security → Report a vulnerability**. You'll get a reply within a week.

## Scope

fixslop reads source files and `git diff` output and, with `--fix`, rewrites lines in your files. The CLI makes no network requests. The GitHub Action calls the GitHub REST API with the workflow token, only for the repository it runs in. Reports about edits that could change program behavior, parsing untrusted files, and the Action's token use are especially welcome.

## Supported versions

Security fixes are released for the latest minor version.
