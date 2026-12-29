#!/usr/bin/env bash
# Validates the marketplace and every plugin, and runs every plugin's tests. Goes on after a failure, so that
# one run shows everything; the exit status is 1 if anything failed.
# Needs `claude` on PATH, or its path in CLAUDE_BIN. No login needed: it uses an empty, temporary Claude configuration.
set -euo pipefail
cd "$(dirname "$0")/.."

claude_bin=${CLAUDE_BIN:-claude}
config=$(mktemp -d)
trap 'rm -r "$config"' EXIT
export CLAUDE_CONFIG_DIR="$config" DISABLE_AUTOUPDATER=1

version=$("$claude_bin" --version)
echo "Claude Code $version"
# Versions before 2.1.323 don't know the `engines` field and only warn about it, which --strict would turn into a failure.
strict=--strict
patch=$(printf '%s\n' "$version" | sed -n 's/^2\.1\.\([0-9][0-9]*\).*/\1/p')
if [ -n "$patch" ] && [ "$patch" -lt 323 ]; then strict=; fi

failed=
# step <name> <command...>: runs one check and remembers its failure
step() {
  local name=$1
  shift
  "$@" || {
    echo "FAILED: $name"
    failed="${failed:+$failed, }$name"
  }
}

echo "== marketplace"
step 'marketplace' "$claude_bin" plugin validate $strict .
for dir in plugins/*/; do
  dir=${dir%/}
  echo "== $dir"
  needs=$(sed -n 's/.*"claude-code": *">=2\.1\.\([0-9][0-9]*\)".*/\1/p' "$dir/.claude-plugin/plugin.json")
  if [ -n "$patch" ] && [ -n "$needs" ] && [ "$patch" -lt "$needs" ]; then
    echo "skipped: needs Claude Code 2.1.$needs"
    continue
  fi
  step "$dir (validation)" "$claude_bin" plugin validate $strict "./$dir"
  if [ -n "$(find "$dir/tests" -name '*.test.ts' -o -name '*.test.tsx' 2>/dev/null)" ]; then
    step "$dir (tests)" "$claude_bin" plugin test "./$dir"
  fi
  if [ -f "$dir/tests/run.sh" ]; then step "$dir (script tests)" sh "$dir/tests/run.sh"; fi
done
if [ -n "$failed" ]; then
  echo "Failed: $failed"
  exit 1
fi
echo "All checks passed."
