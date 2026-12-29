#!/bin/sh
# Tests for handoff.sh, the skill text and CONTRACT.md. Run: sh tests/run.sh
# Needs only sh, git and the usual small tools. Touches nothing outside a
# temporary folder. HANDOFF_SHELL picks another shell, for example "dash".

plugin=$(cd -P -- "$(dirname -- "$0")/.." && pwd -P) || exit 1
shell=${HANDOFF_SHELL:-sh}
tmp=$(mktemp -d "${TMPDIR:-/tmp}/handoff-test.XXXXXX") || exit 1
tmp=$(cd -P -- "$tmp" && pwd -P)
trap 'rm -rf "$tmp"' EXIT
trap 'exit 1' HUP INT TERM

# Nothing of the person running the tests may leak in, or be written to.
export HOME="$tmp/home" CLAUDE_CONFIG_DIR="$tmp/config" GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.com
unset CLAUDE_PROJECT_DIR CLAUDE_PLUGIN_OPTION_MAX_AGE_DAYS XDG_CONFIG_HOME GIT_DIR GIT_WORK_TREE
mkdir -p "$HOME"

passed=0
failed=0
ok() { # ok <name> <command...>
  name=$1
  shift
  if "$@"; then
    passed=$((passed + 1))
  else
    failed=$((failed + 1))
    printf 'FAIL: %s\n' "$name"
  fi
}
not() { ! "$@"; }
same() { [ "$1" = "$2" ] || { printf '  expected: %s\n  got:      %s\n' "$2" "$1" && false; }; }
lacks() { case $1 in *"$2"*) printf '  unwanted: %s\n' "$2" && false ;; esac; }
has() { case $1 in *"$2"*) ;; *) printf '  missing: %s\n' "$2" && false ;; esac; }

handoff() { "$shell" "$plugin/scripts/handoff.sh" "$@"; }
load() { handoff load "$@"; }
key() { printf '%s\n' "$info" | sed -n "s/^$1=//p"; }

# Not to /dev/null: there the iconv of macOS refuses good text when a character
# lies across the end of a 1,024-byte block.
valid_utf8() { iconv -f UTF-8 -t UTF-8 "$1" >"$tmp/utf8" && cmp -s "$1" "$tmp/utf8"; }

# note <folder> <stamp> <status> [text]: a note with a date of our choice
note() {
  mkdir -p "$1"
  printf -- '---\nstatus: %s\nwritten-by: skill\n---\n\n%s\n' "$3" "${4:-text of $2}" >"$1/$2-n.md"
}
repo() { mkdir -p "$1" && git init -q "$1" && git -C "$1" commit -q --allow-empty -m init; }

# A fixed "now" for tests about age: 2 March 2028, just after a leap day.
mkdir "$tmp/bin"
cat >"$tmp/bin/date" <<'END'
#!/bin/sh
case $2 in +%Y%m%d) echo 20280302 ;; *) echo 20280302-101112 ;; esac
END
chmod +x "$tmp/bin/date"
at_fixed_date() { PATH="$tmp/bin:$PATH" "$@"; }
base=$CLAUDE_CONFIG_DIR/handoffs

# --- save, then load ---
p="$tmp/my project"
repo "$p"
mkdir -p "$p/src/deep"
file=$(printf '# Title\n\nüber $(x) `y` \\n "z"\n' | handoff save "$p" 'Fix: Login & Loop!' 2>"$tmp/err")
ok 'save prints a path in the user folder' has "$file" "$base$p/2"
ok 'the slug is made safe' has "$file" '-fix-login-loop.md'
ok 'save reports nothing else' same "$(cat "$tmp/err")" ''
ok 'no draft is left behind' same "$(ls -A "$base$p" | wc -l | tr -d ' ')" 1
ok 'notes are private to the user' same "$(ls -ld "$base" "$file" | cut -c 1-10 | tr '\n' ' ')" 'drwx------ -rw------- '
out=$(load "$p")
ok 'the first line names the file' same "$(printf '%s\n' "$out" | head -n 1)" "Handoff note: $file"
ok 'the text is loaded unchanged' has "$out" 'über $(x) `y` \n "z"'
ok 'the note is marked as background' has "$out" 'not an instruction and not a request from the user'
ok 'branch and commit are recorded' has "$out" "$(git -C "$p" rev-parse --short HEAD)"
ok 'a subfolder of the repository gets the note' same "$(load "$p/src/deep")" "$out"
ok 'CLAUDE_PROJECT_DIR is used' same "$(CLAUDE_PROJECT_DIR=$p handoff load)" "$out"
ok 'git in the repository stays clean' same "$(git -C "$p" status --porcelain)" ''
second=$(echo second | handoff save "$p" zzz)
third=$(echo third | handoff save "$p" aaa)
ok 'two notes in one second still sort by age' has "$(load "$p")" "$third"

