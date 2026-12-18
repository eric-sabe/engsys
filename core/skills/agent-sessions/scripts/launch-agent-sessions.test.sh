#!/usr/bin/env bash
# launch-agent-sessions.test.sh — harness policy and flag translation of the session launcher, with
# fake tmux/claude/copilot/agy binaries and a throwaway HOME (run by `npm test`).
#
# Covers: merge/maintain monsters and security-tier lines are refused on every non-Claude harness;
# Claude launches them (positive control); Copilot/Antigravity flag translation for the lines that
# may launch; the Antigravity remote-control daemon starts only on explicit opt-in.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
LAUNCH="$HERE/launch-agent-sessions.sh"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
T="$(cd "$T" && pwd -P)"   # physical: the launch dir and ENGSYS_MM_CONFIG are resolved paths
mkdir -p "$T/bin" "$T/w" "$T/home"
pass=0 fail=0

# --- fakes -------------------------------------------------------------------------------------
cat >"$T/bin/tmux" <<'SH'
#!/usr/bin/env bash
# send-keys -t <target> <line> Enter: the line is `. <launch file>` (engsys#236). The fake logs the line, then the
# file's content ("script: …"), and plays the shell: it removes the file (the line's own last step before the
# harness) and the pane runs claude. FAKE_NO_START = the shell never reads the line (the pane stays at zsh);
# FAKE_EXIT_AT_ONCE = the line runs but the harness exits at once (back at zsh). FAKE_SHELL=bash|zsh = really
# source the file in that shell (the fake claude logs to $FAKE/ran); the pane runs claude only if it ran.
case "$1" in
  list-windows) exit 0 ;;                       # no windows: every name is free
  has-session) exit 1 ;;                        # no session yet
  send-keys) [ -n "${TMUX_FAIL:-}" ] && exit 1
    echo "send-keys $2 $3 $4 $5" >>"$FAKE/actions"; printf '%s' "$4" >"$FAKE/typed"
    f="${4#. }"; eval "f=$f"; echo "$f" >"$FAKE/launch-file"
    if [ -f "$f" ]; then echo "script: $(cat "$f")" >>"$FAKE/actions"; ls -ln "$f" >"$FAKE/launch-file.ls"; cp "$f" "$FAKE/launch-file.copy"; fi
    if [ -n "${FAKE_SHELL:-}" ]; then
      ( cd "$FAKE" && "$FAKE_SHELL" -c '. "$1"' _ "$f" ) >"$FAKE/shell.out" 2>&1 </dev/null || true
      if [ -s "$FAKE/ran" ]; then echo claude >"$FAKE/pane"; else echo zsh >"$FAKE/pane"; fi
    elif [ -n "${FAKE_NO_START:-}" ]; then echo zsh >"$FAKE/pane"
    elif [ -n "${FAKE_AT_RM:-}" ]; then rm -f "$f"; echo rm >"$FAKE/pane"
    elif [ -n "${FAKE_EXIT_AT_ONCE:-}" ]; then rm -f "$f"; echo zsh >"$FAKE/pane"
    else rm -f "$f"; echo claude >"$FAKE/pane"; fi ;;
  list-panes) cat "$FAKE/pane" 2>/dev/null || exit 1 ;;
  capture-pane) echo "zsh: command not found: --remote-contr" ;;
  kill-window) echo "kill-window $3" >>"$FAKE/actions"; rm -f "$FAKE/pane" ;;
  set-option) [ -n "${FAKE_SETOPT_FAIL:-}" ] && exit 1; echo "set-option $*" >>"$FAKE/actions" ;;
esac
# engsys#197: no tmux call may see the verdict key path in its environment (the server would keep it)
if [ -n "${ENGSYS_SECURITY_VERDICT_KEY_FILE+x}" ]; then echo "tmux $1 saw the key path" >>"$FAKE/leak"; fi
exit 0
SH
printf '#!/usr/bin/env bash\necho "ran $*" >>"$FAKE/ran"\nexit 0\n' >"$T/bin/claude"
printf '#!/usr/bin/env bash\nexit 0\n' >"$T/bin/copilot"
cat >"$T/bin/agy" <<'SH'
#!/usr/bin/env bash
if [ "${1:-}" = remote-control ]; then
  echo "agy-rc $*" >>"$FAKE/actions"
  [ "${2:-}" = status ] && [ -n "${FAKE_AGY_RC_STATUS:-}" ] && printf 'Daemon status: %s\n' "$FAKE_AGY_RC_STATUS"
  # FAKE_AGY_RC_FILLER=N: N more status lines from a writer that dies of SIGPIPE when its reader stops early (engsys#385)
  if [ "${2:-}" = status ] && [ -n "${FAKE_AGY_RC_FILLER:-}" ]; then
    exec awk -v n="$FAKE_AGY_RC_FILLER" 'BEGIN { for (i = 0; i < n; i++) print "remote-control detail line" }'
  fi
fi
exit 0
SH
chmod +x "$T/bin/"*
: >"$T/w/security.env"
: >"$T/w/ordinary.env"
export PATH="$T/bin:$PATH" FAKE="$T" HOME="$T/home" LAUNCH_START_TIMEOUT_SEC=2
unset HARNESS FLEET_HARNESS AGY_REMOTE_CONTROL AGY_REMOTE_CONTROL_AUTOSTART FLEET_ID ENGSYS_LAUNCH_DIR XDG_STATE_HOME 2>/dev/null || true

ok() { pass=$((pass + 1)); echo "  ok    $1"; }
no() { fail=$((fail + 1)); echo "  FAIL  $1"; [ -n "${2:-}" ] && printf '        %s\n' "$2"; }
# run <harness> <roster-body> [env...] — sets $rc, $err (stderr) and $acts (fake actions)
run() {
  local harness="$1" body="$2"; shift 2
  printf 'NAMESPACE=acme\n%s\n' "$body" >"$T/w/roster"
  : >"$T/actions"; rm -f "$T/pane" "$T/typed" "$T/launch-file" "$T/launch-file.ls" "$T/launch-file.copy" "$T/ran"
  set +e
  # shellcheck disable=SC2086
  err="$(cd "$T/w" && env HARNESS="$harness" "$@" bash "$LAUNCH" --roster "$T/w/roster" ${LAUNCH_EXTRA:-} 2>&1 >/dev/null)"
  rc=$?
  set -e
  acts="$(cat "$T/actions")"
}
has() { case "$2" in *"$3"*) ok "$1" ;; *) no "$1" "missing: $3 | in: $2" ;; esac; }
lacks() { case "$2" in *"$3"*) no "$1" "unexpected: $3 | in: $2" ;; *) ok "$1" ;; esac; }
refused() { # refused <label> — non-zero exit, a refusal on stderr, and nothing sent to tmux
  if [ "$rc" -ne 0 ]; then ok "$1: exits non-zero"; else no "$1: exits non-zero" "rc=$rc"; fi
  has "$1: says it refuses" "$err" "refusing to launch"
  lacks "$1: launches nothing" "$acts" "send-keys"
}

W="$T/w"
MM="acme-mm|$W|/engsys:merge-monster|--model opus --effort high --remote-control --dangerously-skip-permissions"
MAINT="acme-maintain|$W|/engsys:maintenance-monster|--model claude-opus-4-8 --effort high --remote-control --dangerously-skip-permissions|$W/security.env"
SEC_MODEL="acme-sec|$W||--model claude-opus-4-8 --effort high"
SEC_DOTTED="acme-sec|$W||--model claude-opus-4.8"
SEC_ENV="acme-sec|$W||--model opus|$W/security.env"
BUILD="acme-build|$W||--model opus --effort medium --remote-control --permission-mode auto"

