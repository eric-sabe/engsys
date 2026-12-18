#!/usr/bin/env bash
# monster-bus.test.sh — the monsters' watch buses, ticks, heartbeats and preflight, offline (engsys#122–#126).
# A fake gh answers from canned JSON files in $FAKE/resp (keyed by the subcommand) and logs every call;
# no baton is held, so nothing here reaches GitHub. The lease logic is tested in core/lib/lease.
set -euo pipefail
# hermetic: a test run inside a fleet session inherits that fleet's own settings (FLEET_CLAUDE_CONFIG_DIR_SCOPE=supervised, ...)
# shellcheck source=../../../fleet/test/scrub-env.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)/../../../fleet/test/scrub-env.sh"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
MNT="$HERE/../../maintenance-monster/scripts"
T="$(cd "$(mktemp -d)" && pwd -P)"
BUSES=() BUS_PID=""
cleanup() {
  local p
  [ -z "$BUS_PID" ] || bus_stop "$BUS_PID" # a bus the suite was interrupted in
  own_kill ${BUSES[@]+"${BUSES[@]}"}
  rm -rf "$T"
}
# own_kill <pid>…: kill each pid that is still this shell's child (engsys#365). A child reaped long ago left its
# pid free, and a loaded host hands it to another process (another suite's, under npm test) that a plain kill hits.
own_kill() {
  local p self
  self="$(exec sh -c 'echo "$PPID"')" # this shell's pid, also in a subshell (bash 3.2 has no BASHPID)
  for p in "$@"; do
    [ "$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')" != "$self" ] || kill "$p" 2>/dev/null || true
  done
}
trap cleanup EXIT
mkdir -p "$T/bin" "$T/resp" "$T/state"
# Results are counted in files, so an ok or a FAIL inside a subshell (a bus in ( … ), as the fhd cases run it)
# counts too (engsys#365 review).
: >"$T/pass.log"; : >"$T/fail.log"

# The fake gh: `gh <a> <b> …` prints $FAKE/resp/<a>-<b> when it exists (run through --jq when given,
# as gh does), else nothing. `api rate_limit` (the auth probe) always succeeds.
cat >"$T/bin/gh" <<'SH'
#!/usr/bin/env bash
echo "gh $*" >>"$FAKE/gh.log"
key="${1:-}-${2:-}" all="$*"
case "$key" in api-rate_limit) echo 5000; exit 0 ;; esac
# mm-watch's one read of the mm:ready / mm:blocked lists (engsys#272) answers from resp/api-graphql-lists
case "$all" in *"query mmLists"*) key=api-graphql-lists ;; esac
# $FAKE/lists-delay: seconds each mmLists read takes (a slow host, engsys#365)
[ "$key" != api-graphql-lists ] || [ ! -s "$FAKE/lists-delay" ] || sleep "$(cat "$FAKE/lists-delay")"
# mm-preflight reads the PR's REST facts on every run (engsys#331): the file list and the issue-contract GETs (`api -i -X GET <path>`)
case "$all" in
  "api repos/"*"/pulls/"*"/files"*) key=api-pull-files ;;
  "api repos/"*" --jq .clone_url") key=api-clone-url ;;   # mm-preflight's ancestry check (engsys#346): the base repository's clone URL
  "api -i -X GET "*) last="${all##* }"; key="api-i-$(printf '%s' "$last" | tr '/?=.' '____')" ;;
esac
jq_expr="" body_file=""
while [ $# -gt 0 ]; do
  case "$1" in
    --jq) jq_expr="$2"; shift 2 ;;
    --body-file) body_file="$2"; shift 2 ;;
    *) shift ;;
  esac
done
[ -z "$body_file" ] || [ ! -f "$body_file" ] || cp "$body_file" "$FAKE/last-body"
f="$FAKE/resp/$key"
# $FAKE/resp/<key>.flap: every other call answers this instead (a flaky read; engsys#272).
# $FAKE/resp/<key>.seq/1, 2, …: one answer per call, in order, the last one repeated (a recorded poll sequence).
if [ -f "$f.flap" ]; then
  n=$(( $(cat "$f.flapn" 2>/dev/null || echo 0) + 1 )); echo "$n" >"$f.flapn"
  [ $((n % 2)) = 1 ] || f="$f.flap"
elif [ -d "$f.seq" ]; then
  n=$(( $(cat "$f.seqn" 2>/dev/null || echo 0) + 1 )); echo "$n" >"$f.seqn"
  f="$f.seq/$n"; [ -f "$f" ] || f="$(ls "$FAKE/resp/$key.seq/"* | sort -t/ -k1,1 -V | tail -n1)"
fi
[ -f "$f" ] || exit 0
if [ -n "$jq_expr" ]; then jq -r "$jq_expr" "$f"; else cat "$f"; fi
SH
chmod +x "$T/bin/gh"
export PATH="$T/bin:$PATH" FAKE="$T" FLEET_GH="$T/bin/gh" ENGSYS_SESSION=acme-mm ENGSYS_SESSION_RUN=r1 ENGSYS_SINGLETON_ROLE=merge   # armed as the launcher arms a merge monster
# The stale-review escalation (engsys#246) reads the maintain lease and notifies through these stubs, never the network:
# the lease is held unless $FAKE/lane says otherwise, and every notify is logged.
printf '#!/usr/bin/env bash\ncat "$FAKE/lane" 2>/dev/null || echo %s\n' "'{\"state\":\"held\"}'" >"$T/bin/lane-stub.sh"
printf '#!/usr/bin/env bash\necho "notify $*" >>"$FAKE/notify.log"\n' >"$T/bin/notify-stub.sh"
chmod +x "$T/bin/lane-stub.sh" "$T/bin/notify-stub.sh"
export MM_LANE_STATUS_CMD="bash $T/bin/lane-stub.sh" BATON_NOTIFY_CMD="bash $T/bin/notify-stub.sh"
unset FLEET_ID FEDERATION_FILE GH_TOKEN GITHUB_TOKEN GH_APP_ENV_FILE FLEET_INBOX_DIR CLAUDE_CODE_AUTO_COMPACT_WINDOW ANTHROPIC_MODEL CLAUDE_MODEL

ok() { echo . >>"$T/pass.log"; echo "  ok   $1"; }
bad() { echo . >>"$T/fail.log"; echo "  FAIL $1"; [ -z "${2:-}" ] || printf '%s\n' "$2" | sed 's/^/       /'; }
fails() { wc -l <"$T/fail.log" | tr -d ' '; }
run() { : >"$T/gh.log"; RC=0; OUT="$("$@" 2>&1)" || RC=$?; }
rc_is() { [ "$RC" = "$2" ] && ok "$1" || bad "$1 (exit $RC, want $2)" "$OUT"; }
has() { case "$OUT" in *"$2"*) ok "$1" ;; *) bad "$1" "$OUT" ;; esac; }
hasnt() { case "$OUT" in *"$2"*) bad "$1" "$OUT" ;; *) ok "$1" ;; esac; }
count_of() { printf '%s\n' "$OUT" | grep -c -- "$1" || true; }
# bus <cycles> <script> <args…>: run a watch bus until it has finished <cycles> poll cycles (or exited), then
# stop it; OUT = what it printed. engsys#365: a bus given a fixed number of seconds finished fewer cycles on a
# loaded host than its assertions needed, and killing only the bus's own pid left its in-flight children (a gh
# call, the agent scan) running, to write into the next case's bus.out and gh.log. So a cycle is counted when
# the watcher itself calls `sleep <interval>` at the end of its loop (the shim in $T/busbin logs the caller's
# pid and argument), the bus is stopped right then, between cycles, and bus_stop takes its whole process tree
# down and waits until it is gone. BUS_DEADLINE (seconds) only bounds a bus that hangs; a bus that has counted
# no cycle after BUS_FIRST_CYCLE seconds fails at once (its watcher's sleep does not reach the shim).
BUS_DEADLINE="${BUS_DEADLINE:-120}" BUS_FIRST_CYCLE="${BUS_FIRST_CYCLE:-30}"
REAL_SLEEP="$(command -v sleep)"; export REAL_SLEEP
mkdir -p "$T/busbin"
cat >"$T/busbin/sleep" <<'SH'
#!/usr/bin/env bash
echo "$PPID $*" >>"$FAKE/bus.ticks"
exec "$REAL_SLEEP" "$@"
SH
chmod +x "$T/busbin/sleep"
bus_tree() { # bus_tree <pid> <parent>: the pid and all its descendants, parents first; nothing unless <parent> started <pid>
  ps -A -o pid= -o ppid= | awk -v root="$1" -v parent="$2" '{ kids[$2] = kids[$2] " " $1; up[$1] = $2 }
    END { if (up[root] != parent) exit; n = 1; q[1] = root; for (i = 1; i <= n; i++) { print q[i]; m = split(kids[q[i]], k, " "); for (j = 1; j <= m; j++) q[++n] = k[j] } }'
}
# bus_stop <pid>: freeze the tree until a walk finds nothing new (a frozen process cannot fork past the walk),
# then kill every process in it, leaves first and the bus last, and wait until each one is gone. If the suite
# is interrupted partway through, the bus and whatever it still holds stay linked, so cleanup's walk from the
# bus finds them; a parent killed first would leave its frozen children with PID 1, stopped for good.
# No process group is needed: under load macOS can hand out a pid that is still some other session's process
# group id, and setpgid then fails. A bus that exited by itself was reaped already and its pid may be someone
# else's now, hence the parent check.
bus_stop() {
  local p all="" now deadline self leaves_first=""
  self="$(exec sh -c 'echo "$PPID"')" # this shell's pid, also in a subshell (bash 3.2 has no BASHPID)
  while now="$(bus_tree "$1" "$self")" && [ "$now" != "$all" ]; do
    all="$now"
    for p in $all; do kill -STOP "$p" 2>/dev/null || true; done
  done
  for p in $all; do leaves_first="$p $leaves_first"; done
  for p in $leaves_first; do kill -KILL "$p" 2>/dev/null || true; done
  wait "$1" 2>/dev/null || true
  deadline=$(( $(date +%s) + 10 ))
  for p in $all; do
    while kill -0 "$p" 2>/dev/null && [ "$(date +%s)" -lt "$deadline" ]; do "$REAL_SLEEP" 0.05; done
  done
}
bus() {
  local cycles="$1"; shift
  local interval=30 prev="" a pid start deadline done_cycles
  for a in "$@"; do [ "$prev" != --interval ] || interval="$a"; prev="$a"; done
  : >"$T/bus.out"; : >"$T/gh.log"; : >"$T/bus.ticks"
  # In a subshell, which runs none of the suite's EXIT trap, an interruption must still stop the bus. bash 3.2
  # (macOS /bin/bash, and CI) runs no EXIT trap a subshell set when the subshell dies of a signal while its parent
  # has an EXIT trap of its own, so the signals are trapped too: they exit normally, and the EXIT trap then runs.
  if [ "$(exec sh -c 'echo "$PPID"')" != "$$" ]; then
    trap '[ -z "$BUS_PID" ] || bus_stop "$BUS_PID"' EXIT
    trap 'exit 129' HUP; trap 'exit 130' INT; trap 'exit 143' TERM
  fi
  PATH="$T/busbin:$PATH" bash "$@" >"$T/bus.out" 2>&1 &
  pid=$!; BUS_PID="$pid"
  start=$(date +%s); deadline=$(( start + BUS_DEADLINE ))
  while kill -0 "$pid" 2>/dev/null && done_cycles="$(grep -cx -- "$pid $interval" "$T/bus.ticks" || true)" && [ "$done_cycles" -lt "$cycles" ]; do
    if [ "$done_cycles" = 0 ] && [ "$(date +%s)" -ge $(( start + BUS_FIRST_CYCLE )) ]; then
      bad "bus $*: no cycle in ${BUS_FIRST_CYCLE} s, the watcher's sleep is not reaching the shim" "$(cat "$T/bus.out")"; break
    fi
    [ "$(date +%s)" -lt "$deadline" ] || { bad "bus $* finished $cycles cycles within ${BUS_DEADLINE} s" "$(cat "$T/bus.out")"; break; }
    "$REAL_SLEEP" 0.05
  done
  bus_stop "$pid"; BUS_PID=""
  OUT="$(cat "$T/bus.out")"
}
overdue_row() { # overdue_row <name> <task>: a running registry row whose deadline passed a minute ago
  printf '%s\t1\trunning\t-\t-\trebase\t%s\t%s\t%s\t0\t-\n' "$1" "$2" "$(( $(date +%s) - 120 ))" "$(( $(date +%s) - 60 ))"
}