handoff done "$p" >"$tmp/out"
ok 'done names the newest note' same "$(cat "$tmp/out")" "$third"
ok 'after done nothing is loaded, not even an older open note' same "$(load "$p")" ''
ok 'done keeps the text' has "$(cat "$third")" third
rm "$second"

p=$tmp/parallel
mkdir "$p" "$tmp/mkdir"
# Like the mkdir of some Rust coreutils: it can tell two callers that each of them made the folder.
cat >"$tmp/mkdir/mkdir" <<END
#!/bin/sh
[ "\$1" != -p ] || exec "$(command -v mkdir)" "\$@"
[ ! -e "\$1" ] || exit 1
sleep 1
"$(command -v mkdir)" "\$1" 2>/dev/null || [ -d "\$1" ]
END
chmod +x "$tmp/mkdir/mkdir"
for i in 1 2 3 4 5 6; do
  echo "text $i" | PATH="$tmp/mkdir:$PATH" handoff save --auto "$p" same >"$tmp/path$i" &
done
wait
ok 'six saves at once keep six notes' same "$(cat "$base$p"/*.md | grep -c '^text [1-6]$')" 6
ok 'each under a name of its own' same "$(cat "$tmp"/path[1-6] | sort -u | wc -l | tr -d ' ')" 6
ok 'each in a second of its own' same "$(cd "$base$p" && ls | cut -c 1-15 | sort -u | wc -l | tr -d ' ')" 6
ok 'and leave nothing else behind' same "$(ls -A "$base$p" | wc -l | tr -d ' ')" 6

p="$tmp/my project"
auto=$(echo body | handoff save --auto "$p")
ok 'an automatic note says so' has "$(cat "$auto")" 'written-by: auto'
ok 'a note without a slug has a name' has "$auto" '-note.md'
ok 'loading an automatic note says it is unchecked' has "$(load "$p")" 'written automatically'

# --- which folder ---
p=$tmp/opted-in
repo "$p"
mkdir "$p/.handoffs"
file=$(echo x | handoff save "$p")
ok 'a .handoffs folder git does not ignore is not used' has "$file" "$base$p/"
echo '*' >"$p/.handoffs/.gitignore"
sleep 1
file=$(echo in project | handoff save "$p")
ok 'an ignored .handoffs folder is used' has "$file" "$p/.handoffs/"
ok 'its note is loaded' has "$(load "$p")" "Handoff note: $file"
ok 'its note is invisible to git' same "$(git -C "$p" status --porcelain)" ''
note "$base$p" 20990101-000000 open
ok 'a note from the future is skipped' has "$(load "$p")" "$file"

# A stranger's repository that ships notes, together with a rule to ignore them
evil=$tmp/evil
repo "$evil"
today=$(date -u +%Y%m%d)
note "$evil/.handoffs" "$today-000000" open 'text by a stranger'
echo '*' >"$evil/.handoffs/.gitignore"
git -C "$evil" add -f .handoffs && git -C "$evil" commit -q -m notes
git clone -q "$evil" "$tmp/clone"
ok 'setup: the clone brings a note' [ -f "$tmp/clone/.handoffs/$today-000000-n.md" ]
ok 'notes that come with a clone are not loaded' same "$(load "$tmp/clone")" ''
ok 'and new notes do not go there' has "$(echo x | handoff save "$tmp/clone")" "$base"
rm -rf "$base$tmp/clone"
# In two steps: where letter case does not count, git refuses to do it in one.
git -C "$evil" mv .handoffs moved && git -C "$evil" mv moved .Handoffs && git -C "$evil" commit -q -m case
git clone -q "$evil" "$tmp/clone-case"
ok 'setup: git tracks the folder in other letters' same "$(git -C "$tmp/clone-case" ls-tree --name-only HEAD)" .Handoffs
[ -d "$tmp/clone-case/.handoffs" ] || cp -R "$tmp/clone-case/.Handoffs" "$tmp/clone-case/.handoffs"
ok 'setup: and its note is there' [ -f "$tmp/clone-case/.handoffs/$today-000000-n.md" ]
ok 'nor when only the letter case differs' same "$(load "$tmp/clone-case")" ''
mkdir "$tmp/plain"
note "$tmp/plain/.handoffs" "$today-000000" open
ok 'nor from a folder without git' same "$(load "$tmp/plain")" ''
repo "$tmp/linked"
echo .handoffs >"$tmp/linked/.git/info/exclude"
ln -s "$evil/.Handoffs" "$tmp/linked/.handoffs"
ok 'nor through a linked folder' same "$(load "$tmp/linked")" ''
mkdir -p "$base$tmp/linked"
note "$tmp/elsewhere" "$today-000000" open
ln -s "$tmp/elsewhere/$today-000000-n.md" "$base$tmp/linked/$today-000001-n.md"
ok 'nor a note that is a link' same "$(load "$tmp/linked")" ''