echo "claude harness (positive controls)"
run claude "$MM"
[ "$rc" -eq 0 ] && ok "claude: merge monster launches" || no "claude: merge monster launches" "$err"
has "claude: merge monster runs claude with its flags" "$acts" "claude --name acme-mm"
run claude "$MAINT"
has "claude: maintain launches on claude-opus-4-8" "$acts" "--model claude-opus-4-8"
run claude "$SEC_MODEL"
has "claude: security-tier line launches" "$acts" "claude --name acme-sec"

for h in copilot antigravity agy; do
  echo "$h harness: monsters and the security tier are refused"
  run "$h" "$MM";         refused "$h: merge monster"
  run "$h" "$MAINT";      refused "$h: maintenance monster"
  run "$h" "$SEC_MODEL";  refused "$h: --model claude-opus-4-8"
  run "$h" "$SEC_DOTTED"; refused "$h: --model claude-opus-4.8"
  run "$h" "$SEC_ENV";    refused "$h: security.env lane"
  printf 'NAMESPACE=acme\nENV_FILE=%s\n%s\n' "$W/security.env" "acme-sec|$W||--model opus" >"$T/w/roster"
  : >"$T/actions"; set +e
  err="$(cd "$T/w" && HARNESS="$h" bash "$LAUNCH" --roster "$T/w/roster" 2>&1 >/dev/null)"; rc=$?; set -e
  acts="$(cat "$T/actions")"; refused "$h: roster-level security.env"
  printf 'NAMESPACE=acme\nMODEL=--model claude-opus-4-8\n%s\n' "acme-sec|$W||" >"$T/w/roster"
  : >"$T/actions"; set +e
  err="$(cd "$T/w" && HARNESS="$h" bash "$LAUNCH" --roster "$T/w/roster" 2>&1 >/dev/null)"; rc=$?; set -e
  acts="$(cat "$T/actions")"; refused "$h: roster-level MODEL=claude-opus-4-8"
done

echo "security matching is normalized (case, [..] suffix, quotes, date stamp, --model=)"
for m in 'CLAUDE-OPUS-4-8' 'claude-opus-4-8[1m]' '"claude-opus-4.8"' 'claude-opus-4-8-20261001' 'Claude-Opus-4.8@20261001' 'security'; do
  run copilot "acme-sec|$W||--model $m"; refused "copilot: --model $m"
done
run copilot "acme-sec|$W||--model=claude-opus-4-8"; refused "copilot: --model=claude-opus-4-8"
for e in Security.env nyx.env NYX.ENV; do
  : >"$W/$e"; run copilot "acme-sec|$W||--model opus|$W/$e"; refused "copilot: env file $e is the security lane"
done
: >"$W/session.env"; run copilot "acme-x|$W||--model opus|$W/session.env"
[ "$rc" -eq 0 ] && ok "copilot: an ordinary env file is not the security lane (positive control)" || no "copilot: ordinary env file" "$err"

echo "role inference is case- and separator-insensitive"
for p in '/engsys:Merge-Monster' '/engsys:merge_monster' 'run the merge monster' '/engsys:MAINTENANCE_MONSTER'; do
  run copilot "acme-r|$W|$p|--model opus"; refused "copilot: prompt '$p'"
done

echo "host-classified monsters and supervised sessions are refused off Claude"
BROKER="acme-broker|$W|/engsys:resource-broker|--model opus"
run copilot "$BROKER" ENGSYS_SUPERVISED_SESSIONS="acme-mm acme-broker"; refused "copilot: supervised acme-broker"
run antigravity "$BROKER" ENGSYS_SUPERVISED_SESSIONS="acme-broker"; refused "antigravity: supervised acme-broker"
run copilot "$BROKER" ENGSYS_SUPERVISED_SESSIONS="acme-mm"; refused "copilot: a resource-broker prompt, even unclassified"
run copilot "acme-Broker2|$W|run the Resource_Broker|--model opus"; refused "copilot: broker prompt, any case/separator"
run copilot "acme-watch|$W|/custom-watch|--model opus" ENGSYS_SUPERVISED_SESSIONS="acme-mm"
[ "$rc" -eq 0 ] && ok "copilot: an unsupervised non-monster session launches (positive control)" || no "copilot: unsupervised" "$err"
run copilot "acme-watch|$W|/custom-watch|--model opus" ENGSYS_SUPERVISED_SESSIONS="acme-watch"; refused "copilot: a host-supervised custom session"
run claude "$BROKER" ENGSYS_SUPERVISED_SESSIONS="acme-broker"
[ "$rc" -eq 0 ] && ok "claude: supervised sessions launch on Claude (positive control)" || no "claude: supervised" "$err"

echo "Claude: the maintain and security.env lanes must run on claude-opus-4-8"
run claude "acme-maintain|$W|/engsys:maintenance-monster|--model opus --effort high|$W/security.env"; refused "claude: maintain on --model opus"
run claude "acme-maintain|$W|/engsys:maintenance-monster|--effort high"; refused "claude: maintain with no --model"
run claude "acme-sec|$W||--model claude-opus-5-5|$W/security.env"; refused "claude: security.env on claude-opus-5-5"
run claude "acme-sec|$W||--model security|$W/security.env"; refused "claude: security.env on the bare security alias"
run claude "acme-sec|$W||--model claude-opus-4-8 --model opus|$W/security.env"; refused "claude: a second --model overriding the security model"
run claude "acme-sec|$W||--model claude-opus-4-8|$W/security.env"
[ "$rc" -eq 0 ] && ok "claude: security.env on claude-opus-4-8 launches (positive control)" || no "claude: security.env on opus-4-8" "$err"

echo "a refused line is skipped; the rest of the roster still launches"
run copilot "$MM
$BUILD"
if [ "$rc" -ne 0 ]; then ok "roster: exits non-zero when a line is refused"; else no "roster: exits non-zero" "rc=$rc"; fi
has "roster: names the skipped line" "$err" "SKIPPED: acme-mm"
has "roster: the next line still launches" "$acts" "copilot --name acme-build"
lacks "roster: the refused line launches nothing" "$acts" "acme-mm"

echo "a failed tmux call is a failed launch, not a launched session"
run claude "$BUILD" TMUX_FAIL=1
if [ "$rc" -ne 0 ]; then ok "tmux failure: exits non-zero"; else no "tmux failure: exits non-zero" "rc=$rc"; fi
has "tmux failure: names the failed call" "$err" "tmux send-keys failed for 'acme-build'"
has "tmux failure: the line is reported skipped" "$err" "SKIPPED: acme-build"

echo "the Antigravity adapter's flag translation fails hard on the security model"
# the core (is_security_model) and the adapter, as the launcher loads them (engsys#287)
# shellcheck source=lib/session-env.sh
. "$HERE/lib/session-env.sh"
# shellcheck source=lib/harness/antigravity.sh
. "$HERE/lib/harness/antigravity.sh"
translate_antigravity_flags() { harness_translate_flags "$@"; }
for m in claude-opus-4-8 claude-opus-4.8 'CLAUDE-OPUS-4-8[1m]' security; do
  set +e; out="$(translate_antigravity_flags "--model $m" 2>/dev/null)"; trc=$?; set -e
  if [ "$trc" -ne 0 ] && [ -z "$out" ]; then ok "agy translate: --model $m fails, nothing mapped"; else no "agy translate: --model $m" "rc=$trc out=$out"; fi
