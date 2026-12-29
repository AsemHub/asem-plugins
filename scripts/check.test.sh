#!/usr/bin/env bash
# Tests what check.sh does when something fails, with a stand-in for `claude` and three empty plugins. Run: scripts/check.test.sh
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -r "$tmp"' EXIT
mkdir -p "$tmp/scripts"
cp "$(dirname "$0")/check.sh" "$tmp/scripts/"
for name in one two three; do
  mkdir -p "$tmp/plugins/$name/.claude-plugin" "$tmp/plugins/$name/tests"
  echo '{"engines": {"claude-code": ">=2.1.300"}}' >"$tmp/plugins/$name/.claude-plugin/plugin.json"
  touch "$tmp/plugins/$name/tests/x.test.ts"
  # shellcheck disable=SC2016
  echo 'echo "ran: script ${0%/tests/run.sh}"; case ,$FAIL, in *,"script ${0%/tests/run.sh}",*) exit 1 ;; esac' >"$tmp/plugins/$name/tests/run.sh"
done
# The stand-in prints what it was asked to do, and fails for what is named in FAIL.
cat >"$tmp/claude" <<'END'
#!/usr/bin/env bash
if [ "$1" = --version ]; then
  [ "$FAIL" != version ] || exit 1
  echo "${VERSION:-2.1.400} (Claude Code)"
  exit
fi
what="$2 ${!#}"
echo "ran: $what"
case ,$FAIL, in *,"$what",*) exit 1 ;; esac
END
chmod +x "$tmp/claude"

failures=0
# expect <exit status> <FAIL> <text>...: runs check.sh and looks for each text in its output; "!text" must not be there
expect() {
  local want=$1 fail=$2 status=0 out text problem=
  shift 2
  out=$(FAIL=$fail CLAUDE_BIN=$tmp/claude "$tmp/scripts/check.sh" 2>&1) || status=$?
  [ "$status" = "$want" ] || problem="exit status $status, expected $want"
  for text; do
    case $text in
      !*) [[ $out != *"${text#!}"* ]] || problem="$problem; unwanted: ${text#!}" ;;
      *) [[ $out == *"$text"* ]] || problem="$problem; missing: $text" ;;
    esac
  done
  if [ -z "$problem" ]; then
    echo "ok: ${fail:-nothing fails}"
  else
    failures=$((failures + 1))
    printf 'FAIL: %s: %s\n%s\n' "${fail:-nothing fails}" "$problem" "$out"
  fi
}
everything=('ran: validate .')
for name in one two three; do
  everything+=("ran: validate ./plugins/$name" "ran: test ./plugins/$name" "ran: script plugins/$name")
done

expect 0 '' "${everything[@]}" 'All checks passed.' '!Failed'
for fail in 'validate .' 'validate ./plugins/one' 'test ./plugins/one' 'script plugins/one' 'test ./plugins/two' 'validate ./plugins/three' 'script plugins/three'; do
  expect 1 "$fail" "${everything[@]}" 'Failed:' '!All checks passed.'
done
expect 1 'test ./plugins/one,script plugins/three' "${everything[@]}" 'Failed: plugins/one (tests), plugins/three (script tests)'
expect 1 version '!All checks passed.'
VERSION=2.1.299 expect 0 '' 'ran: validate .' 'skipped: needs Claude Code 2.1.300' '!ran: test' 'All checks passed.'

[ "$failures" = 0 ] || { echo "$failures failed"; exit 1; }
echo 'All tests of check.sh passed.'
