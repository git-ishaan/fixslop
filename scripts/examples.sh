#!/usr/bin/env bash
# Runs the commands documented in README.md and docs/guide.md against a throwaway repository.
# CI runs this so documented behavior can't silently break.
set -euo pipefail
cd "$(dirname "$0")/.."

bin="$PWD/dist/src/bin.js"
fixslop() { node "$bin" "$@"; }
repo="$(mktemp -d)"
trap 'rm -rf "$repo"' EXIT

fixslop --help > /dev/null
fixslop --version
fixslop --list-detectors

cd "$repo"
git init -q -b main
git config user.email ci@example.com
git config user.name ci
mkdir -p src
printf 'export function formatPrice(cents: number) {\n  const value = (cents / 100).toFixed(2);\n  const symbol = "$";\n  return symbol + value;\n}\n' > src/price.ts
printf 'import { formatPrice } from "./price";\nexport function label(c: number) {\n  return formatPrice(c);\n}\n' > src/cart.ts
printf 'import { label } from "./cart";\nexport default label;\n' > src/index.ts
git add -A && git commit -qm base
git switch -qc feature
cat > src/cart.ts <<'TS'
import { formatPrice } from "./price";
export function label(c: number) {
  // return the price
  console.log("label", c);
  return formatPrice(c);
}
export async function fetchCart(url: string) {
  try {
    const res = await fetch(url);
    return await res.json();
  } catch (err) {
    throw err;
  }
}
TS

expect() { # expect <exit code> <command...>
  local want=$1; shift
  set +e; "$@" > /dev/null 2>&1; local got=$?; set -e
  [ "$got" -eq "$want" ] || { echo "expected exit $want, got $got: $*"; exit 1; }
}

expect 1 fixslop
expect 1 fixslop --base main
expect 1 fixslop src --all
expect 1 fixslop --only debug-leftover
expect 1 fixslop --score
set +e; json="$(fixslop --json)"; code=$?; set -e
[ "$code" -eq 1 ] || { echo "expected exit 1 from --json, got $code"; exit 1; }
printf '%s' "$json" | node -e 'const r=JSON.parse(require("fs").readFileSync(0,"utf8")); if (r.findings.length !== 3) { console.error(r.findings); process.exit(1); }'
expect 1 fixslop --fix --dry-run
grep -q "console.log" src/cart.ts     # dry run changed nothing
expect 2 fixslop --fix < /dev/null    # no terminal, no --yes
expect 1 fixslop --fix --yes          # fetchCart is exported but unused: one suggestion stays
expect 1 fixslop --fix --yes          # the comment now narrates "return formatPrice(c)": a second pass removes it
! grep -q "console.log" src/cart.ts
! grep -q "throw err" src/cart.ts
expect 0 fixslop --staged --quiet     # nothing staged yet
git add -A
expect 1 fixslop --staged --quiet     # the staged change still has an unused export

printf 'detectors:\n  unused-export: false\n' > .fixslop.yml
expect 0 fixslop

# Node on Windows needs the native path (C:/...), not Git Bash's /tmp/... form.
native="$(pwd -W 2>/dev/null || pwd)"
printf '{"tool_input":{"file_path":"%s/src/cart.ts"},"cwd":"%s"}' "$native" "$native" | node "$bin" --hook claude

# Usage errors exit 2.
expect 2 fixslop --nope
expect 2 fixslop --yes
expect 2 fixslop --base no-such-branch

echo "examples ok"