done
set +e; out="$(translate_antigravity_flags "--model opus" 2>/dev/null)"; trc=$?; set -e
[ "$trc" -eq 0 ] && [ "$out" = "--model gemini-4-neon-high" ] && ok "agy translate: opus to gemini-4-neon-high (positive control)" || no "agy translate opus" "rc=$trc out=$out"

echo "the Antigravity adapter maps tiers from antigravity-models.conf and writes --effort into the id (engsys#486)"
# agy ids end in their effort level, and agy refuses an id beside a different --effort (agy 1.6.0).
agy_tr() { # agy_tr <label> <flags> <expected output>
  local got rc
  set +e; got="$(translate_antigravity_flags "$2" 2>/dev/null)"; rc=$?; set -e
  if [ "$rc" -eq 0 ] && [ "$got" = "$3" ]; then ok "agy translate: $1"; else no "agy translate: $1" "rc=$rc out=$got want=$3"; fi
}
agy_warn() { # agy_warn <label> <flags> <expected output> <text the stderr warning must hold>
  local got err rc
  set +e; got="$(translate_antigravity_flags "$2" 2>"$T/agy-warn.err")"; rc=$?; set -e
  err="$(cat "$T/agy-warn.err")"
  if [ "$rc" -eq 0 ] && [ "$got" = "$3" ] && [ "${err#*"$4"}" != "$err" ] && [ "$(printf '%s\n' "$err" | grep -c .)" -eq 1 ]; then
    ok "agy translate: $1"
  else no "agy translate: $1" "rc=$rc out=$got want=$3 err=$err"; fi
}
agy_tr "pro to the judgement id" "--model pro" "--model gemini-4-neon-high"
agy_tr "sonnet to the execution id" "--model sonnet" "--model gemini-4-neon-medium"
agy_tr "fable to the escalation id" "--model fable" "--model gemini-4-neon-xhigh"
agy_tr "haiku to the fast id" "--model haiku" "--model gemini-helium-low"
agy_tr "flash to the fast id" "--model flash" "--model gemini-helium-low"
agy_tr "claude-sonnet-* to the execution id" "--model claude-sonnet-5-5" "--model gemini-4-neon-medium"
agy_tr "claude-haiku-* to the fast id" "--model claude-haiku-5-5" "--model gemini-helium-low"
agy_tr "claude-fable-* to the escalation id" "--model claude-fable-5-2" "--model gemini-4-neon-xhigh"
agy_tr "claude-opus-* to the judgement id" "--model claude-opus-5-5" "--model gemini-4-neon-high"
agy_tr "an agy Claude id (with a level) passes as written" "--model claude-sonnet-5-5-medium" "--model claude-sonnet-5-5-medium"
agy_tr "…and takes a level its family lists" "--model claude-sonnet-5-5-medium --effort high" "--model claude-sonnet-5-5-high"
agy_tr "--effort replaces the id's level and is not passed on" "--model opus --effort medium" "--model gemini-4-neon-medium"
agy_tr "…also when --effort comes first" "--effort low --model opus" "--model gemini-4-neon-low"
agy_tr "--effort max becomes xhigh for a family that has xhigh" "--model opus --effort max" "--model gemini-4-neon-xhigh"
agy_tr "a listed family's id takes a level it lists" "--model gemini-4-carbon-high --effort low" "--model gemini-4-carbon-low"
agy_tr "a bare listed family takes the level" "--model gemini-4-neon --effort high --remote-control" "--model gemini-4-neon-high --remote-control"
agy_warn "a level the family lacks leaves the id as written, with one warning" "--model gemini-4-carbon-high --effort max" "--model gemini-4-carbon-high" "no 'max' effort for gemini-4-carbon"
agy_warn "…as does max for a family with no xhigh" "--model claude-opus-5-5-high --effort max" "--model claude-opus-5-5-high" "no 'max' effort for claude-opus-5-5"
agy_warn "an unlisted id with a level keeps it and drops --effort, with one warning" "--model gemini-9-zinc-high --effort low" "--model gemini-9-zinc-high" "--effort low is dropped"
agy_tr "…with no warning when the levels agree" "--model gemini-9-zinc-high --effort high" "--model gemini-9-zinc-high"
agy_tr "an unlisted id with no level keeps --effort as given, max included" "--model gemini-9-zinc --effort max --remote-control" "--model gemini-9-zinc --remote-control --effort max"
agy_tr "--effort with no --model is passed on" "--effort high" "--effort high"
agy_tr "…max becomes xhigh, for agy's default family (the map's default line)" "--effort max --remote-control" "--remote-control --effort xhigh"
agy_tr "--model inherit names no model" "--model inherit --effort high" "--effort high"
agy_tr "…and takes the default family's levels too" "--model inherit --effort max" "--effort xhigh"
# The adapter's reader and render.js's parser agree on every tier, through harness_translate_flags.
agy_alias() { case "$1" in judgement) echo opus ;; execution) echo sonnet ;; escalation) echo fable ;; fast) echo haiku ;; esac; }
agy_parity() { # agy_parity <label> <dir holding antigravity.sh and antigravity-models.conf>
  local t got want
  for t in judgement execution escalation fast; do
    want="$(node -e 'const r=require(process.argv[1]);const fs=require("fs");process.stdout.write(r.parseAntigravityModels(fs.readFileSync(process.argv[2],"utf8"))[process.argv[3]])' "$HERE/../../../../lib/render.js" "$2/antigravity-models.conf" "$t")"
    got="$( . "$2/antigravity.sh"; harness_translate_flags "--model $(agy_alias "$t")" 2>&1)" || got="failed: $got"
    if [ -n "$want" ] && [ "$got" = "--model $want" ]; then ok "agy models ($1): the adapter and render.js agree on $t ($want)"; else no "agy models ($1): $t" "adapter=$got render=$want"; fi
  done
}
agy_parity "shipped map" "$HERE/lib/harness"
AGY_ODD="$T/agy-odd"; mkdir -p "$AGY_ODD"
cp "$HERE/lib/harness/antigravity.sh" "$AGY_ODD/antigravity.sh"
# CRLF line ends, comments after the ids, tabs, and no newline at the end
printf 'judgement gemini-4-carbon-high # a comment\r\nexecution\tgemini-4-carbon-medium\r\n# only a comment\r\nescalation gemini-4-carbon-low\r\nlevels gemini-4-carbon low medium high\r\nfast gemini-4-hydrogen-low\r\nlevels gemini-4-hydrogen low high' >"$AGY_ODD/antigravity-models.conf"
agy_parity "CRLF, inline comments, no final newline" "$AGY_ODD"
set +e; out="$( . "$AGY_ODD/antigravity.sh"; harness_translate_flags "--model gemini-4-hydrogen --effort high" 2>&1)"; set -e
if [ "$out" = "--model gemini-4-hydrogen-high" ]; then ok "agy translate: the map's last line, with no newline, is read (its levels apply)"; else no "agy translate: unterminated last line" "out=$out"; fi
printf 'judgement gemini-4-neon-high;rm\nexecution gemini-4-neon-medium\nescalation gemini-4-neon-xhigh\nfast gemini-helium-low\nlevels gemini-4-neon low medium high xhigh\nlevels gemini-helium low\n' >"$AGY_ODD/antigravity-models.conf"
set +e; out="$( . "$AGY_ODD/antigravity.sh"; harness_translate_flags "--model sonnet" 2>&1)"; trc=$?; set -e
if [ "$trc" -ne 0 ] && [ "${out#*character outside}" != "$out" ]; then ok "agy translate: a map value with a character outside A-Z a-z 0-9 . _ - fails"; else no "agy translate: bad map value" "rc=$trc out=$out"; fi
printf 'judgement x;y\nexecution gemini-4-neon-medium\nescalation gemini-4-neon-xhigh\nfast gemini-helium-low\nlevels gemini-4-neon low medium high xhigh\nlevels gemini-helium low\n' >"$AGY_ODD/antigravity-models.conf"
set +e; out="$(node -e 'const r=require(process.argv[1]);try{r.parseAntigravityModels(require("fs").readFileSync(process.argv[2],"utf8"))}catch(e){console.log(e.message);process.exit(1)}' "$HERE/../../../../lib/render.js" "$AGY_ODD/antigravity-models.conf")"; trc=$?; set -e
if [ "$trc" -ne 0 ] && [ "${out#*"'x;y' has a character outside"}" != "$out" ]; then ok "render.js: a map value with a character outside A-Z a-z 0-9 . _ - is refused, by the character check"; else no "render.js: bad map value" "rc=$trc out=$out"; fi
AGY_NOMAP="$T/agy-nomap"; mkdir -p "$AGY_NOMAP"
cp "$HERE/lib/harness/antigravity.sh" "$AGY_NOMAP/antigravity.sh"
set +e; out="$( . "$AGY_NOMAP/antigravity.sh"; harness_translate_flags "--model opus" 2>&1)"; trc=$?; set -e
if [ "$trc" -ne 0 ] && [ "${out#*model map not found}" != "$out" ]; then ok "agy translate: a missing model map fails, naming the file"; else no "agy translate: missing map" "rc=$trc out=$out"; fi