echo "READY/UNREADY never flap on a parked gate; GATE_REVIEW wakes the gate-check (engsys#272)"
LISTS="$T/resp/api-graphql-lists"
# lists <ready nodes> <blocked nodes> [<review-label nodes>]: the mmLists GraphQL answer
lists() { printf '{"data":{"repository":{"ready":{"nodes":[%s]},"blocked":{"nodes":[%s]},"review":{"nodes":[%s]}}}}\n' "$1" "$2" "${3:-}"; }
vnode() { printf '{"number":%s,"labels":{"nodes":[{"name":"mm:ready"},{"name":"%s"}]}}' "$1" "${2:-security-review-requested}"; }
rnode() { printf '{"number":%s,"title":"chore(fleet): pin engsys","labels":{"nodes":[{"name":"mm:ready"},{"name":"mm:blocked"}]}}' "$1"; }
bnode() { # bnode <number> <mergeStateStatus> <review count> <latest state>
  printf '{"number":%s,"mergeStateStatus":"%s","labels":{"nodes":[{"name":"mm:ready"},{"name":"mm:blocked"}]},"reviews":{"totalCount":%s,"nodes":[%s]}}' \
    "$1" "$2" "$3" "$( [ "$3" = 0 ] || printf '{"state":"%s"}' "$4")"
}
WATCH=(bash "$HERE/mm-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1 --no-agents --no-dependabot)
wbus() { bus "$1" "${WATCH[@]:1}"; }
rm -rf "$T/state/.watch"
lists "$(rnode 4694)" "$(bnode 4694 BLOCKED 0 -)" >"$LISTS"
wbus 4
[ "$(count_of '^READY #4694')" = 1 ] && ok "a stable mm:ready + mm:blocked PR: READY once across several polls" || bad "READY once across several polls" "$OUT"
hasnt "  …and never UNREADY" "UNREADY"
hasnt "  …and no GATE_REVIEW on its first parked cycles" "GATE_REVIEW"
grep -q "query mmLists" "$T/gh.log" && ok "  …read from repository.pullRequests(labels:), one GraphQL call for both lists" || bad "  …read through GraphQL" "$(cat "$T/gh.log")"
grep -q "pr list .*--label" "$T/gh.log" && bad "  …never the search-backed gh pr list --label (mm:ready, mm:blocked or the review label)" "$(grep 'pr list' "$T/gh.log")" || ok "  …never the search-backed gh pr list --label (mm:ready, mm:blocked or the review label)"
wbus 2
hasnt "  …nor READY again from a new bus (the record is on disk)" "READY #4694"
# case A, the #4694 pattern: every other read comes back empty
lists "" "" >"$LISTS.flap"; rm -f "$LISTS.flapn"
wbus 8
[ "$(cat "$LISTS.flapn" 2>/dev/null || echo 0)" -ge 3 ] && ok "  (case A replay: full and empty reads alternated $(cat "$LISTS.flapn") times)" || bad "the replay alternated" "$(cat "$LISTS.flapn" 2>/dev/null)"
hasnt "case A, alternating full and empty reads: no UNREADY" "UNREADY"
hasnt "  …and no READY" "READY #4694"
echo 'not json' >"$LISTS.flap"; rm -f "$LISTS.flapn"
wbus 3
hasnt "a read without data.repository is no answer: no UNREADY" "UNREADY"
rm -f "$LISTS.flap" "$LISTS.flapn"
# case B: two empty mm:ready reads in a row, then the PR is back
mkdir -p "$LISTS.seq"; rm -f "$LISTS.seqn"
lists "" "" >"$LISTS.seq/1"; lists "" "" >"$LISTS.seq/2"; lists "$(rnode 4694)" "$(bnode 4694 BLOCKED 0 -)" >"$LISTS.seq/3"
wbus 5
[ "$(count_of 'UNREADY #4694')" = 1 ] && ok "case B, two empty reads in a row: UNREADY once (the label is really gone for two polls)" || bad "case B: UNREADY once" "$OUT"
[ "$(count_of '^READY #4694')" = 1 ] && ok "  …and READY once when it is back" || bad "case B: READY once" "$OUT"
[ "$(count_of GATE_REVIEW)" = 0 ] && ok "  …and its gate record was not reset into a GATE_REVIEW" || bad "case B: no GATE_REVIEW" "$OUT"
# engsys#365: case B again on a slow host, where each read takes 2 s. The bus counts cycles, so it still sees
# all three reads; a bus timed in seconds stopped before the third one and missed READY.
rm -f "$LISTS.seqn"; echo 2 >"$T/lists-delay"
wbus 3
rm -f "$T/lists-delay"
if [ "$(count_of 'UNREADY #4694')" = 1 ] && [ "$(count_of '^READY #4694')" = 1 ]; then
  ok "  …and on a slow host (2 s per read): UNREADY once, then READY once"
else bad "case B, slow host: UNREADY once, then READY once" "$OUT"; fi
rm -rf "$LISTS.seq" "$LISTS.seqn"
# case C: the approval lands while one mm:blocked poll misses the PR
lists "$(rnode 4694)" "$(bnode 4694 BLOCKED 0 -)" >"$LISTS"; wbus 2
mkdir -p "$LISTS.seq"; rm -f "$LISTS.seqn"
lists "$(rnode 4694)" "" >"$LISTS.seq/1"; lists "$(rnode 4694)" "$(bnode 4694 CLEAN 1 APPROVED)" >"$LISTS.seq/2"
wbus 4
[ "$(count_of 'GATE_REVIEW #4694 review=APPROVED')" = 1 ] && ok "case C, an approval during a missed mm:blocked poll → exactly one GATE_REVIEW" || bad "case C: one GATE_REVIEW" "$OUT"
hasnt "  …and no READY/UNREADY noise beside it" "READY #4694"
rm -rf "$LISTS.seq" "$LISTS.seqn"
lists "$(rnode 4695)" "$(bnode 4695 BLOCKED 0 -)" >"$LISTS"; wbus 2
lists "$(rnode 4695)" "$(bnode 4695 CLEAN 0 -)" >"$LISTS"; wbus 3
[ "$(count_of 'GATE_REVIEW #4695 merge_state=BLOCKED->CLEAN')" = 1 ] && ok "mergeStateStatus leaving BLOCKED alone → GATE_REVIEW once" || bad "GATE_REVIEW on merge state" "$OUT"
lists "" "" >"$LISTS"; wbus 4
[ -s "$T/state/.watch/gate.tsv" ] && bad "a PR gone from two polls in a row is dropped from the gate record" "$(cat "$T/state/.watch/gate.tsv")" || ok "a PR gone from two polls in a row is dropped from the gate record"
rm -rf "$T/state/.watch" "$LISTS"

echo "a stopped bus leaves no process behind (engsys#365)"
# a watcher whose child outlives the cycle, as the agent scan or a gh call did when a bus was killed mid-cycle
cat >"$T/bin/late-watch.sh" <<'SH'
#!/usr/bin/env bash
( "$REAL_SLEEP" 30; echo LATE ) &
echo $! >"$FAKE/late.pid"
while true; do echo CYCLE; sleep 1; done
SH
bus 1 "$T/bin/late-watch.sh" --interval 1
if kill -0 "$(cat "$T/late.pid")" 2>/dev/null; then bad "the watcher's child is stopped with it" "pid $(cat "$T/late.pid") still runs"
else ok "the watcher's child is stopped with it"; fi
rm -f "$T/late.pid" "$T/bin/late-watch.sh"
# engsys#365 review: the suite is interrupted (TERM) right after bus_stop's first KILL, with the bus started in
# a subshell, as the fhd cases do. Nothing of the bus may stay behind, least of all frozen. Each process of the
# tree logs "<pid>|<start time>", so the check below only counts a pid that still has its own start time.
cat >"$T/bin/tree-watch.sh" <<'SH'
#!/usr/bin/env bash
rec() { echo "$1|$(ps -o lstart= -p "$1" | awk '{$1=$1; print}')" >>"$FAKE/tree.pids"; }
rec $$
( rec "$(exec sh -c 'echo "$PPID"')"; "$REAL_SLEEP" 300 & rec $!; wait ) &
until [ "$(wc -l <"$FAKE/tree.pids")" -ge 3 ]; do "$REAL_SLEEP" 0.05; done
while true; do sleep 1 & rec $!; wait $!; done # the interval sleep is logged too
SH
: >"$T/tree.pids"; rm -f "$T/interrupted"
(
  kill() {
    builtin kill "$@" || return
    if [ "$1" = -KILL ] && [ ! -e "$T/interrupted" ]; then : >"$T/interrupted"; builtin kill -TERM "$(exec sh -c 'echo "$PPID"')"; fi
  }
  bus 1 "$T/bin/tree-watch.sh" --interval 1
) & wait $! || true # in the background, so the parent shell prints no "Terminated" line for it
# a live process logged with another start time stands in for a tree pid reaped and reused: it is not counted, though its
# command (sleep 300) is one the tree also runs
"$REAL_SLEEP" 300 & reused=$!
echo "$reused|Thu Jan  1 00:00:00 2026" >>"$T/tree.pids"
left=""
while IFS='|' read -r p started; do # still there with its own start time, stopped or not; a pid reaped and reused has another
  [ -n "$started" ] && [ "$(ps -o lstart= -p "$p" 2>/dev/null | awk '{$1=$1; print}' || true)" = "$started" ] || continue
  left="$left $p ($(ps -o stat= -p "$p" 2>/dev/null | tr -d ' ' || true))"; kill -KILL "$p" 2>/dev/null || true
done <"$T/tree.pids"
if [ ! -e "$T/interrupted" ]; then bad "an interrupted stop leaves nothing behind" "the interruption was not injected"
elif [ -n "$left" ]; then bad "an interrupted stop leaves nothing behind" "still there:$left"
else ok "an interrupted stop leaves nothing behind (bus in a subshell, TERM after the first KILL)"; fi
if kill -0 "$reused" 2>/dev/null; then ok "  …and a reused pid in the log is neither counted nor killed"
else bad "  …and a reused pid in the log is neither counted nor killed" "pid $reused was killed"; fi
kill "$reused" 2>/dev/null || true; wait "$reused" 2>/dev/null || true
rm -f "$T/tree.pids" "$T/interrupted" "$T/bin/tree-watch.sh"
# engsys#365 review: a watcher whose sleep bypasses the shim fails fast, not after BUS_DEADLINE
cat >"$T/bin/abs-sleep-watch.sh" <<'SH'
#!/usr/bin/env bash
while true; do echo CYCLE; "$REAL_SLEEP" 1; done
SH
t0=$(date +%s); f0="$(fails)"
ff="$(BUS_FIRST_CYCLE=2 BUS_DEADLINE=10; bus 1 "$T/bin/abs-sleep-watch.sh" --interval 1)"
t1=$(date +%s); f1="$(fails)"
# the expected FAIL came from a subshell: it must reach the suite's count, and is then taken back out of it
awk -v n="$f0" 'NR <= n' "$T/fail.log" >"$T/fail.keep" && mv "$T/fail.keep" "$T/fail.log"
case "$ff" in
  *"the watcher's sleep is not reaching the shim"*) ok "a watcher whose sleep bypasses the shim fails fast ($((t1 - t0)) s, BUS_FIRST_CYCLE=2)" ;;
  *) bad "a watcher whose sleep bypasses the shim fails fast" "$ff" ;;
esac
if [ "$f1" = $((f0 + 1)) ]; then ok "  …and that FAIL, reported in a subshell, reached the suite's count"
else bad "  …and that FAIL, reported in a subshell, reached the suite's count" "fail count $f0 before, $f1 after"; fi
rm -f "$T/bin/abs-sleep-watch.sh"

echo "the suite's cleanup kills only its own children (engsys#365)"
# the other process logs each TERM and USR1 it gets. It is not this shell's child, like a process that reused
# a reaped pid. USR1 goes after own_kill: once the log answers it, a TERM sent before it would be there too.
cat >"$T/bin/other.sh" <<'SH'
#!/usr/bin/env bash
trap 'echo term >>"$1"; exit' TERM
trap 'echo usr1 >>"$1"' USR1
echo ready >>"$1"
while :; do "$REAL_SLEEP" 1 & wait $!; done
SH
: >"$T/other.log"
other="$(sh -c 'bash "$1" "$2" >/dev/null 2>&1 & echo $!' sh "$T/bin/other.sh" "$T/other.log")"
until_log() { # until_log <regex>: wait until other.log has a matching line, at most 30 s
  local deadline=$(( $(date +%s) + 30 ))
  until grep -qE -- "$1" "$T/other.log" || [ "$(date +%s)" -ge "$deadline" ]; do "$REAL_SLEEP" 0.05; done
}
until_log '^ready$'
own_kill "$other"
kill -USR1 "$other" 2>/dev/null || true
until_log '^(usr1|term)$'
if grep -qx term "$T/other.log"; then bad "a pid that is not this shell's child is left alone" "$(cat "$T/other.log")"
else ok "a pid that is not this shell's child is left alone"; fi
kill -KILL "$other" 2>/dev/null || true
rm -f "$T/bin/other.sh" "$T/other.log"
"$REAL_SLEEP" 30 & mine=$!
own_kill "$mine"; krc=0; wait "$mine" 2>/dev/null || krc=$?
if [ "$krc" = 143 ]; then ok "  …and a child of this shell is stopped"; else bad "  …and a child of this shell is stopped" "wait returned $krc"; fi

echo "one watcher per monster (engsys#122)"
overdue_row rebase-12 "PR#12" >"$T/state/agents.tsv"
bus 3 "$HERE/mm-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1
has "mm-watch.sh reports an overdue subagent itself (no second Monitor)" "AGENT_OVERDUE rebase-12 gen=1 task=PR#12"
[ "$(count_of AGENT_OVERDUE)" = 1 ] && ok "  …once, across several cycles" || bad "  …once, across several cycles" "$OUT"
rm -rf "$T/state/.watch"
bus 2 "$HERE/mm-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1 --no-agents
hasnt "  …and --no-agents leaves the scan out" "AGENT_OVERDUE"
rm -rf "$T/state/.watch"
overdue_row triage-3 "alert#3" >"$T/state/agents.tsv"
ENGSYS_SINGLETON_ROLE=maintain bus 2 "$MNT/mnt-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1
has "mnt-watch.sh reports it too" "AGENT_OVERDUE triage-3 gen=1 task=alert#3"
rm -rf "$T/state/.watch" "$T/state/agents.tsv"
bus 2 "$HERE/mm-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1
hasnt "no registry → no scan output" "AGENT_"
rm -rf "$T/state/.watch"