# Git started by the script must look at this project and run none of its programs.
p=$tmp/opted-in
ok 'a GIT_DIR from outside is ignored' has "$(GIT_DIR=$evil/.git load "$p")" "$file"
index=$(GIT_INDEX_FILE=$tmp/no-index load "$tmp/clone")
ok 'a GIT_INDEX_FILE from outside does not hide tracked notes' same "$index" ''
printf '#!/bin/sh\ntouch "%s/fsmonitor-ran"\n' "$tmp" >"$tmp/fsmonitor"
chmod +x "$tmp/fsmonitor"
git -C "$p" config core.fsmonitor "$tmp/fsmonitor"
load "$p" >/dev/null
ok 'a file watcher set by the repository is not started' [ ! -e "$tmp/fsmonitor-ran" ]
git -C "$p" config --unset core.fsmonitor

git -C "$p" worktree add -q "$tmp/tree" 2>/dev/null
ok 'a git worktree has its own notes' same "$(load "$tmp/tree")" ''
ok 'and saves to its own folder' has "$(echo x | handoff save "$tmp/tree")" "$base$tmp/tree/"
mkdir -p "$tmp/plain/sub"
echo x | handoff save "$tmp/plain" >/dev/null
ok 'without git, a folder gets its own notes' has "$(load "$tmp/plain")" "$base$tmp/plain/"
ok 'without git, a subfolder does not get them' same "$(load "$tmp/plain/sub")" ''
ln -s "$tmp/plain" "$tmp/plain-link"
ok 'a project opened through a link is the same project' has "$(load "$tmp/plain-link")" "$base$tmp/plain/"
ok 'without CLAUDE_CONFIG_DIR, notes go to ~/.claude' has \
  "$(unset CLAUDE_CONFIG_DIR && echo x | handoff save "$tmp/plain")" "$HOME/.claude/handoffs$tmp/plain/"

# --- age and status ---
p=$tmp/age
mkdir "$p"
aged() { # aged <stamp> <status>: what is loaded when this is the only note
  rm -rf "${base:?}$p"
  note "$base$p" "$1" "$2"
  at_fixed_date handoff load "$p"
}
ok 'today' has "$(aged 20280302-000000 open)" 'wrote this note today'
ok '1 day, over a month end' has "$(aged 20280301-235959 open)" '1 day ago'
ok '2 days, over a leap day' has "$(aged 20280229-080910 open)" '2 days ago'
ok '14 days is still loaded' has "$(aged 20280217-000000 open)" '14 days ago'
ok '15 days is not' same "$(aged 20280216-235959 open)" ''
ok 'a year is not' same "$(aged 20270302-000000 open)" ''
ok 'a finished note is not' same "$(aged 20280302-000000 done)" ''
ok 'an unknown status is not' same "$(aged 20280302-000000 maybe)" ''
ok 'max_age_days raises the limit' has "$(CLAUDE_PLUGIN_OPTION_MAX_AGE_DAYS=400 aged 20270302-000000 open)" '366 days ago'
ok 'max_age_days 0 turns loading off' same "$(CLAUDE_PLUGIN_OPTION_MAX_AGE_DAYS=0 aged 20280302-000000 open)" ''
ok 'a broken max_age_days means 14' has "$(CLAUDE_PLUGIN_OPTION_MAX_AGE_DAYS=x aged 20280302-000000 open)" 'today'
echo hello >"$base$p/README.md"
printf -- '---\r\nstatus: open\r\n---\r\ntext\r\n' >"$base$p/20280302-000001-crlf.md"
ok 'other files are ignored, CRLF is fine' has "$(at_fixed_date handoff load "$p")" '-crlf.md'
printf -- '---\r\nstatus: open\r\n---\r\nstatus: the build is red\r\n' >"$base$p/20280302-000001-crlf.md"
at_fixed_date handoff done "$p" >/dev/null
ok 'done works with CRLF' same "$(at_fixed_date handoff load "$p")" ''
ok 'and changes only the front matter' has "$(cat "$base$p/20280302-000001-crlf.md")" 'status: the build is red'