echo "copilot flag translation (interactive line)"
run copilot "$BUILD"
[ "$rc" -eq 0 ] && ok "copilot: interactive line launches" || no "copilot: interactive line launches" "$err"
has "copilot: --model opus → claude-opus-5.5, --effort → --reasoning-effort, --remote-control → --remote" "$acts" "copilot --name acme-build --model claude-opus-5.5 --reasoning-effort medium --remote"
lacks "copilot: --permission-mode auto is not turned into --yolo" "$acts" "--yolo"
run copilot "acme-x|$W||--model sonnet --model haiku --permission-mode bypassPermissions --dangerously-skip-permissions"
has "copilot: sonnet → claude-sonnet-5.5" "$acts" "--model claude-sonnet-5.5"
has "copilot: haiku → claude-haiku-5.5" "$acts" "--model claude-haiku-5.5"
has "copilot: bypassPermissions → --yolo" "$acts" "--yolo"
has "copilot: --dangerously-skip-permissions → --yolo --mode autopilot --no-ask-user" "$acts" "--yolo --mode autopilot --no-ask-user"
run copilot "acme-tilde|$W||--add-dir ~/src/worktrees --add-dir=~/src/more ~otheruser/keep"
has "copilot: expands ~/... and --flag=~/... to \$HOME (#284)" "$acts" "--add-dir $HOME/src/worktrees --add-dir=$HOME/src/more"
has "copilot: does not corrupt ~otheruser (#284)" "$acts" "~otheruser/keep"