echo "single-call ticks (engsys#123)"
pr_json() { # pr_json <number> <mergeStateStatus>
  printf '{"number":%s,"title":"PR %s","author":{"login":"alice"},"isDraft":true,"labels":[{"name":"mm:ready"}],"mergeStateStatus":"%s","mergeable":"MERGEABLE","baseRefName":"main","headRefName":"b%s","createdAt":"2026-10-01T00:00:00Z","additions":1,"deletions":1}' "$1" "$1" "$2" "$1"
}
held() { # held <role>: this launch holds a baton renewed just now (so renew --if-due needs no network)
  printf '{\n  "v": 1,\n  "holder": "alice:acme-mm",\n  "run": "r1",\n  "token": "11111111-1111-4111-8111-111111111111",\n  "deadlineMs": %s,\n  "lastRenewOkMs": %s,\n  "pulseMs": %s,\n  "notBeforeMs": 0\n}\n' \
    "$(( ($(date +%s) + 600) * 1000 ))" "$(( $(date +%s) * 1000 ))" "$(( $(date +%s) * 1000 ))" >"$T/state/baton-$1.json"
}
TICK=(bash "$HERE/mm-tick.sh" --repo acme/app --state-dir "$T/state" --issue 7)
run "${TICK[@]}"
rc_is "no baton in this session → exit 5" 5
has "  …STANDBY, pointing at startup" "STANDBY this session holds no merge baton"
case "$(cat "$T/gh.log")" in "") ok "  …and nothing reached GitHub" ;; *) bad "  …and nothing reached GitHub" "$(cat "$T/gh.log")" ;; esac
held merge; date +%s >"$T/state/.watch/last-heartbeat" 2>/dev/null || { mkdir -p "$T/state/.watch"; date +%s >"$T/state/.watch/last-heartbeat"; }
printf '[%s,%s]\n' "$(pr_json 12 BLOCKED)" "$(pr_json 13 CLEAN)" >"$T/resp/pr-list"
run env FLEET_ID=alice "${TICK[@]}"
rc_is "held, first tick → exit 0" 0
has "  …the delta names each PR (+ lines)" '+ {"number":12'
has "  …both of them" '+ {"number":13'
run env FLEET_ID=alice "${TICK[@]}"
[ "$OUT" = NOOP ] && ok "an unchanged snapshot, no heartbeat due → exactly NOOP" || bad "an unchanged snapshot, no heartbeat due → exactly NOOP" "$OUT"
case "$(cat "$T/gh.log")" in *"issue edit"*) bad "  …and no heartbeat was written" "$(cat "$T/gh.log")" ;; *) ok "  …and no heartbeat was written" ;; esac
[ -s "$T/state/.watch/last-snapshot.sha" ] && ok "  …the snapshot SHA-256 is kept in .watch/last-snapshot.sha" || bad "  …the snapshot SHA-256 is kept in .watch/last-snapshot.sha"
printf '[%s,%s]\n' "$(pr_json 12 CLEAN)" "$(pr_json 13 CLEAN)" >"$T/resp/pr-list"
run env FLEET_ID=alice "${TICK[@]}"
has "a changed PR → its old line…" '- {"number":12,"title":"PR 12","isDraft":true,"mergeStateStatus":"BLOCKED"'
has "  …and its new line" '+ {"number":12,"title":"PR 12","isDraft":true,"mergeStateStatus":"CLEAN"'
hasnt "  …and nothing about the unchanged one" '"number":13'
overdue_row fix-13 "PR#13" >"$T/state/agents.tsv"
run env FLEET_ID=alice "${TICK[@]}"
has "the tick runs the subagent backstop scan" "AGENT_OVERDUE fix-13 gen=1 task=PR#13"
hasnt "  …with no NOOP beside it" "NOOP"
rm -f "$T/state/agents.tsv"
echo $(( $(date +%s) - 3600 )) >"$T/state/.watch/last-heartbeat"
jq '.pulseMs = 1000' "$T/state/baton-merge.json" >"$T/state/baton-merge.new" && mv "$T/state/baton-merge.new" "$T/state/baton-merge.json"
run env FLEET_ID=alice "${TICK[@]}" --heartbeat-minutes 10
# Offline, the heartbeat's own full renew cannot reach GitHub, so a due heartbeat shows as its error and never pulses (engsys#138).
has "a due heartbeat is attempted by the tick (offline it fails, and says so)" "HEARTBEAT_ERROR"
[ "$(jq -r .pulseMs "$T/state/baton-merge.json")" = 1000 ] && ok "  …and a failed heartbeat in the tick never records a pulse (engsys#138)" || bad "  …pulse recorded on failed tick heartbeat" "$(cat "$T/state/baton-merge.json")"
echo '{"body":"no heartbeat markers"}' >"$T/resp/issue-view"
run env FLEET_ID=alice bash "$HERE/mm-heartbeat.sh" --repo acme/app --issue 7 --state-dir "$T/state" --if-due 60m
[ "$(jq -r .pulseMs "$T/state/baton-merge.json")" = 1000 ] && ok "  …nor does mm-heartbeat.sh when the ledger edit fails" || bad "  …pulse recorded before ledger edit" "$(cat "$T/state/baton-merge.json")"
printf '%s\n' '{"body":"<!-- mm-heartbeat -->\nlast: old\n<!-- /mm-heartbeat -->\n"}' >"$T/resp/issue-view"
run env FLEET_ID=alice bash "$HERE/mm-heartbeat.sh" --repo acme/app --issue 7 --state-dir "$T/state" --if-due 60m
[ "$(jq -r .pulseMs "$T/state/baton-merge.json")" -gt 1000 ] && ok "  …once the heartbeat write succeeds, the pulse is recorded" || bad "  …pulse not recorded after heartbeat edit" "$(cat "$T/state/baton-merge.json")"
rm -f "$T/resp/issue-view"
date +%s >"$T/state/.watch/last-heartbeat"
jq '.pulseMs = 2000' "$T/state/baton-merge.json" >"$T/state/baton-merge.new" && mv "$T/state/baton-merge.new" "$T/state/baton-merge.json"
run env FLEET_ID=alice "${TICK[@]}" --heartbeat-minutes 10
[ "$OUT" = NOOP ] && ok "  …a recent heartbeat is not due: NOOP" || bad "  …a recent heartbeat is not due: NOOP" "$OUT"
[ "$(jq -r .pulseMs "$T/state/baton-merge.json")" -gt 2000 ] && ok "  …and step 1 pulses when the heartbeat is already fresh" || bad "  …step 1 did not pulse on fresh heartbeat" "$(cat "$T/state/baton-merge.json")"
. "$HERE/../../../lib/monster.sh"
echo $(( $(date +%s) - 14 * 60 )) >"$T/state/.watch/last-heartbeat"
monster_heartbeat_due "$T/state" 20 && bad "  …due only after 0.75 x heartbeat_minutes (14m of 20 is not)" || ok "  …due only after 0.75 x heartbeat_minutes (14m of 20 is not)"
echo $(( $(date +%s) - 15 * 60 )) >"$T/state/.watch/last-heartbeat"
monster_heartbeat_due "$T/state" 20 && ok "  …15m of 20 is" || bad "  …15m of 20 is"
monster_heartbeat_mark "$T/state"
monster_heartbeat_due "$T/state" 20 && bad "  …and a heartbeat resets it" || ok "  …and a heartbeat resets it"
GSHA=abababababababababababababababababababab
gql() { # gql <comments> <lastCommentId> <reviews> <lastReviewState|null>
  local st="$4"; [ "$st" = null ] || st="\"$st\""
  printf '{"data":{"repository":{"pullRequest":{"headRefOid":"%s","comments":{"totalCount":%s,"nodes":[{"id":"%s"}]},"reviews":{"totalCount":%s,"nodes":[%s]}}}}}\n' \
    "$GSHA" "$1" "$2" "$3" "$( [ "$4" = null ] || printf '{"state":%s}' "$st")" >"$T/resp/api-graphql"
}
printf '[%s]\n' "$(pr_json 14 BLOCKED | sed 's/"mm:ready"/"mm:blocked"/')" >"$T/resp/pr-list"
gql 150 IC_a 0 null
run env FLEET_ID=alice "${TICK[@]}"
has "a PR parked mm:blocked carries its gate counts in the snapshot (totalCount: 150, past gh's 100 cap)" '+ {"k":"gate","pr":14,"head":"'"$GSHA"'","comments":150,"lastComment":"IC_a","reviews":0,"lastReview":null}'
run env FLEET_ID=alice "${TICK[@]}"
[ "$OUT" = NOOP ] && ok "  …an untouched gate is NOOP" || bad "  …an untouched gate is NOOP" "$OUT"
gql 151 IC_b 0 null
run env FLEET_ID=alice "${TICK[@]}"
has "  …a new /approve comment (comment 151) is a delta (run gate-check)" '"comments":151,"lastComment":"IC_b"'
gql 151 IC_b 1 APPROVED
run env FLEET_ID=alice "${TICK[@]}"
has "  …so is an approving review" '"reviews":1,"lastReview":"APPROVED"}'
rm -f "$T/resp/api-graphql"
printf '{"at":"2026-10-04T12:00:00.000Z","code":"lost"}\n' >"$T/state/baton-merge.lost"
run env FLEET_ID=alice "${TICK[@]}"
rc_is "a lost baton → exit 1" 1
has "  …BATON_LOST" "BATON_LOST merge"
rm -rf "$T/state"/baton-* "$T/state/.watch"
held maintain
mkdir -p "$T/state/.watch"; date +%s >"$T/state/.watch/last-heartbeat"
echo '[]' >"$T/resp/pr-list"; echo '[]' >"$T/resp/run-list"
MTICK=(env ENGSYS_SINGLETON_ROLE=maintain bash "$MNT/mnt-tick.sh" --repo acme/app --state-dir "$T/state" --issue 8)
run env FLEET_ID=alice "${MTICK[@]}"
rc_is "mnt-tick.sh, held → exit 0" 0
has "  …first tick reports the surface" '+ {"k":"codeql_alerts","available":true,"count":0}'
run env FLEET_ID=alice "${MTICK[@]}"
[ "$OUT" = NOOP ] && ok "  …then NOOP" || bad "  …then NOOP" "$OUT"
# the weekly findings harvest: a due window is a delta; off, or latched, stays NOOP
printf 'repo: acme/app\nfindings_harvest:\n  cadence_days: 7\n' >"$T/hv-off.yml"
run env FLEET_ID=alice "${MTICK[@]}" --config "$T/hv-off.yml"
[ "$OUT" = NOOP ] && ok "mnt-tick.sh: a findings_harvest block that is not enabled stays NOOP" || bad "mnt-tick.sh: a findings_harvest block that is not enabled stays NOOP" "$OUT"
printf 'repo: acme/app\nfindings_harvest:\n  enabled: true\n  cadence_days: 7\n' >"$T/hv-on.yml"
run env FLEET_ID=alice "${MTICK[@]}" --config "$T/hv-on.yml"
has "  …enabled and never run: HARVEST_DUE" "HARVEST_DUE window="
run env FLEET_ID=alice "${MTICK[@]}" --config "$T/hv-on.yml"
has "  …and again on the next tick until it runs" "HARVEST_DUE window="
mkdir -p "$T/state/harvest"; printf '{"window":"x","ranAt":"%s","result":"none"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$T/state/harvest/last.json"
run env FLEET_ID=alice "${MTICK[@]}" --config "$T/hv-on.yml"
[ "$OUT" = NOOP ] && ok "  …latched for the window: NOOP" || bad "  …latched for the window: NOOP" "$OUT"
printf 'repo: acme/app\nfindings_harvest:\n  enabled: true\n  cadence_days: 0\n' >"$T/hv-bad.yml"
run env FLEET_ID=alice "${MTICK[@]}" --config "$T/hv-bad.yml"
rc_is "  …an invalid block never fails the tick → exit 0" 0
has "  …an invalid block is HARVEST_CONFIG_ERROR" "HARVEST_CONFIG_ERROR"
run env FLEET_ID=alice "${MTICK[@]}" --config "$T/hv-bad.yml"
hasnt "  …said once" "HARVEST_CONFIG_ERROR"
rm -f "$T/state/.watch/harvest-config.said"
printf 'repo: acme/app\nfindings_harvest:\n  enabled: true\n  trusted_bot_ids: [42]\n' >"$T/hv-trust.yml"
run env FLEET_ID=alice "${MTICK[@]}" --config "$T/hv-trust.yml"
rc_is "  …a refused trust key never fails the tick → exit 0" 0
has "  …a trust list in the monster config is HARVEST_CONFIG_ERROR naming the key (trust comes only from memory.yml)" "HARVEST_CONFIG_ERROR mnt-harvest: findings_harvest.trusted_bot_ids is not supported"
echo "the maintenance monster watches the host's fleet supervisor tick (ff-engsys-fleet#48)"
SW="$MNT/mnt-supervisor-watch.sh" FS="$T/inst/.fleet" PL="$T/la/com.acme.fleet.fleet-supervisor.plist"
mkdir -p "$FS" "$T/la"
plist_every() { printf '<plist version="1.0">\n<dict>\n  <key>StartInterval</key>\n  <integer>%s</integer>\n  <key>RunAtLoad</key>\n  <true/>\n</dict>\n</plist>\n' "$1" >"$PL"; }
plist_every 300
stamp() { printf 'epoch=%s\nat=iso-%s\nlabel=com.acme.fleet.fleet-supervisor\nplist=%s\n' "$1" "$1" "$PL" >"$FS/supervisor.tick"; }
printf '#!/usr/bin/env bash\nexit "$(cat "$FAKE/lctl-rc" 2>/dev/null || echo 0)"\n' >"$T/bin/lctl-stub.sh"
printf '#!/usr/bin/env bash\necho "notify $*" >>"$FAKE/sw-notify.log"\n' >"$T/bin/sw-notify.sh"
printf '#!/usr/bin/env bash\necho "notify-failed $*" >>"$FAKE/sw-notify.log"; exit 1\n' >"$T/bin/sw-notify-fail.sh"
chmod +x "$T/bin/lctl-stub.sh" "$T/bin/sw-notify.sh" "$T/bin/sw-notify-fail.sh"
: >"$T/sw-notify.log"
swn() { grep -c "$1" "$T/sw-notify.log" || true; }
SWENV=(env FLEET_STATE="$FS" SUPERVISOR_WATCH_LAUNCHCTL="$T/bin/lctl-stub.sh" BATON_NOTIFY_CMD="bash $T/bin/sw-notify.sh")
SWR=("${SWENV[@]}" bash "$SW" --state-dir "$T/sw")
NOW=$(date -u +%s)
run env -u FLEET_STATE BATON_NOTIFY_CMD="bash $T/bin/sw-notify.sh" bash "$SW" --state-dir "$T/sw"
[ "$RC" = 0 ] && [ -z "$OUT" ] && ok "mnt-supervisor-watch.sh: no FLEET_STATE (not a fleet session) → silent" || bad "mnt-supervisor-watch.sh: no FLEET_STATE (not a fleet session) → silent" "$OUT"
run "${SWR[@]}"
[ "$RC" = 0 ] && [ -z "$OUT" ] && ok "  …no tick file (no supervisor ran here) → silent" || bad "  …no tick file (no supervisor ran here) → silent" "$OUT"
stamp $((NOW - 7200)); rm -f "$PL"
run "${SWR[@]}"
[ "$RC" = 0 ] && [ -z "$OUT" ] && ok "  …a 2 h old tick but no launchd job installed → silent" || bad "  …a 2 h old tick but no launchd job installed → silent" "$OUT"
plist_every 300; echo 113 >"$T/lctl-rc"
run "${SWR[@]}"
[ -z "$OUT" ] && ok "  …the job is booted out (launchctl print fails) → silent" || bad "  …the job is booted out (launchctl print fails) → silent" "$OUT"
rm -f "$T/lctl-rc"
[ "$(swn notify)" = 0 ] && ok "  …and none of those notified" || bad "  …and none of those notified" "$(cat "$T/sw-notify.log")"
stamp $((NOW - 60))
run "${SWR[@]}"
[ "$RC" = 0 ] && [ -z "$OUT" ] && ok "  …a fresh tick → nothing" || bad "  …a fresh tick → nothing" "$OUT"
stamp $((NOW - 899))
run "${SWR[@]}" --now "$NOW"
[ -z "$OUT" ] && ok "  …just under 3 x the 300 s StartInterval → nothing" || bad "  …just under 3 x the 300 s StartInterval → nothing" "$OUT"
stamp $((NOW - 901))
run "${SWR[@]}" --now "$NOW"
rc_is "  …stale: exit 0" 0
has "  …stale: one SUPERVISOR_STALLED line" "SUPERVISOR_STALLED last=iso-$((NOW - 901)) age=15m threshold=15m notified"
[ "$(swn 'level alert --incident fleet-supervisor-stalled')" = 1 ] && ok "  …one alert through fleet notify" || bad "  …one alert through fleet notify" "$(cat "$T/sw-notify.log")"
OUT="$(cat "$T/sw-notify.log")"
has "  …the alert says how to check" "launchctl print gui/$(id -u)/com.acme.fleet.fleet-supervisor"
has "  …and how to recover" "answer the prompts at the Mac"
has "  …including the kickstart" "launchctl kickstart -k gui/$(id -u)/com.acme.fleet.fleet-supervisor"
stamp $((NOW - 3600))
run "${SWR[@]}"
[ -z "$OUT" ] && ok "  …still stale → no repeat line" || bad "  …still stale → no repeat line" "$OUT"
[ "$(swn 'level alert')" = 1 ] && ok "  …and no second alert" || bad "  …and no second alert" "$(cat "$T/sw-notify.log")"
stamp $((NOW - 30))
run "${SWR[@]}"
has "  …fresh again → SUPERVISOR_RECOVERED" "SUPERVISOR_RECOVERED last=iso-$((NOW - 30))"
has "  …resolved" "resolved"
[ "$(swn 'level info --incident fleet-supervisor-stalled --resolve')" = 1 ] && ok "  …the incident is resolved through fleet notify" || bad "  …the incident is resolved through fleet notify" "$(cat "$T/sw-notify.log")"
[ ! -e "$T/sw/.watch/supervisor-stalled.alerted" ] && ok "  …and the latch is cleared" || bad "  …and the latch is cleared"
run "${SWR[@]}"
[ -z "$OUT" ] && [ "$(swn notify)" = 2 ] && ok "  …then quiet again" || bad "  …then quiet again" "$OUT"
# the threshold follows the job's StartInterval, and is overridable
plist_every 600; stamp $((NOW - 1000))
run "${SWR[@]}" --now "$NOW"
[ -z "$OUT" ] && ok "  …StartInterval 600: 1000 s old is still fresh (threshold 30 min)" || bad "  …StartInterval 600: 1000 s old is still fresh (threshold 30 min)" "$OUT"
run "${SWR[@]}" --now "$NOW" --stale-intervals 1
has "  …--stale-intervals 1 → stale at 10 min" "threshold=10m notified"
rm -rf "$T/sw"; plist_every 300; stamp $((NOW - 200))
run env SUPERVISOR_STALE_MIN=2 "${SWR[@]}" --now "$NOW"
has "  …SUPERVISOR_STALE_MIN=2 → stale at 2 min" "threshold=2m notified"
echo 3 >"$T/lctl-rc"
run "${SWR[@]}"
has "  …an open alert whose job is then booted out is resolved (UNWATCHED)" "SUPERVISOR_UNWATCHED the supervisor launchd job is not loaded resolved"
[ ! -e "$T/sw/.watch/supervisor-stalled.alerted" ] && ok "  …latch cleared" || bad "  …latch cleared"
rm -f "$T/lctl-rc"; rm -rf "$T/sw"; : >"$T/sw-notify.log"; stamp $((NOW - 3600))
run env FLEET_STATE="$FS" SUPERVISOR_WATCH_LAUNCHCTL="$T/bin/lctl-stub.sh" BATON_NOTIFY_CMD="bash $T/bin/sw-notify-fail.sh" bash "$SW" --state-dir "$T/sw"
rc_is "  …a notify that fails: exit 0 still" 0
has "  …says notify_failed" "notify_failed"
[ ! -e "$T/sw/.watch/supervisor-stalled.alerted" ] && ok "  …and leaves no latch, so the next tick retries" || bad "  …and leaves no latch, so the next tick retries"
run "${SWR[@]}"
has "  …next tick: the alert goes out" "notified"
rm -rf "$T/sw"
# engsys#308: a notify that hangs is killed at the timeout (with its children) and counts as failed: no latch
printf '#!/usr/bin/env bash\nsleep 8 &\necho $! >"$FAKE/sw-hang.pid"\nwait\n' >"$T/bin/sw-notify-hang.sh"; chmod +x "$T/bin/sw-notify-hang.sh"
rm -f "$FAKE/sw-hang.pid"; stamp $((NOW - 3600)); t0=$(date +%s)
run env FLEET_STATE="$FS" SUPERVISOR_WATCH_LAUNCHCTL="$T/bin/lctl-stub.sh" SUPERVISOR_WATCH_NOTIFY_TIMEOUT=1 FAKE="$FAKE" BATON_NOTIFY_CMD="bash $T/bin/sw-notify-hang.sh" bash "$SW" --state-dir "$T/sw" --now "$NOW"
t1=$(date +%s)
rc_is "  …a notify that hangs (engsys#308): exit 0" 0
[ $((t1 - t0)) -lt 6 ] && ok "  …bounded at the timeout ($((t1 - t0)) s, the notifier sleeps 8)" || bad "  …bounded at the timeout" "took $((t1 - t0)) s"
has "  …counted as a failed notify" "SUPERVISOR_STALLED last=iso-$((NOW - 3600)) age=60m threshold=15m notify_failed"
[ ! -e "$T/sw/.watch/supervisor-stalled.alerted" ] && ok "  …no latch, so the next tick retries" || bad "  …no latch, so the next tick retries"
hp="$(cat "$FAKE/sw-hang.pid" 2>/dev/null || true)"
[ -n "$hp" ] && ! kill -0 "$hp" 2>/dev/null && ok "  …and the notifier's own child is killed too" || bad "  …and the notifier's own child is killed too" "pid ${hp:-none}"
run "${SWR[@]}" --now "$NOW"
has "  …next tick: the alert goes out" "notified"
rm -rf "$T/sw"; : >"$T/sw-notify.log"
# engsys#308: the end stamp. A start stamp naming it (done=) makes it required; a stale one alerts as FAILING
DF="$FS/supervisor.tick.done"
stampd() { stamp "$1"; printf 'done=%s\n' "$DF" >>"$FS/supervisor.tick"; }
done_at() { printf 'epoch=%s\nat=iso-%s\n' "$1" "$1" >"$DF"; }
stampd $((NOW - 60)); done_at $((NOW - 120))
run "${SWR[@]}" --now "$NOW"
[ -z "$OUT" ] && ok "  …a fresh start and a fresh end stamp → nothing" || bad "  …a fresh start and a fresh end stamp → nothing" "$OUT"
done_at $((NOW - 901))
run "${SWR[@]}" --now "$NOW"
has "  …fresh start, end stamp older than the threshold → SUPERVISOR_FAILING" "SUPERVISOR_FAILING last=iso-$((NOW - 60)) completed=iso-$((NOW - 901)) age=15m threshold=15m notified"
[ "$(swn 'level alert --incident fleet-supervisor-stalled')" = 1 ] && ok "  …one alert, the stall incident" || bad "  …one alert, the stall incident" "$(cat "$T/sw-notify.log")"
OUT="$(cat "$T/sw-notify.log")"; has "  …saying its ticks don't complete" "but its ticks don't complete"
run "${SWR[@]}" --now "$NOW"
[ -z "$OUT" ] && ok "  …still failing → no repeat" || bad "  …still failing → no repeat" "$OUT"
done_at $((NOW - 10))
run "${SWR[@]}" --now "$NOW"
has "  …a completed tick again → SUPERVISOR_RECOVERED" "SUPERVISOR_RECOVERED last=iso-$((NOW - 60))"
# named but never written: it ages from the first watch that saw it missing
rm -f "$DF"; stampd $((NOW - 60))
run "${SWR[@]}" --now "$NOW"
[ -z "$OUT" ] && ok "  …a named end stamp missing for the first time → nothing yet" || bad "  …a named end stamp missing for the first time → nothing yet" "$OUT"
stampd $((NOW + 840))
run "${SWR[@]}" --now $((NOW + 900))
[ -z "$OUT" ] && ok "  …missing for 15 min (the threshold) → nothing yet" || bad "  …missing for 15 min (the threshold) → nothing yet" "$OUT"
run "${SWR[@]}" --now $((NOW + 901))
has "  …missing for longer, the start stamp fresh → SUPERVISOR_FAILING completed=never" "SUPERVISOR_FAILING last=iso-$((NOW + 840)) completed=never age=15m threshold=15m notified"
stampd $((NOW - 3000)); run "${SWR[@]}" --now $((NOW + 1000)) # a stale start: the missing-since clock restarts
stampd $((NOW + 1000))
run "${SWR[@]}" --now $((NOW + 1010))
[ -z "$OUT" ] && ok "  …an open alert with the end stamp still missing is not resolved by a fresh start" || bad "  …an open alert with the end stamp still missing is not resolved by a fresh start" "$OUT"
done_at $((NOW + 1005))
run "${SWR[@]}" --now $((NOW + 1010))
has "  …only a completed tick resolves it" "SUPERVISOR_RECOVERED last=iso-$((NOW + 1000))"
rm -rf "$T/sw"; : >"$T/sw-notify.log"
# backward compatibility: a supervisor that predates the end stamp names none; an old end stamp beside it is ignored
stamp $((NOW - 60)); done_at $((NOW - 86400))
run "${SWR[@]}" --now "$NOW"
[ -z "$OUT" ] && [ "$(swn notify)" = 0 ] && ok "  …a start stamp without done= is watched on itself alone (no false alert)" || bad "  …a start stamp without done= is watched on itself alone (no false alert)" "$OUT"
rm -f "$DF"
run "${SWR[@]}" --now "$NOW"
[ -z "$OUT" ] && ok "  …and with no end stamp at all → nothing" || bad "  …and with no end stamp at all → nothing" "$OUT"
# a stamp dated in the future: up to the threshold ahead is age 0; further ahead is stale, never fresh forever
stamp $((NOW + 600))
run "${SWR[@]}" --now "$NOW"
[ -z "$OUT" ] && ok "  …a start stamp 10 min ahead (within the threshold) → nothing" || bad "  …a start stamp 10 min ahead (within the threshold) → nothing" "$OUT"
stamp $((NOW + 86400))
run "${SWR[@]}" --now "$NOW"
has "  …a start stamp a day ahead → stale (SUPERVISOR_STALLED future=)" "SUPERVISOR_STALLED last=iso-$((NOW + 86400)) future=1440m threshold=15m notified"
OUT="$(cat "$T/sw-notify.log")"; has "  …the alert names the clock or a corrupt stamp" "the host clock is off or the stamp is corrupt"
rm -rf "$T/sw"; : >"$T/sw-notify.log"
stampd $((NOW - 60)); done_at $((NOW + 86400))
run "${SWR[@]}" --now "$NOW"
has "  …an end stamp a day ahead → SUPERVISOR_FAILING" "SUPERVISOR_FAILING last=iso-$((NOW - 60)) completed=iso-$((NOW + 86400))"
rm -rf "$T/sw" "$DF"; : >"$T/sw-notify.log"
# wired into the tick: a stale supervisor is a tick delta once, then NOOP
held maintain
mkdir -p "$T/state/.watch"; date +%s >"$T/state/.watch/last-heartbeat"
echo '[]' >"$T/resp/pr-list"; echo '[]' >"$T/resp/run-list"
run env FLEET_ID=alice "${MTICK[@]}"
: >"$T/sw-notify.log"; stamp $((NOW - 3600))
run env FLEET_ID=alice "${SWENV[@]}" "${MTICK[@]}"
rc_is "mnt-tick.sh with a stalled supervisor → exit 0" 0
has "  …SUPERVISOR_STALLED is a tick delta" "SUPERVISOR_STALLED last=iso-$((NOW - 3600))"
run env FLEET_ID=alice "${SWENV[@]}" "${MTICK[@]}"
[ "$OUT" = NOOP ] && ok "  …then NOOP while it stays stalled" || bad "  …then NOOP while it stays stalled" "$OUT"
[ "$(swn 'level alert')" = 1 ] && ok "  …one alert across ticks" || bad "  …one alert across ticks" "$(cat "$T/sw-notify.log")"
stamp $((NOW - 10))
run env FLEET_ID=alice "${SWENV[@]}" "${MTICK[@]}"
has "  …SUPERVISOR_RECOVERED once it ticks again" "SUPERVISOR_RECOVERED"
printf 'repo: acme/app\nsupervisor_stale_minutes: 1\n' >"$T/sw.yml"; stamp $((NOW - 120))
run env FLEET_ID=alice "${SWENV[@]}" "${MTICK[@]}" --config "$T/sw.yml"
has "  …supervisor_stale_minutes in the config sets the threshold" "threshold=1m notified"
printf 'garbage\n' >"$FS/supervisor.tick"; rm -rf "$T/state/.watch/supervisor-stalled.alerted"
run env FLEET_ID=alice "${SWENV[@]}" "${MTICK[@]}"
rc_is "  …an unreadable tick file never fails the tick" 0
[ "$OUT" = NOOP ] && ok "  …and is silent" || bad "  …and is silent" "$OUT"
rm -rf "$T/state"/baton-* "$T/state/.watch" "$T/state/harvest" "$T/resp"/*

echo "the maintenance monster sees security-review requests (engsys#231)"
held maintain; mkdir -p "$T/state/.watch"; date +%s >"$T/state/.watch/last-heartbeat"
RSHA=dddddddddddddddddddddddddddddddddddddddd
labeled_pr() { pr_json "$1" CLEAN | sed 's/"labels":\[{"name":"mm:ready"}\]/"labels":[{"name":"mm:ready"},{"name":"'"${2:-security-review-requested}"'"}]/'; }
review_pr() { labeled_pr "$1" | sed 's/"number":'"$1"',/"number":'"$1"',"headRefOid":"'"${2:-$RSHA}"'",/'; }
printf '[%s,%s]\n' "$(review_pr 40)" "$(pr_json 41 CLEAN)" >"$T/resp/pr-list"; echo '[]' >"$T/resp/run-list"
run env FLEET_ID=alice "${MTICK[@]}"
rc_is "mnt-tick.sh with a labeled PR → exit 0" 0
has "  …the request is in the snapshot delta, with its head" '+ {"k":"security_reviews","number":40,"head":"'"$RSHA"'"}'
hasnt "  …and an unlabeled PR is not" '"k":"security_reviews","number":41'
run env FLEET_ID=alice "${MTICK[@]}"
[ "$OUT" = NOOP ] && ok "  …then NOOP while it waits" || bad "  …then NOOP while it waits" "$OUT"
printf '[%s]\n' "$(review_pr 40 eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee)" >"$T/resp/pr-list"
run env FLEET_ID=alice "${MTICK[@]}"
has "  …a new head on the labeled PR is a delta (review the new head)" '"number":40,"head":"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"'
rm -rf "$T/state/.watch"; mkdir -p "$T/state/.watch"; date +%s >"$T/state/.watch/last-heartbeat"
printf '[%s]\n' "$(review_pr 42)" >"$T/resp/pr-list"
ENGSYS_SINGLETON_ROLE=maintain bus 2 "$MNT/mnt-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1 --no-agents
has "mnt-watch.sh: a labeled PR is a SECURITY_REVIEW event" "SECURITY_REVIEW #42 head=dddddddddddd"
[ "$(count_of 'SECURITY_REVIEW #42')" = 1 ] && ok "  …once across cycles" || bad "  …once across cycles" "$OUT"
printf '[%s]\n' "$(review_pr 42 eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee)" >"$T/resp/pr-list"
ENGSYS_SINGLETON_ROLE=maintain bus 2 "$MNT/mnt-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1 --no-agents
has "  …and again for a new head" "SECURITY_REVIEW #42 head=eeeeeeeeeeee"
printf 'security_review_label: needs-nyx\n' >"$T/lbl-a.yml"; printf 'security_sensitive_label: needs-nyx\n' >"$T/lbl-s.yml"
ENGSYS_MM_CONFIG="$T/lbl-a.yml" ENGSYS_SINGLETON_ROLE=maintain bus 2 "$MNT/mnt-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1 --no-agents
hasnt "  …a consistent configured label: no warning (positive control)" "CONFIG_WARNING security review"
run env ENGSYS_MM_CONFIG="$T/lbl-a.yml" bash "$MNT/mnt-snapshot.sh" --repo acme/app
hasnt "mnt-snapshot.sh: no label_error when the label resolves" "label_error"
mkdir -p "$T/wd/.claude"; cp "$T/lbl-s.yml" "$T/wd/.claude/merge-monster.yml"
cd "$T/wd"
run env ENGSYS_MM_CONFIG="$T/lbl-a.yml" bash "$MNT/mnt-snapshot.sh" --repo acme/app
has "  …an unresolvable label (the review label is another config's sensitive label) is reported in the snapshot" '"label_error": "security review label unresolved'
ENGSYS_MM_CONFIG="$T/lbl-a.yml" ENGSYS_SINGLETON_ROLE=maintain bus 2 "$MNT/mnt-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1 --no-agents
has "mnt-watch.sh: …and the bus says so (CONFIG_WARNING)" "CONFIG_WARNING security review label unresolved"
cd "$HERE"; rm -rf "$T/wd"
rm -rf "$T/state"/baton-* "$T/state/.watch" "$T/resp"/*

echo "the security verdict wakes the merge monster (engsys#241)"
# A stub preflight: exit code from $FAKE/pf-rc (default 3, "verdict required, none valid"), reason from $FAKE/pf-why.
cat >"$T/bin/preflight-stub.sh" <<'SH'
#!/usr/bin/env bash
echo "preflight $*" >>"$FAKE/pf.log"
rc=$(cat "$FAKE/pf-rc" 2>/dev/null || echo 3)
if [ -f "$FAKE/pf-gated" ]; then echo '{"headRefOid":"cccccccccccccccccccccccccccccccccccccccc","specGate":{"gated":true,"kind":"spec_only"}}'
else echo '{"headRefOid":"cccccccccccccccccccccccccccccccccccccccc"}'; fi
[ "$rc" = 0 ] || printf '{"ok":false,"reason":"%s","head":"cccccccccccccccccccccccccccccccccccccccc"}\n' "$(cat "$FAKE/pf-why" 2>/dev/null || echo security_review_required)" >&2
exit "$rc"
SH
chmod +x "$T/bin/preflight-stub.sh"
held merge; mkdir -p "$T/state/.watch"; date +%s >"$T/state/.watch/last-heartbeat"
VTICK=(env MM_PREFLIGHT="$T/bin/preflight-stub.sh" FLEET_ID=alice "${TICK[@]}")
printf '[%s]\n' "$(labeled_pr 15)" >"$T/resp/pr-list"; echo 3 >"$T/pf-rc"; : >"$T/pf.log"
run "${VTICK[@]}"
has "a PR carrying the review request label is marked in the snapshot" '"number":15,'
has "  …as securityReview" '"securityReview":true'
case "$(cat "$T/pf.log")" in *"--repo acme/app --pr 15"*) ok "  …and the tick re-preflights it" ;; *) bad "  …and the tick re-preflights it" "$(cat "$T/pf.log")" ;; esac
hasnt "  …still waiting (exit 3): no VERDICT_WAKE" "VERDICT_WAKE"
: >"$T/pf.log"
run "${VTICK[@]}"
[ "$OUT" = NOOP ] && ok "an unchanged wait is exactly NOOP" || bad "an unchanged wait is exactly NOOP" "$OUT"
[ -s "$T/pf.log" ] && ok "  …although preflight ran again (every tick, regardless of deltas)" || bad "  …although preflight ran again" "$(cat "$T/pf.log")"
# the security lane posts the signed PASS and removes the label: the next tick re-preflights and proceeds
printf '[%s]\n' "$(pr_json 15 CLEAN)" >"$T/resp/pr-list"; echo 0 >"$T/pf-rc"; : >"$T/pf.log"
run "${VTICK[@]}"
has "label removed + verdict posted → the next tick re-preflights (remembered wait) and wakes the model" "VERDICT_WAKE #15 preflight_pass head=cccccccccccc"
has "  …beside the snapshot delta for the label" '- {"number":15,'
[ "$(count_of VERDICT_WAKE)" = 1 ] && ok "  …once" || bad "  …once" "$OUT"
: >"$T/pf.log"
run "${VTICK[@]}"
[ "$OUT" = NOOP ] && ok "  …then NOOP: the PR is no longer waiting" || bad "  …then NOOP: the PR is no longer waiting" "$OUT"
[ -s "$T/pf.log" ] && bad "  …and no more preflight runs for it" "$(cat "$T/pf.log")" || ok "  …and no more preflight runs for it"
# the label is removed but no valid verdict is there
printf '[%s]\n' "$(labeled_pr 16)" >"$T/resp/pr-list"; echo 3 >"$T/pf-rc"
run "${VTICK[@]}"
hasnt "a newly labeled PR that still waits: no wake" "VERDICT_WAKE"
printf '[%s]\n' "$(pr_json 16 CLEAN)" >"$T/resp/pr-list"
run "${VTICK[@]}"
has "label removed, still no valid verdict → label_removed_no_verdict (request it again)" "VERDICT_WAKE #16 label_removed_no_verdict"
: >"$T/pf.log"
run "${VTICK[@]}"
[ "$OUT" = NOOP ] && ok "  …once (latched)" || bad "  …once (latched)" "$OUT"
[ -s "$T/pf.log" ] && ok "  …while it stays parked and re-preflighted" || bad "  …while it stays parked" "$(cat "$T/pf.log")"
printf '[%s]\n' "$(pr_json 16 CLEAN | sed 's/"labels":\[{"name":"mm:ready"}\]/"labels":[]/')" >"$T/resp/pr-list"; : >"$T/pf.log"
run "${VTICK[@]}"
[ -s "$T/pf.log" ] && bad "  …until it leaves the pipeline (no mm: label): then it is forgotten" "$(cat "$T/pf.log")" || ok "  …until it leaves the pipeline (no mm: label): then it is forgotten"
printf '[%s]\n' "$(labeled_pr 16)" >"$T/resp/pr-list"; run "${VTICK[@]}"; printf '[%s]\n' "$(pr_json 16 CLEAN)" >"$T/resp/pr-list"; run "${VTICK[@]}"
echo 1 >"$T/pf-rc"; echo signed_findings_for_head >"$T/pf-why"
run "${VTICK[@]}"
has "a signed FINDINGS lands → preflight_fail with the reason" "VERDICT_WAKE #16 preflight_fail:signed_findings_for_head head=cccccccccccc"
: >"$T/pf.log"
run "${VTICK[@]}"
[ "$OUT" = NOOP ] && ok "  …once (latched)" || bad "  …once (latched)" "$OUT"
[ -s "$T/pf.log" ] && ok "  …but still watched while it keeps its mm: label (the failure may be transient)" || bad "  …still watched" "$(cat "$T/pf.log")"
printf '[%s]\n' "$(pr_json 16 CLEAN | sed 's/"labels":\[{"name":"mm:ready"}\]/"labels":[]/')" >"$T/resp/pr-list"; : >"$T/pf.log"
run "${VTICK[@]}"
[ -s "$T/pf.log" ] && bad "  …until the model bounces it (no mm: label)" "$(cat "$T/pf.log")" || ok "  …until the model bounces it (no mm: label)"
rm -f "$T/pf-why"
# a transient gh failure on a parked PR does not drop it from the wait
printf '[%s]\n' "$(labeled_pr 19)" >"$T/resp/pr-list"; echo 3 >"$T/pf-rc"
run "${VTICK[@]}"
printf '[%s]\n' "$(pr_json 19 CLEAN)" >"$T/resp/pr-list"
run "${VTICK[@]}"
echo 1 >"$T/pf-rc"; echo 'gh: HTTP 502' >"$T/pf-why"
run "${VTICK[@]}"
has "a transient preflight error on a parked PR wakes once" "VERDICT_WAKE #19 preflight_fail:gh head="
echo 0 >"$T/pf-rc"; rm -f "$T/pf-why"
run "${VTICK[@]}"
has "  …and the PR stays watched: the verdict landing still wakes it" "VERDICT_WAKE #19 preflight_pass"
# the verdict is posted but the label stays (the lane stopped before removing it): the backstop still wakes once
printf '[%s]\n' "$(labeled_pr 17)" >"$T/resp/pr-list"; echo 3 >"$T/pf-rc"
run "${VTICK[@]}"
echo 0 >"$T/pf-rc"
run "${VTICK[@]}"
has "a PASS while the label is still on → one wake" "VERDICT_WAKE #17 preflight_pass"
run "${VTICK[@]}"
[ "$OUT" = NOOP ] && ok "  …latched per head" || bad "  …latched per head" "$OUT"
# exit 0 with specGate.gated is not a pass (engsys#331 review): the tick says preflight_gated, never preflight_pass
printf '[%s]\n' "$(labeled_pr 23)" >"$T/resp/pr-list"; echo 3 >"$T/pf-rc"
run "${VTICK[@]}"
echo 0 >"$T/pf-rc"; touch "$T/pf-gated"
run "${VTICK[@]}"
has "an exit 0 whose specGate is gated wakes as preflight_gated" "VERDICT_WAKE #23 preflight_gated"
hasnt "  …never as preflight_pass" "VERDICT_WAKE #23 preflight_pass"
rm -f "$T/pf-gated"
# a bounce that leaves only mm:blocked stops costing a preflight per tick (engsys#244)
printf '[%s]\n' "$(labeled_pr 22)" >"$T/resp/pr-list"; echo 3 >"$T/pf-rc"
run "${VTICK[@]}"
printf '[%s]\n' "$(pr_json 22 CLEAN | sed 's/"labels":\[{"name":"mm:ready"}\]/"labels":[{"name":"mm:blocked"}]/')" >"$T/resp/pr-list"
echo 1 >"$T/pf-rc"; echo checks_failing >"$T/pf-why"
run "${VTICK[@]}"; run "${VTICK[@]}"; run "${VTICK[@]}"
: >"$T/pf.log"
run "${VTICK[@]}"
[ -s "$T/pf.log" ] && bad "engsys#244: a bounced PR left with only mm:blocked leaves the wait after 3 failing re-checks" "$(cat "$T/pf.log")" || ok "engsys#244: a bounced PR left with only mm:blocked leaves the wait after 3 failing re-checks"
rm -f "$T/pf-why"; echo 3 >"$T/pf-rc"
# ...but a PR that still carries the request label stays in the wait however often preflight fails
printf '[%s]\n' "$(labeled_pr 23)" >"$T/resp/pr-list"; echo 1 >"$T/pf-rc"; echo security_config_error >"$T/pf-why"
run "${VTICK[@]}"; run "${VTICK[@]}"; run "${VTICK[@]}"; run "${VTICK[@]}"
grep -qx 23 "$T/state/.watch/verdict-wait" && ok "engsys#244: a PR still labeled for review stays in verdict-wait after 4 failing re-checks" || bad "engsys#244: a labeled PR stays in verdict-wait" "$(cat "$T/state/.watch/verdict-wait")"
# a corrupt fail counter does not break the tick
printf 'cccccccccccc 1x\n' >"$T/state/.watch/verdict-fail.23"; run "${VTICK[@]}"
[ "$(cat "$T/state/.watch/verdict-fail.23")" = "cccccccccccc 1" ] && grep -qx 23 "$T/state/.watch/verdict-wait" && ok "  …a corrupt fail counter starts over instead of breaking the tick" || bad "  …a corrupt fail counter starts over" "$(cat "$T/state/.watch/verdict-fail.23") / $RC"
rm -f "$T/pf-why"; echo 3 >"$T/pf-rc"
# a configured label
printf 'security_review_label: needs-nyx\n' >"$T/vcfg.yml"
printf '[%s]\n' "$(labeled_pr 18 Needs-Nyx)" >"$T/resp/pr-list"; echo 3 >"$T/pf-rc"; : >"$T/pf.log"
run "${VTICK[@]}" --config "$T/vcfg.yml"
has "security_review_label from --config is the label watched (case-insensitive)" '"number":18,'
has "  …marked" '"securityReview":true'
case "$(cat "$T/pf.log")" in *"--pr 18 --config $T/vcfg.yml"*) ok "  …and --config reaches the preflight" ;; *) bad "  …and --config reaches the preflight" "$(cat "$T/pf.log")" ;; esac
# engsys#246: an unanswered request, with the security lane down, is escalated by the tick itself, once
held merge; date +%s >"$T/state/.watch/last-heartbeat"
printf '[%s]\n' "$(labeled_pr 20)" >"$T/resp/pr-list"; echo 3 >"$T/pf-rc"; : >"$T/notify.log"
echo '{"state":"free"}' >"$T/lane"
run "${VTICK[@]}"
has "a waiting request with the maintain baton free → SECURITY_REVIEW_STALE at once" "SECURITY_REVIEW_STALE #20 security_lane_down head="
case "$(cat "$T/notify.log")" in *"notify --level action"*"--incident security-review-stale-acme__app-20 "*) ok "  …the tick sent the action notify for that PR, with its own incident" ;; *) bad "  …the tick sent the action notify for that PR, with its own incident" "$(cat "$T/notify.log")" ;; esac
run "${VTICK[@]}"
hasnt "  …once per PR and head" "SECURITY_REVIEW_STALE #20"
printf '[%s]\n' "$(pr_json 20 CLEAN)" >"$T/resp/pr-list"; echo 0 >"$T/pf-rc"
run "${VTICK[@]}"
has "  …and the verdict landing resolves it" "SECURITY_REVIEW_STALE_RESOLVED #20 left_the_watch"
case "$(cat "$T/notify.log")" in *"notify --resolve --incident security-review-stale-acme__app-20"*) ok "  …through fleet notify --resolve" ;; *) bad "  …through fleet notify --resolve" "$(cat "$T/notify.log")" ;; esac
printf 'security_review_escalate_minutes: 0\n' >"$T/off.yml"
printf '[%s]\n' "$(labeled_pr 21)" >"$T/resp/pr-list"; echo 3 >"$T/pf-rc"; : >"$T/notify.log"
run "${VTICK[@]}" --config "$T/off.yml"
hasnt "security_review_escalate_minutes: 0 → no escalation, even with the lane down" "SECURITY_REVIEW_STALE"
[ -s "$T/notify.log" ] && bad "  …and nothing notified" "$(cat "$T/notify.log")" || ok "  …and nothing notified"
rm -f "$T/lane" "$T/notify.log"
rm -rf "$T/state"/baton-* "$T/state/.watch" "$T/resp"/* "$T/pf-rc" "$T/pf.log"
# the bus: label removal and a new nyx-review comment are events
nyx_gql() { # nyx_gql <id>...: the PR's last comments, one nyx-review per id plus an unrelated one
  local nodes='{"id":"IC_other","body":"lgtm"}' i
  for i in "$@"; do nodes="$nodes,{\"id\":\"$i\",\"body\":\"<!-- nyx-review -->\\nNYX-VERDICT: PASS\"}"; done
  printf '{"data":{"repository":{"pullRequest":{"comments":{"nodes":[%s]}}}}}\n' "$nodes" >"$T/resp/api-graphql"
}
LISTS="$T/resp/api-graphql-lists"
lists "" "" "$(vnode 20)" >"$LISTS"; nyx_gql IC_n1
bus 2 "$HERE/mm-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1 --no-agents
hasnt "mm-watch.sh: the first cycle only records what is there (a restart does not re-fire)" "VERDICT_WAKE"
grep -q "pr list .*--label" "$T/gh.log" && bad "  …the review label list comes from the mmLists GraphQL read, never gh pr list --label" "$(grep 'pr list' "$T/gh.log")" || ok "  …the review label list comes from the mmLists GraphQL read, never gh pr list --label"
grep -q -- "-f review=security-review-requested" "$T/gh.log" && ok "  …asking for the configured label" || bad "  …asking for the configured label" "$(grep mmLists "$T/gh.log" | head -1)"
nyx_gql IC_n1 IC_n2 IC_n3
bus 3 "$HERE/mm-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1 --no-agents
has "  …a new nyx-review comment on a labeled PR is an event" "VERDICT_WAKE #20 nyx_review_comment"
[ "$(count_of 'VERDICT_WAKE #20 nyx_review_comment')" = 1 ] && ok "  …once, for two new comments over several cycles" || bad "  …once" "$OUT"
# case A for the review list: every other read is empty, and nothing wakes
lists "" "" "" >"$LISTS.flap"; rm -f "$LISTS.flapn"
bus 6 "$HERE/mm-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1 --no-agents
[ "$(cat "$LISTS.flapn" 2>/dev/null || echo 0)" -ge 3 ] && ok "  (case A replay on the review list: full and empty reads alternated $(cat "$LISTS.flapn") times)" || bad "the review-list replay alternated" "$(cat "$LISTS.flapn" 2>/dev/null)"
hasnt "  …alternating full and empty reads: no label_removed" "label_removed"
rm -f "$LISTS.flap" "$LISTS.flapn"
lists "" "" "" >"$LISTS"
# the removal needs two consecutive polls without the PR; 3 cycles hold them however slow each one is
bus 3 "$HERE/mm-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1 --no-agents
has "  …and so is the label's removal (missing two polls in a row)" "VERDICT_WAKE #20 label_removed"
[ "$(count_of 'VERDICT_WAKE #20 label_removed')" = 1 ] && ok "  …once" || bad "  …once" "$OUT"
lists "" "" "$(vnode 21)" >"$LISTS"; nyx_gql IC_old
bus 3 "$HERE/mm-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1 --no-agents
hasnt "  …a PR labeled later with a nyx-review comment already on it: no wake for that old comment" "VERDICT_WAKE #21 nyx_review_comment"
rm -f "$LISTS"
bus 2 "$HERE/mm-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1 --no-agents
hasnt "  …an unreadable list is no event" "VERDICT_WAKE"
# a review-label conflict across merge configs is said loudly, never silently replaced by the default
printf 'security_review_label: needs-nyx\n' >"$T/lbl-a.yml"; printf 'security_review_label: other\n' >"$T/lbl-b.yml"
ENGSYS_MM_CONFIG="$T/lbl-a.yml" bus 2 "$HERE/mm-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1 --no-agents --config "$T/lbl-b.yml"
has "mm-watch.sh: a review-label conflict is a CONFIG_WARNING line" "CONFIG_WARNING security review label unresolved"
held merge; mkdir -p "$T/state/.watch"; date +%s >"$T/state/.watch/last-heartbeat"; echo '[]' >"$T/resp/pr-list"
run env ENGSYS_MM_CONFIG="$T/lbl-a.yml" MM_PREFLIGHT="$T/bin/preflight-stub.sh" FLEET_ID=alice "${TICK[@]}" --config "$T/lbl-b.yml"
has "mm-tick.sh: …a delta line too" "CONFIG_WARNING security review label unresolved"
has "  …naming the conflict" "'needs-nyx'"
run env ENGSYS_MM_CONFIG="$T/lbl-a.yml" MM_PREFLIGHT="$T/bin/preflight-stub.sh" FLEET_ID=alice "${TICK[@]}" --config "$T/lbl-b.yml"
hasnt "  …once per reason" "CONFIG_WARNING"
rm -rf "$T/state"/baton-*
rm -rf "$T/state/.watch" "$T/resp"/*

echo "pulse_max (engsys#123)"
pm() { monster_pulse_max "$@" | cut -f1; }
pw() { monster_pulse_max "$@" | cut -f2; }
[ "$(pm "" 20)" = 2700s ] && ok "default: 2.25 x heartbeat_minutes (20 → 45m)" || bad "default 2.25 x hb" "$(pm "" 20)"
[ "$(pm 45 10)" = 2700s ] && ok "a bare number is minutes" || bad "a bare number is minutes" "$(pm 45 10)"
[ "$(pm 1350s 10)" = 1350s ] && [ "$(pm 1h 30)" = 3600s ] && [ "$(pm 90000ms 0)" = 90s ] && ok "s, h and ms units" || bad "units" "$(pm 1h 30) $(pm 90000ms 0)"
[ "$(pm 2d 10)" = 1350s ] && case "$(pw 2d 10)" in *"not minutes or a duration"*) true ;; *) false ;; esac && ok "an unknown unit is refused loudly (default used, warning given)" || bad "unknown unit" "$(monster_pulse_max 2d 10)"
[ "$(pm "" "")" = 1200s ] && ok "neither → 20m (the keepalive's own default)" || bad "neither → 20m" "$(pm "" "")"
echo "  the lease must lapse before the heartbeat reads stale (engsys#125 review)"
[ "$(pm "" 20 45)" = 1320s ] && case "$(pw "" 20 45)" in *"too short for heartbeat_minutes 20 (it needs >= 48)"*) true ;; *) false ;; esac \
  && ok "hb 20 / stale 45 cannot both hold: pulse_max = the tick + 2m (22m), loudly" || bad "infeasible 20/45" "$(monster_pulse_max "" 20 45)"
[ "$(pm "" 20 55)" = 1740s ] && [ -z "$(pw "" 20 55)" ] && ok "hb 20 / stale 55: the default is capped at 29m, quietly" || bad "20/55" "$(monster_pulse_max "" 20 55)"
[ "$(pm 45m 20 55)" = 1740s ] && case "$(pw 45m 20 55)" in *"clamped to 29m"*) true ;; *) false ;; esac && ok "  …an explicit 45m is clamped to 29m, loudly" || bad "explicit clamp" "$(monster_pulse_max 45m 20 55)"
[ "$(pm 15 20 55)" = 1320s ] && case "$(pw 15 20 55)" in *"must outlast the tick"*) true ;; *) false ;; esac && ok "  …one shorter than the tick is raised to it, loudly" || bad "raise to floor" "$(monster_pulse_max 15 20 55)"
[ "$(pm "" 10 45)" = 1350s ] && ok "hb 10 / stale 45: 2.25 x 10 = 22.5m is already safe" || bad "10/45" "$(monster_pulse_max "" 10 45)"
for hb in 5 10 15 20 30; do for st in 30 45 55 60 90; do
  v=$(pm "" "$hb" "$st"); v=${v%s}; w=$(pw "" "$hb" "$st")
  if [ -z "$w" ] && [ $(( v + 600 + hb * 45 )) -ge $(( st * 60 )) ]; then bad "invariant broken silently for hb $hb stale $st (pulse ${v}s)"; fi
done; done
ok "  …for every unwarned combination, pulse_max + 10m + 0.75 x hb < stale_lock_minutes"
printf 'repo: acme/app\nheartbeat_minutes: 20\nstale_lock_minutes: 45\n' >"$T/cfg-pulse.yml"
rm -rf "$T/state/.watch"
bus 2 "$HERE/mm-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1 --config "$T/cfg-pulse.yml"
has "the bus says so once, as CONFIG_WARNING, at start" "CONFIG_WARNING stale_lock_minutes 45 is too short for heartbeat_minutes 20"
rm -rf "$T/state/.watch"
printf 'repo: acme/app\nheartbeat_minutes: 20 # tick\n# pulse_max: 99m\n' >"$T/cfg.yml"
[ "$(monster_cfg_scalar "$T/cfg.yml" heartbeat_minutes)" = 20 ] && ok "the config's heartbeat_minutes is read, comment stripped" || bad "config heartbeat_minutes"
[ -z "$(monster_cfg_scalar "$T/cfg.yml" pulse_max)" ] && ok "a commented-out pulse_max is absent" || bad "commented pulse_max"
echo 'pulse_max: "45m"' >>"$T/cfg.yml"
[ "$(monster_cfg_scalar "$T/cfg.yml" pulse_max)" = 45m ] && ok "a quoted pulse_max is read" || bad "quoted pulse_max"

echo "coalesced watcher events (engsys#124)"
SHA1=1111111111111111111111111111111111111111 SHA2=2222222222222222222222222222222222222222
rollup() { # rollup <sha> <mergeStateStatus> <check json>…
  local sha="$1" mss="$2"; shift 2
  printf '{"headRefOid":"%s","mergeStateStatus":"%s","statusCheckRollup":[%s]}\n' "$sha" "$mss" "$(IFS=,; echo "$*")" >"$T/resp/pr-view"
}
run_() { printf '{"__typename":"CheckRun","name":"%s","status":"%s","conclusion":"%s"}' "$1" "$2" "${3:-}"; }
ctx() { printf '{"__typename":"StatusContext","context":"%s","state":"%s"}' "$1" "$2"; }
echo 12 >"$T/state/active"
rollup "$SHA1" BLOCKED "$(run_ build COMPLETED SUCCESS)" "$(run_ e2e IN_PROGRESS)" "$(run_ lint COMPLETED FAILURE)" "$(ctx deploy/preview ERROR)"
bus 3 "$HERE/mm-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1
has "a failed check → CHECK_FAIL #N <name>: <conclusion>" "CHECK_FAIL #12 lint: FAILURE"
has "  …a status context's error too" "CHECK_FAIL #12 deploy/preview: ERROR"
hasnt "  …a success wakes nobody" "build"
[ "$(count_of 'CHECK_FAIL #12 lint')" = 1 ] && ok "  …once, across cycles" || bad "  …once, across cycles" "$OUT"
hasnt "  …no CHECKS_READY while a check is pending and the PR is BLOCKED" "CHECKS_READY"
rollup "$SHA1" BLOCKED "$(run_ build COMPLETED SUCCESS)" "$(run_ e2e COMPLETED SUCCESS)" "$(run_ lint COMPLETED FAILURE)" "$(ctx deploy/preview ERROR)"
bus 3 "$HERE/mm-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1
has "pending reaches 0 → CHECKS_READY" "CHECKS_READY #12 head=111111111111 state=BLOCKED pending=0"
[ "$(count_of CHECKS_READY)" = 1 ] && ok "  …exactly once per (PR, head sha)" || bad "  …exactly once per (PR, head sha)" "$OUT"
hasnt "  …and the failures already reported are not repeated" "CHECK_FAIL"
[ -e "$T/state/.watch/ready.12.$SHA1" ] && ok "  …latched in .watch/ready.<pr>.<sha>" || bad "  …latched in .watch/ready.<pr>.<sha>"
bus 2 "$HERE/mm-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1
hasnt "a new bus on the same head stays quiet (the latch is on disk)" "CHECKS_READY"
rollup "$SHA2" UNSTABLE "$(run_ build COMPLETED SUCCESS)" "$(run_ e2e IN_PROGRESS)" "$(run_ lint COMPLETED FAILURE)"
bus 2 "$HERE/mm-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1
has "a new head: its checks are new (lint fails again)" "CHECK_FAIL #12 lint: FAILURE"
has "  …and UNSTABLE is ready even with a check pending" "CHECKS_READY #12 head=222222222222 state=UNSTABLE pending=1"
echo "  re-run on the same head (gh run rerun --failed)"
rm -rf "$T/state/.watch"
rollup "$SHA1" BLOCKED "$(run_ build COMPLETED SUCCESS)" "$(run_ lint COMPLETED FAILURE)"
bus 2 "$HERE/mm-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1
has "first run: lint fails" "CHECK_FAIL #12 lint: FAILURE"
has "  …and the head is ready to decide on" "CHECKS_READY #12 head=111111111111"
rollup "$SHA1" UNSTABLE "$(run_ build COMPLETED SUCCESS)" "$(run_ lint IN_PROGRESS)"
bus 2 "$HERE/mm-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1
hasnt "while the re-run is in flight: no event, not even CHECKS_READY on UNSTABLE" "CHECK"
rollup "$SHA1" BLOCKED "$(run_ build COMPLETED SUCCESS)" "$(run_ lint COMPLETED FAILURE)"
bus 2 "$HERE/mm-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1
has "the re-run fails again with the same conclusion → CHECK_FAIL again" "CHECK_FAIL #12 lint: FAILURE"
has "  …and CHECKS_READY again, so 'still red → escalate' runs" "CHECKS_READY #12 head=111111111111"
[ "$(count_of CHECK_FAIL)" = 1 ] && ok "  …once" || bad "  …once" "$OUT"
rollup "$SHA1" BLOCKED "$(run_ build COMPLETED SUCCESS)" "$(run_ lint QUEUED)"
bus 2 "$HERE/mm-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1
rollup "$SHA1" CLEAN "$(run_ build COMPLETED SUCCESS)" "$(run_ lint COMPLETED SUCCESS)"
bus 2 "$HERE/mm-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1
has "a second re-run that passes → CHECKS_READY at once (no wait for the tick)" "CHECKS_READY #12 head=111111111111 state=CLEAN pending=0"
hasnt "  …and no CHECK_FAIL" "CHECK_FAIL"
rollup "$SHA1" BLOCKED "$(run_ build COMPLETED SUCCESS)" "$(run_ lint COMPLETED FAILURE)" "$(run_ lint IN_PROGRESS)"
rm -rf "$T/state/.watch"
bus 3 "$HERE/mm-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1
hasnt "a superseded failure beside its running re-run is not reported, nor repeated per cycle" "CHECK_FAIL"
echo 99 >"$T/state/active"; : >"$T/state/.watch/ready.12.$SHA1"
rollup "$SHA1" BLOCKED
bus 2 "$HERE/mm-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1
[ ! -e "$T/state/.watch/ready.12.$SHA1" ] && ok "a new active PR prunes the other PRs' ready latches" || bad "prune ready latches"
[ -e "$T/state/.watch/ready.tsv" ] && ok "  …and leaves the READY label baseline (ready.tsv) alone" || bad "  …ready.tsv kept"
echo 12 >"$T/state/active"
rollup "$SHA2" UNSTABLE "$(run_ build COMPLETED SUCCESS)" "$(run_ e2e IN_PROGRESS)" "$(run_ lint COMPLETED FAILURE)"
rm -rf "$T/state/.watch"; echo "#12 (piloting)" >"$T/state/active"
bus 2 "$HERE/mm-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1
has "an active file written as '#12 (note)' still names PR 12" "CHECKS_READY #12 head=222222222222"
rm -f "$T/state/active"; echo 13 >"$T/state/active"
rollup "0000000000000000000000000000000000000013" BLOCKED
bus 2 "$HERE/mm-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1
hasnt "no checks registered yet on a BLOCKED PR → not ready" "CHECKS_READY"
rm -rf "$T/state/.watch" "$T/state/active" "$T/resp"/*

printf '[{"number":40,"title":"Bump x"}]\n' >"$T/resp/pr-list"
printf 'repo: acme/app\ndependabot:\n  auto_merge: [patch_dev]\n' >"$T/cfg-dep.yml"
bus 2 "$HERE/mm-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1 --config "$T/cfg-dep.yml"
has "auto_merge has categories → DEPENDABOT events" "DEPENDABOT #40"
rm -rf "$T/state/.watch"
printf 'repo: acme/app\ndependabot:\n  auto_merge: [] # the maintenance watchdog owns them\n' >"$T/cfg-dep.yml"
bus 2 "$HERE/mm-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1 --config "$T/cfg-dep.yml"
hasnt "auto_merge empty → --no-dependabot is on by itself" "DEPENDABOT"
grep -q -- '--author app/dependabot' "$T/gh.log" && bad "  …and the poll is not even made" "$(cat "$T/gh.log")" || ok "  …and the poll is not even made"
rm -rf "$T/state/.watch"
bus 2 "$HERE/mm-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1 --no-dependabot
hasnt "--no-dependabot by hand" "DEPENDABOT"
rm -rf "$T/state/.watch" "$T/resp"/*

echo "context-aware rotation (engsys#125)"
TR="$T/transcript.jsonl"
usage_line() { # usage_line <input> <cache_create> <cache_read> [sidechain]
  printf '{"type":"assistant","isSidechain":%s,"message":{"usage":{"input_tokens":%s,"cache_creation_input_tokens":%s,"cache_read_input_tokens":%s,"output_tokens":9}}}\n' "${4:-false}" "$1" "$2" "$3"
}
{ printf 'x%.0s' $(seq 1 70000); echo; usage_line 10 20 30; echo '{"type":"user","message":{}}'; usage_line 1000 2000 397000; usage_line 5 5 5 true; } >"$TR"
[ "$(monster_context_tokens "$TR")" = 400000 ] && ok "usage = input + cache creation + cache read of the last main-thread assistant turn (a subagent's is skipped)" || bad "context tokens" "$(monster_context_tokens "$TR")"
{ usage_line 1 1 1; printf 'y%.0s' $(seq 1 70000); echo; } >"$T/old.jsonl"
[ -z "$(monster_context_tokens "$T/old.jsonl")" ] && ok "  …read from the last 64 KB only" || bad "  …read from the last 64 KB only" "$(monster_context_tokens "$T/old.jsonl")"
SD="$T/rot"; mkdir -p "$SD"
monster_rotation_status "$SD" running 300000 "$TR"
[ "$MONSTER_STATUS" = "rotation requested — ctx 400k" ] && [ "$MONSTER_ROTATION" = 1 ] && ok "over the threshold, nothing active → rotation requested — ctx 400k" || bad "rotation status" "$MONSTER_STATUS"
usage_line 1 1 1 >>"$TR"
monster_rotation_status "$SD" running 300000 "$TR"
[ "$MONSTER_STATUS" = "rotation requested — ctx 400k" ] && ok "  …sticky for that transcript (even after usage drops)" || bad "  …sticky" "$MONSTER_STATUS"
monster_rotation_status "$SD" "session end" 300000 "$TR"
[ "$MONSTER_STATUS" = "session end" ] && ok "  …never replaces session end / handover" || bad "  …session end" "$MONSTER_STATUS"
rm -rf "$SD/.watch"; usage_line 1000 2000 397000 >>"$TR"
echo 12 >"$SD/active"
monster_rotation_status "$SD" running 300000 "$TR"
[ "$MONSTER_STATUS" = running ] && [ "$MONSTER_CTX" = 400000 ] && ok "an active PR holds it off" || bad "active holds off" "$MONSTER_STATUS"
: >"$SD/active"; printf 'fix\t1\trunning\t-\t-\tfix\tPR#1\t0\t9999999999\t0\t-\n' >"$SD/agents.tsv"
monster_rotation_status "$SD" running 300000 "$TR"
[ "$MONSTER_STATUS" = running ] && ok "  …so does a running subagent" || bad "running subagent holds off" "$MONSTER_STATUS"
rm -f "$SD/agents.tsv"
monster_rotation_status "$SD" running 0 "$TR"
[ "$MONSTER_STATUS" = running ] && ok "rotate_context_tokens 0 = off" || bad "0 = off" "$MONSTER_STATUS"
monster_rotation_status "$SD" running 500000 "$TR"
[ "$MONSTER_STATUS" = running ] && ok "under the threshold → status unchanged" || bad "under threshold" "$MONSTER_STATUS"
mkdir -p "$T/sessions"
printf '{"transcript_path":"%s"}\n' "$TR" >"$T/sessions/acme-mm.json"
[ "$(ENGSYS_SESSIONS_DIR="$T/sessions" ENGSYS_SESSION_RUN= monster_transcript)" = "$TR" ] && ok "the transcript the SessionStart hook recorded for ENGSYS_SESSION is found" || bad "transcript lookup"
[ -z "$(ENGSYS_SESSIONS_DIR="$T/sessions" ENGSYS_SESSION_RUN= ENGSYS_SESSION=other monster_transcript)" ] && ok "  …and only for this session" || bad "  …only this session"
printf '{"run":"r0","transcript_path":"%s"}\n' "$TR" >"$T/sessions/acme-mm.json"
[ -z "$(ENGSYS_SESSIONS_DIR="$T/sessions" ENGSYS_SESSION_RUN=r1 monster_transcript)" ] && ok "  …a record from an earlier launch (the hook failed this time) is ignored" || bad "  …stale launch record ignored"
rm -rf "$SD/.watch"
ENGSYS_SESSIONS_DIR="$T/sessions" ENGSYS_SESSION_RUN=r1 monster_rotation_status "$SD" running 300000
[ "$MONSTER_STATUS" = running ] && ok "  …so a relaunch is never asked to rotate off its predecessor's transcript (no loop)" || bad "rotation loop" "$MONSTER_STATUS"
printf '{"run":"r1","transcript_path":"%s"}\n' "$TR" >"$T/sessions/acme-mm.json"
[ "$(ENGSYS_SESSIONS_DIR="$T/sessions" ENGSYS_SESSION_RUN=r1 monster_transcript)" = "$TR" ] && ok "  …this launch's record is used" || bad "  …this launch's record"
printf '{"transcript_path":"relative.jsonl"}\n' >"$T/sessions/acme-mm.json"
[ -z "$(ENGSYS_SESSIONS_DIR="$T/sessions" ENGSYS_SESSION_RUN= monster_transcript)" ] && ok "  …a relative path is refused" || bad "  …relative refused"
rt() { monster_rotate_tokens "$@" | cut -f1; }
rw() { monster_rotate_tokens "$@" | cut -f2; }
[ "$(rt "" 250000)" = 175000 ] && [ -z "$(rw "" 250000)" ] && ok "rotate_context_tokens unset + 250k window → 175000 (engsys#144)" || bad "unset 250k" "$(monster_rotate_tokens "" 250000)"
[ "$(rt "" "")" = 200000 ] && [ -z "$(rw "" "")" ] && ok "  …unset with no window gives 200000, the cost-per-wake default (engsys#456)" || bad "unset no window" "$(monster_rotate_tokens "" "")"
for m in "claude-opus-4-8" "claude-opus-5-5" "claude-opus-4-6[1m]" "claude-sonnet-5-5[1m]" ""; do
  [ "$(ANTHROPIC_MODEL="$m" CLAUDE_MODEL="$m" rt "" "")" = 200000 ] && ok "  …unset with model '${m:-none}' gives 200000 (the model name never sets it)" \
    || bad "unset model $m" "$(ANTHROPIC_MODEL="$m" CLAUDE_MODEL="$m" monster_rotate_tokens "" "")"
done
[ "$(rt "" 1000000)" = 200000 ] && [ -z "$(rw "" 1000000)" ] && ok "  …unset with a 1M window gives 200000 (70% of the window only when smaller)" || bad "unset 1M window" "$(monster_rotate_tokens "" 1000000)"
[ "$(rt "" 250000)" = 175000 ] && ok "  …unset with a 250k window gives 175000 (smaller than 200000)" || bad "unset 250k min" "$(monster_rotate_tokens "" 250000)"
[ "$(rt 0 "")" = 0 ] && [ "$(rt 000 1000000)" = 0 ] && [ -z "$(rw 0 "")" ] && ok "rotate_context_tokens 0 = off, with or without a window" || bad "0 = off" "$(monster_rotate_tokens 0 "")"
[ "$(rt 450000 "")" = 450000 ] && [ -z "$(rw 450000 "")" ] && [ "$(ANTHROPIC_MODEL="claude-opus-4-6[1m]" rt 90000 "")" = 90000 ] \
  && ok "a configured value overrides the default, above or below it, whatever the model" || bad "configured override" "$(monster_rotate_tokens 450000 "")"
[ "$(rt 450000 1000000)" = 450000 ] && [ -z "$(rw 450000 1000000)" ] && ok "  …and is kept under a larger compaction window" || bad "configured under 1M window" "$(monster_rotate_tokens 450000 1000000)"
[ "$(rt abc "")" = 200000 ] && case "$(rw abc "")" in *"using the default (200000)"*) true ;; *) false ;; esac \
  && ok "a non-integer value warns and uses 200000" || bad "non-integer" "$(monster_rotate_tokens abc "")"
[ "$(rt 1200000 1000000)" = 700000 ] && case "$(rw 1200000 1000000)" in *"clamped to 700000"*) true ;; *) false ;; esac \
  && ok "configured 1200000 with a 1M window: warning + clamped to 70% of the window (700000), not to the default" || bad "1.2M/1M clamp" "$(monster_rotate_tokens 1200000 1000000)"
[ "$(rt 99999999999999999999 "")" = 200000 ] && case "$(rw 99999999999999999999 "")" in *"longer than 12 digits"*) true ;; *) false ;; esac \
  && [ "$(rt "" 99999999999999999999)" = 200000 ] && [ "$(rt 300000 99999999999999999999)" = 300000 ] \
  && ok "a value or window longer than 12 digits never reaches shell arithmetic: the default, or no window" || bad "20-digit values" "$(monster_rotate_tokens 99999999999999999999 99999999999999999999)"
TR250="$T/transcript-250k.jsonl"
usage_line 1000 2000 247000 >"$TR250"
rm -rf "$SD/.watch"
monster_rotation_status "$SD" running "" "$TR250"
[ "$MONSTER_STATUS" = "rotation requested — ctx 250k" ] && ok "unset threshold rotates an idle 250k session (no window, any model)" || bad "unset 250k ctx rotation" "$MONSTER_STATUS"
rm -rf "$SD/.watch"
monster_rotation_status "$SD" running 300000 "$TR250"
[ "$MONSTER_STATUS" = running ] && ok "  …a configured 300000 holds it off" || bad "configured 300k holds off" "$MONSTER_STATUS"
rm -rf "$SD/.watch"
[ "$(rt 300000 250000)" = 175000 ] && case "$(rw 300000 250000)" in *"clamped to 175000"*) true ;; *) false ;; esac \
  && ok "configured 300000 with a 250k window → warning + clamped to 175000" || bad "300k/250k clamp" "$(monster_rotate_tokens 300000 250000)"
TR200="$T/transcript-200k.jsonl"
usage_line 1000 2000 197000 >"$TR200"
rm -rf "$SD/.watch"
CLAUDE_CODE_AUTO_COMPACT_WINDOW=250000 monster_rotation_status "$SD" running "" "$TR200"
[ "$MONSTER_STATUS" = "rotation requested — ctx 200k" ] && ok "  …unset threshold with 250k window rotates at 200k (> 175k)" || bad "unset 250k rotation" "$MONSTER_STATUS"
rm -rf "$SD/.watch"
CLAUDE_CODE_AUTO_COMPACT_WINDOW=250000 monster_rotation_status "$SD" running 300000 "$TR200"
[ "$MONSTER_STATUS" = "rotation requested — ctx 200k" ] && ok "  …configured 300k clamped under 250k window rotates at 200k" || bad "clamped 250k rotation" "$MONSTER_STATUS"
printf 'repo: acme/app\nrotate_context_tokens: 300000\n' >"$T/cfg-rot.yml"
rm -rf "$T/state/.watch"
CLAUDE_CODE_AUTO_COMPACT_WINDOW=250000 bus 2 "$HERE/mm-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1 --config "$T/cfg-rot.yml"
has "  …and the bus emits CONFIG_WARNING when rotate_context_tokens >= CLAUDE_CODE_AUTO_COMPACT_WINDOW" "CONFIG_WARNING rotate_context_tokens 300000 >= CLAUDE_CODE_AUTO_COMPACT_WINDOW 250000"
rm -rf "$T/state/.watch"

echo "INCOMPLETE hand-backs reach the monster through its bus (engsys#126 review)"
mkdir -p "$T/hb-sessions"; HBL="$T/hb-sessions/acme-mm.handbacks.jsonl"
printf '{"run":"r0","agent_type":"engsys:isabelle","agent_id":"old","remains":"from the last launch"}\n{"run":"r1","agent_type":"engsys:isabelle","agent_id":"a1","remains":"push pending"}\n' >"$HBL"
rm -rf "$T/state/.watch" "$T/state/active"
export ENGSYS_SESSIONS_DIR="$T/hb-sessions"
bus 3 "$HERE/mm-watch.sh" --repo acme/app --state-dir "$T/state" --interval 1
has "the bus relays HANDBACK_INCOMPLETE" "HANDBACK_INCOMPLETE engsys:isabelle (a1): push pending"
[ "$(count_of HANDBACK_INCOMPLETE)" = 1 ] && ok "  …once, and not the previous launch's line" || bad "  …once, this launch only" "$OUT"
# the tick runs as fleet alice (its baton holder), so its log is the fleet-qualified one
printf '{"run":"r1","agent_type":"engsys:nyx","agent_id":"a2","remains":"verdict not posted"}\n' >"$T/hb-sessions/alice.acme-mm.handbacks.jsonl"
held merge; date +%s >"$T/state/.watch/last-heartbeat"; rm -f "$T/state/.watch/handbacks.off" # another log file (fleet alice)
run env FLEET_ID=alice "${TICK[@]}"
has "the tick relays one the bus has not (the backstop)" "HANDBACK_INCOMPLETE engsys:nyx (a2): verdict not posted"
PL="$T/hb-sessions/acme-mm.handbacks.jsonl"; : >"$PL"; rm -rf "$T/state/.watch"
printf '{"run":"r1","agent_type":"x","agent_id":"p1","remains":"half' >>"$PL"
OUT="$(monster_handback_events "$T/state")"
[ -z "$OUT" ] && ok "a line still being written is not read yet" || bad "partial line read" "$OUT"
printf ' written"}\n' >>"$PL"
OUT="$(monster_handback_events "$T/state")"
has "  …and is relayed whole once complete" "HANDBACK_INCOMPLETE x (p1): half written"
hb_line() { printf '{"run":"%s","agent_type":"t","agent_id":"%s","remains":"r"}\n' "$1" "$2"; }
: >"$PL"; rm -rf "$T/state/.watch"
for i in 1 2 3 4 5 6 7 8; do hb_line r1 "c$i" >>"$PL"; done
for i in $(seq 1 12); do monster_handback_events "$T/state" >"$T/par.$i" & done; wait
[ "$(cat "$T"/par.* | grep -c HANDBACK_INCOMPLETE)" = 8 ] && ok "bus and tick reading at once (12 readers): every line relayed exactly once" || bad "concurrent relay" "$(cat "$T"/par.* | sort | uniq -c)"
grep -q 'handbacks.chunk\|\.lock' < <(ls "$T/state/.watch" "$T/hb-sessions") && bad "  …no chunk or lock left behind" "$(ls "$T/state/.watch" "$T/hb-sessions")" || ok "  …no chunk or lock left behind"
rm -f "$T"/par.*
: >"$PL"; rm -rf "$T/state/.watch"
{ hb_line r0 old1; hb_line r1 a; hb_line r0 old2; hb_line r1 b; } >>"$PL"
OUT="$(monster_handback_events "$T/state")"
has "this launch's lines are relayed" "HANDBACK_INCOMPLETE t (b): r"
hb_line r1 c >>"$PL"
monster_handback_prune "$T/state"
grep -q '"run":"r0"' "$PL" && bad "prune drops earlier launches' lines" "$(cat "$PL")" || ok "prune drops earlier launches' lines"
[ "$(grep -c '"run":"r1"' "$PL")" = 3 ] && ok "  …and keeps this launch's" || bad "  …keeps this launch's" "$(cat "$PL")"
OUT="$(monster_handback_events "$T/state")"
[ "$OUT" = "HANDBACK_INCOMPLETE t (c): r" ] && ok "  …the offset follows: nothing relayed twice, nothing lost" || bad "  …offset after prune" "$OUT"
unset ENGSYS_SESSIONS_DIR
rm -rf "$T/state"/baton-* "$T/state/.watch"

echo "preflight comment projection (engsys#126)"
# mm-preflight fetches the PR head and the contained tips into its own mirror on every run (engsys#346): a real bare origin,
# its commits the PR's base and head, and the mirror under $T (XDG_CACHE_HOME), never the real cache.
mbgit() { env -u GIT_DIR -u GIT_WORK_TREE GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com \
  GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.com git "$@"; }
mbgit init -q --bare "$T/origin/acme/app.git"; mbgit init -q "$T/mbw"
mbgit -C "$T/mbw" commit -q --allow-empty -m base; MB_BASE="$(mbgit -C "$T/mbw" rev-parse HEAD)"
mbgit -C "$T/mbw" commit -q --allow-empty -m head; MB_HEAD="$(mbgit -C "$T/mbw" rev-parse HEAD)"
mbgit -C "$T/mbw" push -q "$T/origin/acme/app.git" "$MB_BASE:refs/heads/main" "$MB_HEAD:refs/pull/12/head"
jq -n --arg u "$T/origin/acme/app.git" '{clone_url: $u}' >"$T/resp/api-clone-url"
BIG="$(printf 'finding detail %.0s' $(seq 1 2000))"
jq -n --arg big "$BIG" '{isDraft: true, mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED", baseRefName: "main", headRefName: "agent/x", body: "Closes #1", files: [], commits: [],
  comments: [
    {author: {login: "alice"}, createdAt: "t1", url: "u1", body: ("<!-- review-findings -->\n## Findings\n" + $big)},
    {author: {login: "bob"}, createdAt: "t2", url: "u2", body: "<!-- mm-handoff -->\ndepends_on: [7]\nmigration: true\n"},
    {author: {login: "carol"}, createdAt: "t3", url: "u3", body: "  <!--  other-bot   v=2 -->\n<!-- second -->\nhi"},
    {author: {login: "dave"}, createdAt: "t4", url: "u4", body: "Thanks!\nFINDING-ACK F1 fixed in abc123\n  FINDING-ACK F2 wontfix: by design"},
    {author: {login: "erin"}, createdAt: "t5", url: "u5", body: "looks good <!-- not-leading -->"},
    {author: {login: "alice"}, createdAt: "t6", url: "u6", body: "<!-- review-findings -->\nround 2"}
  ], headRefOid: "'"$MB_HEAD"'", closingIssuesReferences: []}' >"$T/resp/pr-view"
# the PR as the REST API states it (no changed files, closes nothing), and no operator or merge config files on the default branch
mkdir -p "$T/resp/api-repos/acme/app/pulls"
jq -n -c --arg h "$MB_HEAD" --arg b "$MB_BASE" \
  '{base: {sha: $b, ref: "main", repo: {full_name: "acme/app"}}, head: {sha: $h, ref: "agent/x", repo: {full_name: "acme/app"}}, changed_files: 0, user: {login: "alice", id: 5, type: "User"}}' >"$T/resp/api-repos/acme/app/pulls/12"
echo '[]' >"$T/resp/api-pull-files"
printf 'HTTP/2.0 200 X\r\n\r\n{"default_branch":"main"}' >"$T/resp/api-i-_repos_acme_app"
printf 'HTTP/2.0 404 X\r\n\r\n{}' >"$T/resp/api-i-$(printf '%s' '/repos/acme/app/contents/.claude/merge-monster.yml?ref=main' | tr '/?=.' '____')"
printf 'HTTP/2.0 404 X\r\n\r\n{}' >"$T/resp/api-i-$(printf '%s' '/repos/acme/app/contents/.claude/engsys-operators.yml?ref=main' | tr '/?=.' '____')"
echo '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[{"id":"t","isResolved":true}]}}}}}' >"$T/resp/api-graphql"
run env XDG_CACHE_HOME="$T/cache" bash "$HERE/mm-preflight.sh" --repo acme/app --pr 12
rc_is "mm-preflight.sh exits 0" 0
C="$(jq -c .comments <<<"$OUT")"
[ "$(jq -r .count <<<"$C")" = 6 ] && ok "every comment is counted" || bad "every comment is counted" "$C"
[ "$(jq -c .markers <<<"$C")" = '{"<!-- review-findings -->":2,"<!-- mm-handoff -->":1,"<!-- other-bot v=2 -->":1,"<!-- second -->":1}' ] \
  && ok "leading markers are counted by their text, none special-cased (whitespace collapsed)" || bad "marker counts" "$(jq -c .markers <<<"$C")"
[ "$(jq -r .findingAcks <<<"$C")" = 2 ] && ok "FINDING-ACK lines are counted" || bad "FINDING-ACK count" "$C"
[ "$(jq -c '[.items[] | .url]' <<<"$C")" = '["u1","u2","u3","u4","u6"]' ] && ok "items: only comments with a marker or a FINDING-ACK (a mid-body marker does not count)" || bad "items" "$(jq -c '[.items[] | .url]' <<<"$C")"
[ "$(jq -c '.items[] | select(.url == "u4") | .findingAcks' <<<"$C")" = '["FINDING-ACK F1 fixed in abc123","FINDING-ACK F2 wontfix: by design"]' ] && ok "  …each FINDING-ACK line is kept" || bad "acks" "$C"
jq -e '.items[] | select(.url == "u2") | .excerpt | startswith("depends_on: [7]\nmigration: true")' <<<"$C" >/dev/null && ok "  …a marked comment keeps a short excerpt (a handoff block's fields)" || bad "excerpt" "$C"
[ "${#OUT}" -lt 4000 ] && ok "  …and the 30 KB review dump is gone (${#OUT} bytes)" || bad "projection size" "${#OUT}"
[ "$(jq -r '.reviewThreads.nodes | length' <<<"$OUT")" = 1 ] && [ "$(jq -r .mergeStateStatus <<<"$OUT")" = BLOCKED ] && ok "  …the other preflight fields are unchanged" || bad "other fields" "$OUT"
run env XDG_CACHE_HOME="$T/cache" bash "$HERE/mm-preflight.sh" --repo acme/app --pr 12 --full
[ "$(jq -r '.comments | type' <<<"$OUT")" = array ] && ok "--full keeps the raw comments" || bad "--full" "$(jq -c '.comments | type' <<<"$OUT")"
grep -n 'review-findings\|mm-handoff' "$HERE/mm-preflight.sh" | grep -v '^[0-9]*:#' >/dev/null \
  && bad "no marker name is hardcoded in the script's code" "$(grep -n 'review-findings\|mm-handoff' "$HERE/mm-preflight.sh")" || ok "no marker name is hardcoded in the script's code"
rm -rf "$T/resp"/*

echo "scripted baton rotation (engsys#116)"
cat >"$T/bin/mock-release-ok" <<'SH'
#!/usr/bin/env bash
role="" state_dir="" reason="exit"
while [ $# -gt 0 ]; do
  case "$1" in
    --role) role="$2"; shift 2 ;;
    --state-dir) state_dir="$2"; shift 2 ;;
    --reason) reason="$2"; shift 2 ;;
    *) shift ;;
  esac
done
f="$state_dir/baton-$role.json"
[ -f "$f" ] || { echo '{"ok":true,"released":false,"code":"not_started"}'; exit 0; }
jq --arg r "$reason" '.token = null | .releasedAt = "2026-10-15T12:00:00Z" | .releaseReason = $r' "$f" >"$f.tmp" && mv "$f.tmp" "$f"
printf '{"ok":true,"released":true,"code":"released","role":"%s","reason":"%s"}\n' "$role" "$reason"
SH
cat >"$T/bin/mock-release-fail" <<'SH'
#!/usr/bin/env bash
echo '{"ok":false,"code":"error","reason":"simulated release failure"}'
exit 3
SH
chmod +x "$T/bin/mock-release-ok" "$T/bin/mock-release-fail"

rm -rf "$T/state"/baton-* "$T/state/.watch" "$T/last-body"
held merge
printf '%s\n' '{"body":"<!-- mm-heartbeat -->\nlast: old\n<!-- /mm-heartbeat -->\n"}' >"$T/resp/issue-view"
sleep 30 &
KA_PID=$!
BUSES+=("$KA_PID")
KA_START=$(ps -o lstart= -p "$KA_PID" 2>/dev/null | awk '{$1=$1; print}' || true)
printf '%s|%s|1|start|r1\n' "$KA_PID" "$KA_START" >"$T/state/baton-merge.keepalive.pid"
run env FLEET_ID=alice MONSTER_BATON_RELEASE_CMD="$T/bin/mock-release-ok" bash "$HERE/mm-baton.sh" rotate \
  --repo acme/app --state-dir "$T/state" --ledger 7 --session acme-mm
rc_is "mm-baton.sh rotate on a held baton exits 0" 0
[ "$(jq -r '.token // "null"' "$T/state/baton-merge.json")" = "null" ] && [ "$(jq -r '.releaseReason' "$T/state/baton-merge.json")" = "rotation" ] \
  && ok "  …leaves baton-merge.json released with releaseReason=rotation" || bad "  …baton-merge.json not released" "$(cat "$T/state/baton-merge.json")"
grep -q "status: rotation requested" "$T/last-body" && ok "  …sets ledger heartbeat to rotation requested" || bad "  …ledger heartbeat not set" "$(cat "$T/last-body" 2>/dev/null || true)"
! kill -0 "$KA_PID" 2>/dev/null && [ ! -f "$T/state/baton-merge.keepalive.pid" ] \
  && ok "  …stops the keepalive process and removes keepalive.pid" || bad "  …keepalive still running or pidfile kept"

rm -rf "$T/state"/baton-* "$T/state/.watch" "$T/last-body"
held maintain
printf '%s\n' '{"body":"<!-- mnt-heartbeat -->\nlast: old\n<!-- /mnt-heartbeat -->\n"}' >"$T/resp/issue-view"
sleep 30 &
KA_PID2=$!
BUSES+=("$KA_PID2")
KA_START2=$(ps -o lstart= -p "$KA_PID2" 2>/dev/null | awk '{$1=$1; print}' || true)
printf '%s|%s|1|start|r1\n' "$KA_PID2" "$KA_START2" >"$T/state/baton-maintain.keepalive.pid"
run env FLEET_ID=alice ENGSYS_SINGLETON_ROLE=maintain MONSTER_BATON_RELEASE_CMD="$T/bin/mock-release-fail" bash "$MNT/mnt-baton.sh" rotate \
  --repo acme/app --state-dir "$T/state" --ledger 8 --session acme-mm
rc_is "mnt-baton.sh rotate exits non-zero when release fails" 1
has "  …reports step 2 failure clearly" "step 2 (baton release) failed"
grep -q "status: rotation requested" "$T/last-body" && ok "  …heartbeat still says rotation requested (so supervisor forfeiture applies)" || bad "  …heartbeat not rotation requested on release failure" "$(cat "$T/last-body" 2>/dev/null || true)"
! kill -0 "$KA_PID2" 2>/dev/null && [ ! -f "$T/state/baton-maintain.keepalive.pid" ] \
  && ok "  …still stops the keepalive even when release fails" || bad "  …keepalive not stopped on release failure"
rm -f "$T/resp"/*

echo "memory tail sync surfaces a capped-fetch warning (engsys#189)"
mkdir -p "$T/nodebin" "$T/mstate"
cat >"$T/nodebin/node" <<'SH'
#!/usr/bin/env bash
case "${STUB_NODE_MODE:-quiet}" in
  warn) echo "memory-sync: acme/app hit the GraphQL page cap on 3 consecutive delta runs; items between the previous cursor and the newest page were skipped." >&2 ;;
  noise) echo "some unrelated stderr" >&2 ;;
esac
exit 0
SH
chmod +x "$T/nodebin/node"
tail_sync() { RC=0; OUT="$(PATH="$T/nodebin:$PATH" ENGSYS_MEMORY_SYNC=1 STUB_NODE_MODE="$1" monster_memory_tail_sync merge acme/app "$T/mstate" 2>&1 >/dev/null)" || RC=$?; }
tail_sync warn
[ "$RC" = 0 ] && ok "  …a capped warning never fails the heartbeat" || bad "  …heartbeat failed" "$OUT"
case "$OUT" in *"hit the GraphQL page cap"*) ok "  …it reaches the heartbeat's stderr" ;; *) bad "  …warning not forwarded" "$OUT" ;; esac
grep -q "hit the GraphQL page cap" "$T/mstate/memory-sync-capped.warn" 2>/dev/null && ok "  …and is kept in <state>/memory-sync-capped.warn" || bad "  …no durable warning file"
printf 'old warning\n' >"$T/mstate/memory-sync-capped.warn"
cat >"$T/nodebin/node" <<'SH'
#!/usr/bin/env bash
echo "boom" >&2; exit 1
SH
tail_sync x
[ -f "$T/mstate/memory-sync-capped.warn" ] && ok "  …a failed run keeps an earlier warning" || bad "  …failed run cleared the warning"
cat >"$T/nodebin/node" <<'SH'
#!/usr/bin/env bash
[ "${STUB_NODE_MODE:-quiet}" != noise ] || echo "some unrelated stderr" >&2
exit 0
SH
tail_sync noise
[ -z "$OUT" ] && ok "  …other stderr stays silent" || bad "  …unrelated stderr leaked" "$OUT"
[ ! -e "$T/mstate/memory-sync-capped.warn" ] && ok "  …and a run without the warning clears the file" || bad "  …stale warning file kept"

echo "memory heartbeat writes: role-split, fenced, skip-never-block (F5, docs/memory-spec.md §9)"
cat >"$T/nodebin/node" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$T_NODE_LOG"
exit "${STUB_NODE_RC:-0}"
SH
chmod +x "$T/nodebin/node"
writes() { # writes <role> [env assignments…]: run the heartbeat sync with the logging stub; $LOG is what it ran
  local role="$1"; shift
  : >"$T/node.log"; RC=0
  env PATH="$T/nodebin:$PATH" T_NODE_LOG="$T/node.log" ENGSYS_MEMORY_SYNC=1 "$@" \
    bash -c '. "$1"; monster_memory_tail_sync "$2" acme/app "$3" "$4"' _ "$HERE/../../../lib/monster.sh" "$role" "$T/mstate" sess-1 >/dev/null 2>&1 || RC=$?
  LOG="$(cat "$T/node.log")"
}
writes merge FLEET_ID=alice
has_line() { case "$LOG" in *"$1"*) ok "$2" ;; *) bad "$2" "$LOG" ;; esac; }
no_line() { case "$LOG" in *"$1"*) bad "$2" "$LOG" ;; *) ok "$2" ;; esac; }
has_line "--delta --repo acme/app" "  merge: the local delta still runs"
has_line "--tail --repo acme/app --role merge --fleet alice --state-dir $T/mstate --session sess-1" "  merge: mirrors its own journal tail, fenced on its session"
no_line "--publish" "  merge: never publishes the shared events ref"
no_line "--consume" "  merge: never runs the staged fetch (engsys#266: it reads the verified local refs)"
writes maintain FLEET_ID=alice
has_line "--tail --repo acme/app --role maintain --fleet alice --state-dir $T/mstate --session sess-1" "  maintain: mirrors its own journal tail"
has_line "--publish --repo acme/app --role maintain --fleet alice --state-dir $T/mstate --session sess-1" "  maintain: publishes the events ref (memory-sync fences it on the maintain baton)"
has_line "--consume --repo acme/app --role maintain --fleet alice --state-dir $T/mstate --session sess-1" "  maintain: runs the staged fetch of the signed refs (engsys#266, fenced on the maintain baton)"
writes maintain FLEET_ID=
no_line "--tail" "  no FLEET_ID: no tail write"
no_line "--publish" "  …and no publish"
no_line "--consume" "  …and no staged fetch"
writes maintain FLEET_ID=alice STUB_NODE_RC=1
[ "$RC" = 0 ] && ok "  a refused or failed write never fails the heartbeat" || bad "  heartbeat failed on a refused write" "rc=$RC"
writes maintain FLEET_ID=alice ENGSYS_MEMORY_SYNC=0
[ -z "$LOG" ] && ok "  ENGSYS_MEMORY_SYNC=0: nothing runs at all" || bad "  kill switch ignored" "$LOG"

echo "memory heartbeat writes: a missing key is latched in <state>/memory-sync.warn (review L1)"
cat >"$T/nodebin/node" <<'SH'
#!/usr/bin/env bash
case "$*" in
  *--tail*|*--publish*) [ -z "${STUB_WRITE_ERR:-}" ] || echo "$STUB_WRITE_ERR" >&2; exit "${STUB_WRITE_RC:-0}" ;;
  *--consume*) [ -z "${STUB_CONSUME_ERR:-}" ] || echo "$STUB_CONSUME_ERR" >&2; exit 0 ;;
esac
exit 0
SH
chmod +x "$T/nodebin/node"
rm -f "$T/mstate/memory-sync.warn"
wsync() { RC=0; OUT="$(env PATH="$T/nodebin:$PATH" ENGSYS_MEMORY_SYNC=1 FLEET_ID=alice "$@" \
  bash -c '. "$1"; monster_memory_tail_sync maintain acme/app "$2" s1' _ "$HERE/../../../lib/monster.sh" "$T/mstate" 2>&1 >/dev/null)" || RC=$?; }
NOKEY="memory-sync: not written, no usable signing key: signing key /k does not exist"
wsync STUB_WRITE_ERR="$NOKEY" STUB_WRITE_RC=1
[ "$RC" = 0 ] && ok "  a missing key never fails the heartbeat" || bad "  heartbeat failed" "rc=$RC"
case "$OUT" in *"no usable signing key"*) ok "  …the reason reaches the heartbeat's stderr" ;; *) bad "  …reason not shown" "$OUT" ;; esac
[ "$(cat "$T/mstate/memory-sync.warn" 2>/dev/null)" = "$NOKEY" ] && ok "  …and is kept in <state>/memory-sync.warn" || bad "  …no warn file" "$(cat "$T/mstate/memory-sync.warn" 2>/dev/null)"
wsync STUB_WRITE_ERR="$NOKEY" STUB_WRITE_RC=1
[ -z "$OUT" ] && ok "  …latched: the same reason is not repeated every heartbeat" || bad "  …repeated" "$OUT"
wsync STUB_WRITE_RC=1
[ ! -e "$T/mstate/memory-sync.warn" ] && ok "  …cleared once the writes run without a reason (a standby without the baton says nothing)" || bad "  …warn file kept" "$(cat "$T/mstate/memory-sync.warn")"
wsync STUB_WRITE_ERR="memory-sync: refused: --tail needs --fleet <id>" STUB_WRITE_RC=2
has_line_out() { case "$OUT" in *"$1"*) ok "$2" ;; *) bad "$2" "$OUT" ;; esac; }
has_line_out "memory-sync: refused" "  a refused target is surfaced the same way"
rm -f "$T/mstate/memory-sync.warn"
ROLLBACK="memory-sync: consume: refs/engsys/memory/fleet/bob/maintain rejected (not_a_descendant_of_last_verified 0123456789ab); kept the last verified tip"
wsync STUB_CONSUME_ERR="$ROLLBACK"
[ "$RC" = 0 ] && ok "  engsys#266: a rejected staged tip never fails the heartbeat" || bad "  heartbeat failed on a consume rejection" "rc=$RC"
has_line_out "rejected (not_a_descendant_of_last_verified" "  …the rejection reaches the heartbeat's stderr"
[ "$(cat "$T/mstate/memory-sync.warn" 2>/dev/null)" = "$ROLLBACK" ] && ok "  …and is latched in <state>/memory-sync.warn" || bad "  …not latched" "$(cat "$T/mstate/memory-sync.warn" 2>/dev/null)"
rm -f "$T/mstate/memory-sync.warn"

echo "mm-watch.sh resolves the Fleet Health Desk registry only from a trusted root (engsys#180)"
REAL_NODE="$(command -v node)"; mkdir -p "$T/nodeshim" "$T/fhd-fs" "$T/fhdstate"
# a node that records each Fleet Health Desk watch-board call, then runs the real node
printf '#!/usr/bin/env bash\ncase " $* " in *" watch-board "*) printf "%%s\\n" "$*" >>"$FAKE/fhd-calls.log" ;; esac\nexec %q "$@"\n' "$REAL_NODE" >"$T/nodeshim/node"
chmod +x "$T/nodeshim/node"
MINI_FHD='version: 1
services:
  svc:
    name: "svc"
    kind: external
    observability: central
    probe:
      adapter: fleet-report-only
    poll_seconds: 60
    thresholds:
      trip_fails: 1
      recover_clean: 1
'
printf '%s' "$MINI_FHD" >"$T/repo-fhd.yml"; printf '%s' "$MINI_FHD" >"$T/fhdstate/fleet-health.yml"; printf '%s' "$MINI_FHD" >"$T/fhd-fs/fleet-health.yml"
printf 'fhd_config: %s\n' "$T/repo-fhd.yml" >"$T/mm-fhd.yml"
: >"$T/fhd-calls.log"
( unset FLEET_STATE FLEET_INSTANCE FLEET_HEALTH_FILE ENGSYS_FHD_REGISTRY ENGSYS_FHD_BOARD_ISSUE; PATH="$T/nodeshim:$PATH"
  bus 2 "$HERE/mm-watch.sh" --repo acme/app --state-dir "$T/fhdstate" --interval 1 --no-agents --no-dependabot --config "$T/mm-fhd.yml" )
[ ! -s "$T/fhd-calls.log" ] && ok "  …a repo config fhd_config and <state>/fleet-health.yml are not registries: no board watch" || bad "  …the inert fallbacks were used" "$(cat "$T/fhd-calls.log")"
: >"$T/fhd-calls.log"
( unset FLEET_INSTANCE FLEET_HEALTH_FILE ENGSYS_FHD_REGISTRY ENGSYS_FHD_BOARD_ISSUE; export FLEET_STATE="$T/fhd-fs"; PATH="$T/nodeshim:$PATH"
  bus 2 "$HERE/mm-watch.sh" --repo acme/app --state-dir "$T/fhdstate" --interval 1 --no-agents --no-dependabot --config "$T/mm-fhd.yml" )
case "$(cat "$T/fhd-calls.log")" in *"--file $(cd "$T/fhd-fs" && pwd -P)/fleet-health.yml"* | *"--file $T/fhd-fs/fleet-health.yml"*) ok "  …the FLEET_STATE registry (cli.mjs registry-path) is the one watched" ;;
  *) bad "  …the FLEET_STATE registry was not used" "$(cat "$T/fhd-calls.log")" ;; esac
case "$(cat "$T/fhd-calls.log")" in *repo-fhd.yml* | *fhdstate/fleet-health.yml*) bad "  …and never the repo's" "$(cat "$T/fhd-calls.log")" ;; *) ok "  …and never the repo's or the state dir's" ;; esac

pass="$(wc -l <"$T/pass.log" | tr -d ' ')" fail="$(fails)"
echo "monster-bus.test: $pass passed, $fail failed"
[ "$fail" = 0 ]

