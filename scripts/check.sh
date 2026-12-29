#!/usr/bin/env bash
# Validates the marketplace and every plugin, then runs every plugin's tests.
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

echo "== marketplace"
"$claude_bin" plugin validate $strict .
for dir in plugins/*/; do
  dir=${dir%/}
  echo "== $dir"
  needs=$(sed -n 's/.*"claude-code": *">=2\.1\.\([0-9][0-9]*\)".*/\1/p' "$dir/.claude-plugin/plugin.json")
  if [ -n "$patch" ] && [ -n "$needs" ] && [ "$patch" -lt "$needs" ]; then
    echo "skipped: needs Claude Code 2.1.$needs"
    continue
  fi
  "$claude_bin" plugin validate $strict "./$dir"
  if [ -n "$(find "$dir/tests" -name '*.test.ts' -o -name '*.test.tsx' 2>/dev/null)" ]; then
    "$claude_bin" plugin test "./$dir"
  fi
  if [ -f "$dir/tests/run.sh" ]; then sh "$dir/tests/run.sh"; fi
done
echo "All checks passed."