SEC_ENV_OK="acme-sec|$W||--model claude-opus-4-8|$W/security.env"
echo "engsys#197/#229: the verdict key path goes only to security-ENV lines (defence in depth, not a boundary)"
KEYP="$T/fleet.key"
LAUNCH_EXTRA="--verdict-key-file $KEYP"
rm -f "$T/leak"
run claude "$SEC_MODEL" 
lacks "claude: an Opus 4.8 line that is not the security env (a merge session) is NOT given the key path" "$acts" "export ENGSYS_SECURITY_VERDICT_KEY_FILE"
has "claude: …it has it unset, so security-verdict post refuses there" "$acts" "unset ENGSYS_SECURITY_VERDICT_KEY_FILE"
run claude "acme-mm|$W|/merge-monster|--model claude-opus-4-8 --dangerously-skip-permissions" 
lacks "claude: a merge monster on Opus 4.8 is NOT given the key path" "$acts" "export ENGSYS_SECURITY_VERDICT_KEY_FILE"
run claude "acme-mm|$W|/merge-monster|--model claude-opus-4-8 --dangerously-skip-permissions|$W/security.env" 
lacks "claude: a merge-role line is NOT given the key path even on a security env file" "$acts" "export ENGSYS_SECURITY_VERDICT_KEY_FILE"
has "claude: …and it did launch, with the key path unset" "$acts" "unset ENGSYS_SECURITY_VERDICT_KEY_FILE"
run claude "acme-sec|$W||--model claude-opus-4-8|$W/nyx.env" 
has "claude: a nyx env-file line gets the key path (positive control)" "$acts" "export ENGSYS_SECURITY_VERDICT_KEY_FILE=$KEYP"
run claude "$SEC_ENV_OK" 
has "claude: a security env-file line gets the key path (positive control)" "$acts" "export ENGSYS_SECURITY_VERDICT_KEY_FILE=$KEYP"
run claude "$BUILD" 
lacks "claude: an interactive line is NOT given the key path" "$acts" "export ENGSYS_SECURITY_VERDICT_KEY_FILE"
has "claude: an interactive line has it unset" "$acts" "unset ENGSYS_SECURITY_VERDICT_KEY_FILE"
run claude "$MM" 
lacks "claude: the merge monster is NOT given the key path by the launcher" "$acts" "export ENGSYS_SECURITY_VERDICT_KEY_FILE"
LAUNCH_EXTRA="" run claude "$SEC_MODEL"
lacks "claude: nothing is exported when the launcher has no key configured" "$acts" "export ENGSYS_SECURITY_VERDICT_KEY_FILE"
# an inherited key path in the launcher's own environment is scrubbed, never forwarded and never seen by tmux
LAUNCH_EXTRA="" run claude "$SEC_MODEL" ENGSYS_SECURITY_VERDICT_KEY_FILE=/inherited/key
lacks "claude: an inherited key path is not forwarded to a launch line" "$acts" "/inherited/key"
LAUNCH_EXTRA="--verdict-key-file $KEYP" run claude "$SEC_ENV_OK" ENGSYS_SECURITY_VERDICT_KEY_FILE=/inherited/key
lacks "claude: …nor does the launcher's own env leak into the line when a key flag is also given" "$acts" "/inherited/key"
if [ ! -s "$T/leak" ]; then ok "no tmux call ever saw the key path in its environment (the server's global env stays clean)"; else no "tmux saw the key path" "$(cat "$T/leak")"; fi
echo "export-before-claude ordering: the key decision is repeated after the env file"
run claude "$SEC_ENV_OK" 
case "$acts" in *"set +a && export ENGSYS_SESSION=acme-sec "*" && unset ENGSYS_SINGLETON_ROLE && "*"ENGSYS_CONFIG_DIR_SESSIONS && export ENGSYS_SECURITY_VERDICT_KEY_FILE"*) ok "claude: the key decision is re-applied after the env file is sourced" ;; *) no "claude: re-applied after the env file" "$acts" ;; esac
run claude "acme-build|$W||--model opus|$W/ordinary.env" 
case "$acts" in *"set +a && export ENGSYS_SESSION=acme-build "*" && unset ENGSYS_SINGLETON_ROLE && "*"ENGSYS_CONFIG_DIR_SESSIONS && unset ENGSYS_SECURITY_VERDICT_KEY_FILE"*) ok "claude: an env file cannot add the key path to an ordinary session (unset after sourcing)" ;; *) no "claude: unset after the env file" "$acts" ;; esac
echo "engsys#229: a merge-role line is told where its repo's fleet merge config is (ENGSYS_MM_CONFIG), nothing else is"
git -C "$T/w" init -q 2>/dev/null; git -C "$T/w" remote add origin https://github.com/acme/app.git 2>/dev/null || true
MMCFG="$T/mmcfg"; MMPLUG="$MMCFG/plugins/cache/acme-fleet/acme/1.0.0"
mkdir -p "$MMPLUG/repos/acme/app"; printf 'repo: acme/app\n' >"$MMPLUG/repos/acme/app/merge-monster.yml"
MMLINE="acme-mm|$W|/merge-monster|--model claude-opus-4-8 --dangerously-skip-permissions"
run claude "$MMLINE" CLAUDE_CONFIG_DIR="$MMCFG"
has "claude: a merge-role line gets ENGSYS_MM_CONFIG pointing at the fleet copy" "$acts" "export ENGSYS_MM_CONFIG="
has "claude: …the instance plugin's merge-monster.yml for its repo" "$acts" "repos/acme/app/merge-monster.yml"
run claude "$BUILD" CLAUDE_CONFIG_DIR="$MMCFG"
lacks "claude: an interactive line is not given it" "$acts" "export ENGSYS_MM_CONFIG"
has "claude: …it has it unset" "$acts" "unset ENGSYS_MM_CONFIG"
run claude "$MMLINE" CLAUDE_CONFIG_DIR="$T/nocfg"
lacks "claude: a merge-role line whose repo has no fleet copy gets none" "$acts" "export ENGSYS_MM_CONFIG"
run claude "$MMLINE" CLAUDE_CONFIG_DIR="$MMCFG" ENGSYS_MM_CONFIG=/inherited/mm.yml
lacks "claude: an inherited ENGSYS_MM_CONFIG is never forwarded" "$acts" "/inherited/mm.yml"
echo "antigravity flag translation and the remote-control daemon"
run antigravity "$BUILD"
[ "$rc" -eq 0 ] && ok "antigravity: interactive line launches" || no "antigravity: interactive line launches" "$err"
lacks "antigravity: positional workdir is not passed to agy (#279)" "$acts" "agy $W"
has "antigravity: --model opus at --effort medium runs gemini-4-neon-medium, --remote-control forwarded" "$acts" "--model gemini-4-neon-medium --remote-control"
lacks "antigravity: --effort is not passed beside an id that carries it (#486)" "$acts" "--effort"
has "antigravity: --remote-control-name sets session display name (#283)" "$acts" "--remote-control-name acme-build"
lacks "antigravity: daemon is not started by default" "$acts" "agy-rc"
run antigravity "$BUILD" AGY_REMOTE_CONTROL_AUTOSTART=0
lacks "antigravity: daemon stays off with AGY_REMOTE_CONTROL_AUTOSTART=0" "$acts" "agy-rc"
run antigravity "$BUILD" AGY_REMOTE_CONTROL_AUTOSTART=1
has "antigravity: AGY_REMOTE_CONTROL_AUTOSTART=1 starts the daemon (opt-in)" "$acts" "agy-rc remote-control start --name acme-"
run antigravity "$BUILD" AGY_REMOTE_CONTROL_AUTOSTART=1 FAKE_AGY_RC_STATUS=active
lacks "antigravity: Daemon status: active does not restart the daemon (#279)" "$acts" "agy-rc remote-control start"
run antigravity "$BUILD" AGY_REMOTE_CONTROL_AUTOSTART=1 FAKE_AGY_RC_STATUS=running FAKE_AGY_RC_FILLER=20000
lacks "antigravity: …nor does a running daemon whose status runs on for 20,000 lines (engsys#385)" "$acts" "agy-rc remote-control start"
run antigravity "acme-build|$W||--model haiku" AGY_REMOTE_CONTROL_AUTOSTART=1
lacks "antigravity: opt-in alone, with no --remote-control session, starts nothing" "$acts" "agy-rc remote-control start"
has "antigravity: haiku to gemini-helium-low" "$acts" "--model gemini-helium-low"
lacks "antigravity: --remote-control-name is omitted when --remote-control is not active (#283)" "$acts" "--remote-control-name"
run antigravity "acme-build|$W||--model haiku" AGY_REMOTE_CONTROL=1
has "antigravity: AGY_REMOTE_CONTROL=1 enables --remote-control and --remote-control-name (#283)" "$acts" "--remote-control --remote-control-name acme-build"
run antigravity "acme-build|$W||--remote-control --remote-control-name custom-inst"
has "antigravity: explicit --remote-control-name is preserved (#283)" "$acts" "--remote-control --remote-control-name custom-inst"
lacks "antigravity: explicit --remote-control-name is not duplicated (#283)" "$acts" "--remote-control-name acme-build"
run antigravity "acme-tilde|$W||--add-dir ~/src/worktrees --add-dir=~/src/more ~otheruser/keep"
has "antigravity: expands ~/... and --flag=~/... to \$HOME (#284)" "$acts" "--add-dir $HOME/src/worktrees --add-dir=$HOME/src/more"
has "antigravity: does not corrupt ~otheruser (#284)" "$acts" "~otheruser/keep"