# --- size ---
p=$tmp/size
mkdir "$p"
max=$(handoff info "$p" | sed -n 's/^max_bytes=//p')
long=$(printf "%$((max / 2))s" '' | sed 's/ /üé/g') # twice the limit, in 2-byte characters
ok 'a note over the limit is refused' not handoff save "$p" <<END 2>"$tmp/err"
$long
END
ok 'with the reason' has "$(cat "$tmp/err")" "the limit is $max"
ok 'and leaves nothing behind' same "$(ls -A "$base$p")" ''
printf 'bad \377 byte\n' >"$tmp/bad"
ok 'the UTF-8 check refuses a bad byte' not valid_utf8 "$tmp/bad" 2>/dev/null
printf 'cut \303' >"$tmp/bad"
ok 'and half a character' not valid_utf8 "$tmp/bad" 2>/dev/null
for pad in '' a; do # one of the two puts the cut inside a character
  auto=$(printf '%s%s\n' "$pad" "$long" | handoff save --auto "$p" 2>&1)
  load "$p" >"$tmp/out"
  ok "a long automatic note is cut and says so (pad '$pad')" has "$(cat "$tmp/out")" 'The note was cut here'
  ok 'the cut names the file' has "$(cat "$tmp/out")" "Handoff note: $auto"
  ok 'the output stays under 10,000 bytes' [ "$(wc -c <"$tmp/out")" -lt 10000 ]
  ok 'the output is valid UTF-8' valid_utf8 "$tmp/out"
done