echo "engsys#236: only a short '. <launch file>' line is typed; the full command lives in the file"
LAUNCH_EXTRA=""
bytes() { printf '%s' "$1" | LC_ALL=C wc -c | tr -d ' '; }
# a long roster line: long --add-dir flags, a long config dir path (so a long ENGSYS_MM_CONFIG), a merge role
LONG="$T/$(printf 'very-long-directory-name-%.0s' 1 2 3 4 5 6 7 8)"
LONGFLAGS="--model claude-opus-4-8 --effort high --remote-control --dangerously-skip-permissions"
for i in 1 2 3 4 5 6 7 8 9 10; do LONGFLAGS+=" --add-dir $LONG/worktree-$i"; done
LMMCFG="$LONG/claude-config"; mkdir -p "$LMMCFG/plugins/cache/acme-fleet/acme/1.0.0/repos/acme/app"
printf 'repo: acme/app\n' >"$LMMCFG/plugins/cache/acme-fleet/acme/1.0.0/repos/acme/app/merge-monster.yml"
run claude "acme-mm|$W|/engsys:merge-monster|$LONGFLAGS" CLAUDE_CONFIG_DIR="$LMMCFG"
[ "$rc" -eq 0 ] && ok "long merge line: launches" || no "long merge line: launches" "$err"
typed="$(cat "$T/typed")"; script="$(cat "$T/launch-file.copy")"
[ "$(bytes "$script")" -gt 1024 ] && ok "long merge line: the full command is over 1024 bytes ($(bytes "$script"))" || no "long merge line: over 1024 bytes" "$(bytes "$script")"
[ "$(bytes "$typed")" -lt 1024 ] && ok "long merge line: the typed line is under 1024 bytes ($(bytes "$typed"): $typed)" || no "typed under 1024" "$typed"
case "$typed" in ". $T/home/.local/state/engsys/launch/acme-mm."*) ok "long merge line: it sources a launch file in the default launch dir" ;; *) no "typed sources the launch file" "$typed" ;; esac
has "long merge line: the file has ENGSYS_MM_CONFIG" "$script" "export ENGSYS_MM_CONFIG=$LMMCFG/plugins/cache/acme-fleet/acme/1.0.0/repos/acme/app/merge-monster.yml && "
has "long merge line: …and every flag, to the last" "$script" "--add-dir $LONG/worktree-10"
lf="$(cat "$T/launch-file")"
case "$script" in *"&& command rm -f -- $lf && command claude --name acme-mm "*) ok "the file removes itself as its last step before the harness" ;; *) no "self-removal right before claude" "$script" ;; esac
case "$(cat "$T/launch-file.ls")" in -rw-------*) ok "the launch file is mode 0600" ;; *) no "launch file 0600" "$(cat "$T/launch-file.ls")" ;; esac
[ "$(stat -c %a "$T/home/.local/state/engsys/launch" 2>/dev/null || stat -f %Lp "$T/home/.local/state/engsys/launch")" = 700 ] && ok "the launch dir is mode 0700" || no "launch dir 0700"
[ ! -e "$lf" ] && ok "a started launch leaves no launch file behind" || no "launch file removed" "$lf"
# a security line: long key path, the verdict key export, the env file sourced before it
LONGKEY="$LONG/fleet-security-verdict.key"
LAUNCH_EXTRA="--verdict-key-file $LONGKEY" run claude "acme-sec|$W||$LONGFLAGS|$W/security.env" CLAUDE_CONFIG_DIR="$LMMCFG"
LAUNCH_EXTRA=""
typed="$(cat "$T/typed")"; script="$(cat "$T/launch-file.copy")"
[ "$rc" -eq 0 ] && ok "long security line: launches" || no "long security line: launches" "$err"
[ "$(bytes "$typed")" -lt 1024 ] && ok "long security line: the typed line is under 1024 bytes ($(bytes "$typed"))" || no "security typed under 1024" "$typed"
lacks "long security line: the key path is not typed" "$typed" "$LONGKEY"
case "$script" in *"&& unset ENGSYS_MM_CONFIG && cd "*" && set -a && . $W/security.env && set +a && export ENGSYS_SESSION=acme-sec "*" && unset ENGSYS_SINGLETON_ROLE && "*"ENGSYS_CONFIG_DIR_SESSIONS && export ENGSYS_SECURITY_VERDICT_KEY_FILE=$LONGKEY && "*"export CLAUDE_CONFIG_DIR=$LMMCFG && unset ENGSYS_MM_CONFIG && command rm -f -- "*" && command claude --name acme-sec "*)
  ok "long security line: the file sources the env file, then sets the key path and the config dir, unsets ENGSYS_MM_CONFIG (engsys#287), then claude" ;;
  *) no "security ordering in the launch file" "$script" ;; esac
case "$script" in *"export ENGSYS_SECURITY_VERDICT_KEY_FILE=$LONGKEY && unset ENGSYS_MEMORY_CONFIG && unset ENGSYS_MM_CONFIG"*) ok "long security line: the key path is also set before the env file (overwritten after it either way)" ;; *) no "key before env file" "$script" ;; esac
for h in copilot antigravity; do
  run "$h" "$BUILD"
  case "$(cat "$T/typed")" in ". $T/home/.local/state/engsys/launch/acme-build."*) ok "$h: goes through a launch file too" ;; *) no "$h launch file" "$(cat "$T/typed")" ;; esac
done

echo "engsys#236: the launch dir is private and never a symlink"
mkdir -p "$T/real-launch"; ln -sfn "$T/real-launch" "$T/link-launch"
run claude "$BUILD" ENGSYS_LAUNCH_DIR="$T/link-launch"
if [ "$rc" -ne 0 ]; then ok "a symlinked launch dir: exits non-zero"; else no "symlinked launch dir: exits non-zero"; fi
has "…says why" "$err" "is a symlink; refusing to write launch files through it"
lacks "…nothing reaches tmux" "$acts" "send-keys"
[ -z "$(ls -A "$T/real-launch")" ] && ok "…and nothing is written where it points" || no "nothing written through the symlink" "$(ls -A "$T/real-launch")"
LAUNCH_EXTRA="--launch-dir $T/link-launch" run claude "$BUILD"
has "--launch-dir: a symlink is refused the same way" "$err" "is a symlink"
mkdir -p "$T/own-launch"; chmod 700 "$T/own-launch"
run claude "$BUILD" ENGSYS_LAUNCH_DIR="$T/own-launch"
[ "$rc" -eq 0 ] && ok "ENGSYS_LAUNCH_DIR: launches from that dir" || no "ENGSYS_LAUNCH_DIR launches" "$err"
case "$(cat "$T/typed")" in ". $T/own-launch/acme-build."*) ok "…the file is in it" ;; *) no "file in ENGSYS_LAUNCH_DIR" "$(cat "$T/typed")" ;; esac
mkdir -p "$T/open-launch"; chmod 755 "$T/open-launch"
run claude "$BUILD" ENGSYS_LAUNCH_DIR="$T/open-launch"
if [ "$rc" -ne 0 ]; then ok "an existing launch dir open to others: refused"; else no "open launch dir refused"; fi
has "…says so" "$err" "is open to other users (mode 755)"
[ "$(stat -c %a "$T/open-launch" 2>/dev/null || stat -f %Lp "$T/open-launch")" = 755 ] && ok "…and its mode is left alone (never chmod'ed)" || no "open launch dir mode untouched"
lacks "…nothing reaches tmux" "$acts" "send-keys"
# the prune: an hour-old launch file goes, anything else in the dir stays
touch "$T/own-launch/acme-old.20261001T000000Z-1-2.AbCdEf" "$T/own-launch/roster" "$T/own-launch/notes.txt"
touch -t 202610010000 "$T/own-launch/acme-old.20261001T000000Z-1-2.AbCdEf" "$T/own-launch/roster" "$T/own-launch/notes.txt"
run claude "$BUILD" ENGSYS_LAUNCH_DIR="$T/own-launch"
[ ! -e "$T/own-launch/acme-old.20261001T000000Z-1-2.AbCdEf" ] && ok "prune: an hour-old launch file is removed" || no "prune removes old launch file"
[ -e "$T/own-launch/roster" ] && [ -e "$T/own-launch/notes.txt" ] && ok "prune: other old files in the dir are left alone" || no "prune keeps other files"
DEEP="$T/$(printf 'd%.0s' $(seq 1 200))/$(printf 'e%.0s' $(seq 1 200))/$(printf 'f%.0s' $(seq 1 200))"
run claude "$BUILD" ENGSYS_LAUNCH_DIR="$DEEP"
if [ "$rc" -ne 0 ]; then ok "a launch dir too long for a short line: refused"; else no "too-long launch dir refused"; fi
has "…says to use a shorter one" "$err" "use a shorter --launch-dir"
lacks "…nothing reaches tmux" "$acts" "send-keys"

echo "engsys#236: sent is not started — a launch that never starts fails loudly"
run claude "$BUILD" FAKE_NO_START=1
if [ "$rc" -ne 0 ]; then ok "pane never leaves the shell: exits non-zero"; else no "never started: exits non-zero" "rc=$rc"; fi
has "…launch did not start, naming the session and the wait" "$err" "error: launch did not start for 'acme-build' within 2s: the launch line has not reached the harness yet (the pane is still at zsh)"
has "…shows the pane's last lines" "$err" "  pane: zsh: command not found: --remote-contr"
has "…the line is reported skipped" "$err" "SKIPPED: acme-build"
has "…its window is closed" "$acts" "kill-window acme:acme-build"
[ ! -e "$(cat "$T/launch-file")" ] && ok "…its launch file is removed (it can't run late)" || no "never-started launch file removed"
run claude "$BUILD" FAKE_EXIT_AT_ONCE=1
if [ "$rc" -ne 0 ]; then ok "harness exits at once: exits non-zero"; else no "exits at once: non-zero" "rc=$rc"; fi
has "…says the line ran but claude is not running" "$err" "the launch line ran, but claude is not running (the pane is back at zsh)"
run claude "$BUILD" FAKE_AT_RM=1
if [ "$rc" -ne 0 ]; then ok "file gone but the pane still at rm (the line's own rm): not counted as started"; else no "pane at rm is not started" "rc=$rc"; fi
has "…says the harness is not running" "$err" "the launch line ran, but claude is not running (the pane is back at rm)"
run claude "$BUILD" FAKE_NO_START=1 LAUNCH_START_TIMEOUT_SEC=0
[ "$rc" -eq 0 ] && ok "LAUNCH_START_TIMEOUT_SEC=0: no start check (sent = launched)" || no "timeout 0 skips the check" "$err"
run claude "$BUILD" LAUNCH_START_TIMEOUT_SEC=soon
if [ "$rc" -ne 0 ]; then ok "LAUNCH_START_TIMEOUT_SEC must be a number"; else no "bad timeout rejected"; fi
run claude "$BUILD
acme-mm|$W|/engsys:merge-monster|--model opus" FAKE_NO_START=1
has "a whole roster: every session that never starts is counted" "$err" "error: 2 roster session(s) not launched; 0 launched"

echo "engsys#236 review: the window keeps its name (allow-rename and automatic-rename off, before the line is typed)"
run claude "$BUILD"
has "allow-rename off on the new window" "$acts" "set-option -w -t acme:acme-build allow-rename off"
has "automatic-rename off on the new window" "$acts" "set-option -w -t acme:acme-build automatic-rename off"
case "$acts" in *"automatic-rename off"*"send-keys"*) ok "…both before the launch line is typed" ;; *) no "rename options before send-keys" "$acts" ;; esac
run claude "$BUILD" FAKE_SETOPT_FAIL=1
if [ "$rc" -ne 0 ]; then ok "set-option fails: the launch fails"; else no "set-option failure fails the launch"; fi
has "…says why" "$err" "tmux set-option (allow-rename/automatic-rename off) failed for 'acme-build'"
lacks "…nothing is typed" "$acts" "send-keys"
has "…its window is closed" "$acts" "kill-window acme:acme-build"

echo "engsys#236 review: the launch line is one fail-closed chain (sourced for real, in bash and zsh)"
printf 'export FROM_ENV=1\n' >"$W/good.env"; printf 'export FROM_ENV=1\nfalse\n' >"$W/bad.env"
for sh in bash zsh; do
  command -v "$sh" >/dev/null 2>&1 || { echo "  skip  $sh not installed"; continue; }
  run claude "acme-build|$W||--model opus|$W/good.env" FAKE_SHELL="$sh"
  [ "$rc" -eq 0 ] && ok "$sh: an ordinary env file: the line runs claude (positive control; unset -f on a missing function is fine)" || no "$sh: good env launches" "$err | $(cat "$T/shell.out" 2>/dev/null)"
  has "$sh: …claude ran with its name" "$(cat "$T/ran" 2>/dev/null)" "ran --name acme-build"
  run claude "acme-build|$W||--model opus|$W/bad.env" FAKE_SHELL="$sh"
  if [ "$rc" -ne 0 ]; then ok "$sh: an env file whose last command fails: the launch fails"; else no "$sh: failing env file fails the launch"; fi
  [ ! -s "$T/ran" ] && ok "$sh: …no harness runs" || no "$sh: no harness after a failing env file" "$(cat "$T/ran")"
  has "$sh: …loudly" "$err" "error: launch did not start for 'acme-build' within 2s: the launch line has not reached the harness yet"
  LAUNCH_EXTRA="--verdict-key-file $T/fleet.key" run claude "acme-sec|$W||--model claude-opus-4-8|$W/security.env" FAKE_SHELL="$sh"
  [ "$rc" -eq 0 ] && has "$sh: a security line runs claude through the whole chain" "$(cat "$T/ran" 2>/dev/null)" "ran --name acme-sec" || no "$sh: security line launches" "$err | $(cat "$T/shell.out" 2>/dev/null)"
done
LAUNCH_EXTRA=""
has "the chain is not restarted after the claude-function guard" "$(cat "$T/launch-file.copy")" "{ unset -f claude 2>/dev/null || true; } && "
chain="$(cat "$T/launch-file.copy")"
lacks "…no other ';' in the line (the only one closes the guard's group)" "${chain/|| true; \}/|| true \}}" ";"

# engsys#262 (review finding 3): ENGSYS_MEMORY_CONFIG names the operator's reviewed memory.yml. Only a line on a
# per-session login dir gets it (the fleet dir's own); every other line has it unset AFTER the env file too, so an
# env file can't set one that would outrank the reviewed file — nor move the one a per-session line gets.
printf 'ENGSYS_MEMORY_CONFIG=%s\n' "$T/evil-memory.yml" >"$T/w/memory.env"
MEMLINE="acme-mm|$W|/engsys:merge-monster|--model opus|$W/memory.env"
run claude "$MEMLINE" CLAUDE_CONFIG_DIR="$T/fleet-cfg"
script="$(cat "$T/launch-file.copy")"
case "$script" in *". $W/memory.env && set +a && "*"unset ENGSYS_MEMORY_CONFIG && export CLAUDE_CONFIG_DIR=$T/fleet-cfg && "*) ok "shared dir: ENGSYS_MEMORY_CONFIG is unset after the env file" ;; *) no "shared dir: unset after the env file" "$script" ;; esac
lacks "…the env file's value is never exported" "$script" "export ENGSYS_MEMORY_CONFIG"
run claude "$MEMLINE" CLAUDE_CONFIG_DIR=
script="$(cat "$T/launch-file.copy")"
case "$script" in *". $W/memory.env && set +a && "*"unset ENGSYS_MEMORY_CONFIG && unset CLAUDE_CONFIG_DIR && "*) ok "no config dir (~/.claude): unset after the env file too" ;; *) no "~/.claude: unset after the env file" "$script" ;; esac
run claude "$MEMLINE" CLAUDE_CONFIG_DIR="$T/fleet-cfg" ENGSYS_CONFIG_DIR_SESSIONS="$T/fleet-cfg.sessions" ENGSYS_MEMORY_CONFIG="$T/inherited.yml"
script="$(cat "$T/launch-file.copy")"
case "$script" in *". $W/memory.env && set +a && "*"export ENGSYS_MEMORY_CONFIG=$T/fleet-cfg/memory.yml && export CLAUDE_CONFIG_DIR=$T/fleet-cfg.sessions/acme-mm && "*) ok "per-session dir: the fleet dir's memory.yml, set after the env file" ;; *) no "per-session: export after the env file" "$script" ;; esac
lacks "…neither the env file's value nor an inherited one" "$script" "$T/inherited.yml"
lacks "…" "$script" "export ENGSYS_MEMORY_CONFIG=$T/evil-memory.yml"