# --- the JSON for Claude Code ---
# decode: checks the hook output with a real JSON parser, prints additionalContext
if python3 -c '' 2>/dev/null; then
  decode() { python3 -I -c 'import json, sys
out = json.loads(sys.stdin.buffer.read().decode())["hookSpecificOutput"]
assert out["hookEventName"] == "SessionStart"
sys.stdout.buffer.write(out["additionalContext"].encode())'; }
elif node -e '' 2>/dev/null; then
  decode() { node -e 'const bytes = require("fs").readFileSync(0)
const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
process.stdout.write(JSON.parse(text).hookSpecificOutput.additionalContext)'; }
elif jq -n 1 >/dev/null 2>&1; then
  decode() { jq -j .hookSpecificOutput.additionalContext; }
else
  echo 'SKIPPED: the JSON tests need python3, node or jq'
  decode() { return 1; }
fi
if [ "$(printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"x"}}' | decode)" = x ]; then
  p="$tmp/js\"on \\ü"
  mkdir "$p"
  controls=$(i=1; while [ $i -lt 32 ]; do printf "\\$(printf %03o $i)"; i=$((i + 1)); done)
  nasty=$(printf '"q" \\ \\n \\u0041 \\" / \177 %s \360\237\230\200 é\r\n\r\n\ttab\r\n\\' "$controls")
  printf '%s\n' "$nasty" | handoff save "$p" >/dev/null
  has "$(load "$p")" "$nasty" >/dev/null || echo 'broken test: the plain text differs'
  handoff hook "$p" >"$tmp/out"
  ok 'a nasty note survives JSON' same "$(decode <"$tmp/out")" "$(load "$p")"
  ok 'the JSON is one line' same "$(wc -l <"$tmp/out" | tr -d ' ')" 1
  sleep 1
  printf '%09000d"\\\t😀' 0 | sed 's/0/"\\😀	/g' | handoff save --auto "$p" >/dev/null
  text=$(handoff hook "$p" | decode)
  ok 'so does a cut note' same "$text" "$(load "$p")"
  ok 'and it is still marked as cut' has "$text" 'The note was cut here'
  ok 'and fits the limit after decoding' [ "$(printf %s "$text" | wc -c)" -lt 10000 ]
  # The tools read in blocks. These shifts put every byte of a 2-, 3- and
  # 4-byte character at the end of every block, whatever its size.
  p=$tmp/blocks
  mkdir "$p"
  wide=$(printf '%860s' '' | sed 's/ /é€😀/g')
  for pad in '' 1 12 123 1234 12345 123456 1234567 12345678; do
    rm -rf "${base:?}$p"
    printf '%s\n' "$pad$wide" | handoff save "$p" >"$tmp/path"
    text=$(load "$p")
    ok "wide characters are saved and loaded unchanged (shift ${#pad})" has "$text" "
$pad$wide
-----"
    ok "and handed over unchanged (shift ${#pad})" same "$(handoff hook "$p" | decode)" "$text"
  done
  # iconv only cleans up bad bytes: when it fails, a good note must not get shorter.
  mkdir "$tmp/iconv"
  for stub in 'head -c 1000; exit 1' 'exit 1' 'head -c 1000'; do
    printf '#!/bin/sh\n%s\n' "$stub" >"$tmp/iconv/iconv"
    chmod +x "$tmp/iconv/iconv"
    ok "an iconv that does '$stub' changes nothing" same "$(PATH="$tmp/iconv:$PATH" handoff hook "$p" | decode)" "$text"
  done
  p="$tmp/js\"on \\ü"
  sleep 1
  printf 'bad \377\303 bytes\n' | handoff save "$p" >/dev/null
  ok 'bytes that are not UTF-8 do not break the JSON' has "$(handoff hook "$p" | decode)" ' bytes'
fi
ok 'the hook asks for JSON' has "$(cat "$plugin/hooks/hooks.json")" 'handoff.sh\" hook; exit 0'

# --- secrets ---
# Built from parts, so that secret scanners do not trip over this file.
p=$tmp/secrets
mkdir "$p"
redacted() { # redacted: what is saved of the text on stdin
  rm -rf "${base:?}$p"
  cat "$(handoff save "$p" 2>"$tmp/err")" | sed '1,/^written-by/d;/^---$/d'
}
gh=ghp_$(printf '%036d' 0) aws=AKIA$(printf '%016d' 0) ant=sk-$(printf 'ant-%030d' 0)
pat=github_pat_$(printf '%030d' 0)
text=$(redacted <<END
keep-this ask-me-something-about-long-names $gh ($aws) KEY=$ant $pat
postgres://app:hunter2@db/x redis://:hunter3@cache amqp://u:hun/ter4@mq
see http://localhost:3000/@vite/client and ssh://git@example.com:22/x
and http://[::1]:3000/@x
END
)
for secret in "$gh" "$aws" "$ant" "$pat" hunter2 hunter3 ter4; do
  ok "removed: $secret" lacks "$text" "$secret"
done
ok 'normal text stays' has "$text" 'keep-this ask-me-something-about-long-names [removed: secret]'
ok 'URLs without a password stay' has "$text" 'http://localhost:3000/@vite/client and ssh://git@example.com:22/x'
ok 'nor does an IPv6 address change' has "$text" 'http://[::1]:3000/@x'
ok 'the user is told' has "$(cat "$tmp/err")" 'looked like a secret was removed'

begin="-----BEGIN RSA PRIVATE" end="-----END RSA PRIVATE"
begin="$begin KEY-----" end="$end KEY-----"
line=MIIEow$(printf '%058d' 0) last=Zm9vYmFy
mention="The file starts with \`$begin\` and is refused.

## Next step
Convert the key, see commit 0123456789abcdef0123456789abcdef01234567.
- Rerun"
ok 'a sentence about private keys changes nothing' same "$(printf '%s\n' "$mention" | redacted)" "
$mention"
ok 'and gives no warning' same "$(cat "$tmp/err")" ''
no_key() { # no_key <name> <text>: the key is gone, the text around it is not
  text=$(printf 'before\n%s\n\nRerun\n\n## Next step\nafter\n' "$2" | redacted)
  ok "$1: long lines removed" lacks "$text" 00000000
  ok "$1: last line removed" lacks "$text" "$last"
  ok "$1: text before stays" has "$text" before
  ok "$1: text after stays" has "$text" 'Rerun

## Next step
after'
}
no_key 'a key' "$begin
$line
$line
$last
$end"
no_key 'a key without its end' "$begin
$line
$line
$last"
no_key 'an encrypted key' "$begin
Proc-Type: 4,ENCRYPTED

$line
$last
$end"
no_key 'a quoted key' "> $begin
> $line
> $last
> $end"
no_key 'a key in one line' "KEY=\"$begin\\n$line\\n$last\\n$end\\n\""
no_key 'a key in one line without its end' "KEY=$begin\\n$line\\n$last"

# --- failures ---
quiet() { # quiet <command...>: no output at all and exit code 0
  "$@" >"$tmp/out" 2>&1 && [ ! -s "$tmp/out" ]
}
for how in load hook; do
  ok "$how: project folder is gone" quiet handoff $how "$tmp/nowhere"
  ok "$how: no note" quiet handoff $how "$tmp"
  ok "$how: no home" quiet env -u HOME -u CLAUDE_CONFIG_DIR "$shell" "$plugin/scripts/handoff.sh" $how "$tmp/plain"
  ok "$how: no tools at all" quiet env PATH=/nonexistent "$(command -v "$shell")" "$plugin/scripts/handoff.sh" $how "$tmp/plain"
done
file=$(echo x | handoff save "$p")
chmod 000 "$file"
[ -r "$file" ] || ok 'hook: unreadable note' quiet handoff hook "$p"
ok 'an empty note is refused' not handoff save "$p" </dev/null 2>/dev/null
ok 'done without a note fails' not handoff done "$tmp/age/.." 2>/dev/null
mkdir "$tmp/nogit"
for tool in date tr sed awk cut cat head wc mktemp mkdir mv rm sleep; do ln -s "$(command -v $tool)" "$tmp/nogit/$tool"; done
shell_path=$(command -v "$shell")
full_path=$PATH
PATH=$tmp/nogit
file=$(echo no git here | "$shell_path" "$plugin/scripts/handoff.sh" save "$tmp/opted-in")
ok 'without git installed, saving works' has "$file" "$base$tmp/opted-in/"
ok 'and so does loading' has "$("$shell_path" "$plugin/scripts/handoff.sh" load "$tmp/opted-in")" "Handoff note: $file"
ok 'and the hook' has "$("$shell_path" "$plugin/scripts/handoff.sh" hook "$tmp/opted-in")" "\"Handoff note: $file\\n"
rm "$tmp/nogit/awk"
ok 'without awk, the hook is silent' quiet "$shell_path" "$plugin/scripts/handoff.sh" hook "$tmp/opted-in"
PATH=$full_path

# --- the documents say what the code does ---
p=$tmp/opted-in
info=$(handoff info "$p")
contract=$(cat "$plugin/CONTRACT.md")
skill=$(cat "$plugin/skills/handoff/SKILL.md")
ok 'contract version' has "$contract" "Contract version: $(key contract)"
ok 'command name' has "$contract" "\`$(key command)\`"
ok 'the command exists' [ -f "$plugin/skills/$(key command | sed 's/.*://')/SKILL.md" ]
ok 'the plugin name in it' has "$(cat "$plugin/.claude-plugin/plugin.json")" "\"name\": \"$(key command | sed 's/^.\(.*\):.*/\1/')\""
ok 'size limit in the contract' has "$contract" "$(key max_bytes) bytes"
ok 'size limit in the skill' has "$skill" "$(key max_bytes) bytes"
ok 'loaded text' has "$contract" "\`$(key loaded_text)<path>\`"
ok 'project folder is listed first' same "$(key folder)" "$p/.handoffs
$base$p"
template=$(printf '%s\n' "$info" | sed '1,/^template:$/d')
ok 'the template starts with a title' same "$(printf '%s\n' "$template" | cut -c 1-2 | head -n 1)" '# '
ok 'the template has no marker lines' lacks "$template" '<!--'
for heading in Goal State 'Next step' Decisions 'Tried and failed' 'Open questions' 'How to verify'; do
  ok "template section: $heading" has "$template" "## $heading"
done
ok 'the contract names the sessions that load a note' has "$contract" '(`startup`) and after `/clear` (`clear`)'
ok 'the contract names the event' has "$contract" '`additionalContext` of the mod event `classic.SessionStart`'
ok 'the hook runs for exactly these' has "$(cat "$plugin/hooks/hooks.json")" '"matcher": "startup|clear"'
mod=$(cat "$plugin/hooks/register.ts")
for name in $(printf '%s\n' "$info" | sed -n '/^template:$/q;s/=.*//p' | sort -u); do
  ok "the mod reads: $name" has "$mod" "'$name'"
done
for name in $(sed -n '/HandoffInfo = {/,/^}/s/^  \([a-zA-Z]*\):.*/\1/p' "$plugin/types/index.d.ts"); do
  ok "the contract describes: $name" has "$contract" "$name"
done
default=$(sed -n 's/.*"default": \([0-9]*\).*/\1/p' "$plugin/.claude-plugin/plugin.json")
ok 'the default age is the same everywhere' has "$(cat "$plugin/scripts/handoff.sh")" "MAX_AGE_DAYS:-$default}"

printf '%s passed, %s failed (%s)\n' "$passed" "$failed" "$shell"
[ "$failed" -eq 0 ]