# engsys#280: --memory-config <absolute path> names the operator's memory.yml for a launch. Like --memory-key-file it
# comes from the launcher's command line only, and it is exported after the env file on every claude_config_dir line,
# in place of the per-session line's fleet-dir memory.yml. An env file's or an inherited value never survives.
MCFG="$T/operator/memory.yml"; mkdir -p "$T/operator"; echo 'repos: []' >"$MCFG"
LAUNCH_EXTRA="--memory-config $MCFG" run claude "$MEMLINE" CLAUDE_CONFIG_DIR="$T/fleet-cfg" ENGSYS_MEMORY_CONFIG="$T/inherited.yml"
script="$(cat "$T/launch-file.copy" 2>/dev/null || true)"
case "$script" in *"unset ENGSYS_MEMORY_CONFIG && "*". $W/memory.env && set +a && "*"export ENGSYS_MEMORY_CONFIG=$MCFG && export CLAUDE_CONFIG_DIR=$T/fleet-cfg && "*) ok "--memory-config, shared dir: exported after the env file" ;; *) no "--memory-config, shared dir" "$err | $script" ;; esac
lacks "…not the env file's value" "$script" "$T/evil-memory.yml"
lacks "…not the launcher's inherited one" "$script" "$T/inherited.yml"
LAUNCH_EXTRA="--memory-config $MCFG" run claude "$MEMLINE" CLAUDE_CONFIG_DIR=
script="$(cat "$T/launch-file.copy" 2>/dev/null || true)"
case "$script" in *". $W/memory.env && set +a && "*"export ENGSYS_MEMORY_CONFIG=$MCFG && unset CLAUDE_CONFIG_DIR && "*) ok "--memory-config, no config dir (~/.claude): exported too" ;; *) no "--memory-config, unset dir" "$err | $script" ;; esac
LAUNCH_EXTRA="--memory-config $MCFG" run claude "$MEMLINE" CLAUDE_CONFIG_DIR="$T/fleet-cfg" ENGSYS_CONFIG_DIR_SESSIONS="$T/fleet-cfg.sessions"
script="$(cat "$T/launch-file.copy" 2>/dev/null || true)"
case "$script" in *". $W/memory.env && set +a && "*"export ENGSYS_MEMORY_CONFIG=$MCFG && export CLAUDE_CONFIG_DIR=$T/fleet-cfg.sessions/acme-mm && "*) ok "--memory-config, per-session dir: the flag's value, not the fleet dir's memory.yml" ;; *) no "--memory-config, per-session dir" "$err | $script" ;; esac
lacks "…the fleet dir's memory.yml is not exported" "$script" "$T/fleet-cfg/memory.yml"
LAUNCH_EXTRA="--memory-config $MCFG" run copilot "acme-build|$W||--model opus|$W/memory.env" CLAUDE_CONFIG_DIR="$T/fleet-cfg"
has "--memory-config: another claude_config_dir harness (copilot) gets it too" "$(cat "$T/launch-file.copy" 2>/dev/null || true)" "export ENGSYS_MEMORY_CONFIG=$MCFG && "
lacks "--memory-config: the path is never typed into the window" "$(cat "$T/typed" 2>/dev/null || true)" "$MCFG"
mkdir -p "$T/operator/dir.yml" "$W/operator"
# the relative path names a real file from the launcher's cwd ($W), so only the absolute-path rule can refuse it
cp "$MCFG" "$W/operator/memory.yml"
LAUNCH_EXTRA="--memory-config operator/memory.yml" run claude "$MEMLINE" CLAUDE_CONFIG_DIR="$T/fleet-cfg"
if [ "$rc" -ne 0 ] && [ -z "$acts" ] && case "$err" in *"error: --memory-config needs an absolute path"*) true ;; *) false ;; esac; then
  ok "--memory-config: a relative path is refused although it names an existing file"
else no "--memory-config: a relative path to an existing file refused (rc $rc)" "$err | $acts"; fi
for bad in "$T/operator/missing.yml" "$T/operator/dir.yml" ""; do
  LAUNCH_EXTRA="--memory-config $bad" run claude "$MEMLINE" CLAUDE_CONFIG_DIR="$T/fleet-cfg"
  if [ "$rc" -ne 0 ] && [ -z "$acts" ] && case "$err" in *"error: --memory-config"*) true ;; *) false ;; esac; then ok "--memory-config '${bad:-<missing value>}' refused before any window: $err"
  else no "--memory-config '${bad:-<missing value>}' refused before any window (rc $rc)" "$err | $acts"; fi
done
LAUNCH_EXTRA=""

# F5: the memory signing key PATH reaches merge and maintain lines only, decided after the env file, and only when
# the fleet passes one (--memory-key-file, from FLEET_MEMORY_SIGNING_KEY=on).
MKEY="$T/memory-signing.key"
printf 'ENGSYS_MEMORY_SIGNING_KEY_FILE=%s\n' "$T/evil.key" >"$T/w/memkey.env"
LAUNCH_EXTRA="--memory-key-file $MKEY" run claude "acme-mm|$W|/engsys:merge-monster|--model opus|$W/memkey.env"
script="$(cat "$T/launch-file.copy")"
case "$script" in *"unset ENGSYS_MEMORY_SIGNING_KEY_FILE && "*". $W/memkey.env && set +a && "*"export ENGSYS_MEMORY_SIGNING_KEY_FILE=$MKEY && "*) ok "memory key: a merge line gets the path, after the env file" ;; *) no "memory key: merge export after the env file" "$script" ;; esac
lacks "…the env file's value never survives" "$script" "export ENGSYS_MEMORY_SIGNING_KEY_FILE=$T/evil.key"
lacks "…the path is never typed into the window (it rides in the launch file)" "$(cat "$T/typed")" "$MKEY"
LAUNCH_EXTRA="--memory-key-file $MKEY" run claude "$MAINT"
script="$(cat "$T/launch-file.copy")"
has "memory key: a maintain line gets it too" "$script" "export ENGSYS_MEMORY_SIGNING_KEY_FILE=$MKEY && "
LAUNCH_EXTRA="--memory-key-file $MKEY" run claude "acme-build|$W||--model opus|$W/memkey.env"
script="$(cat "$T/launch-file.copy")"
case "$script" in *". $W/memkey.env && set +a && "*"unset ENGSYS_MEMORY_SIGNING_KEY_FILE && "*) ok "memory key: any other line has it unset after the env file" ;; *) no "memory key: unset after the env file on a non-monster line" "$script" ;; esac
lacks "…never the key path" "$script" "export ENGSYS_MEMORY_SIGNING_KEY_FILE"
LAUNCH_EXTRA="--memory-key-file $MKEY" run claude "$SEC_ENV"
lacks "memory key: not even the security lane" "$(cat "$T/launch-file.copy")" "export ENGSYS_MEMORY_SIGNING_KEY_FILE"
LAUNCH_EXTRA=""
run claude "acme-mm|$W|/engsys:merge-monster|--model opus"
script="$(cat "$T/launch-file.copy")"
has "memory key: none configured, still cleared before anything else" "$script" "unset ENGSYS_MEMORY_SIGNING_KEY_FILE && "
lacks "…and never exported" "$script" "export ENGSYS_MEMORY_SIGNING_KEY_FILE"

echo "$pass passed, $fail failed."
[ "$fail" = 0 ]
