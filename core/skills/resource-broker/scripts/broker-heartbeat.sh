#!/usr/bin/env bash
# broker-heartbeat.sh — refresh the baton: rewrite the heartbeat block in the Resource Broker ledger
# issue body with the current UTC time and a short status. The block is the line
#
#   last: <ISO-8601 UTC> — status: <text>
#
# between `<!-- broker-heartbeat -->` markers; the fleet supervisor parses exactly that line to decide
# whether the session is fresh, asked to rotate ("rotation requested") or ended ("session end").
#
# Usage: broker-heartbeat.sh [--repo owner/name] [--issue N] [--status "text"]
#                            [--config FILE | --config-dir DIR] [--state-dir DIR]
#                            [--rotate-context-tokens N] [--transcript PATH]
# --state-dir (default: the config's state_dir) is where the heartbeat records its time for broker-tick.sh.
# --rotate-context-tokens (default: the config's rotate_context_tokens, else 200000 or 70% of
# CLAUDE_CODE_AUTO_COMPACT_WINDOW when that is smaller, as monster_rotate_tokens in core/lib/monster.sh gives
# it; 0 = off): context-aware rotation (engsys#125). When the session's last main-thread usage (from the
# last 64 KB of the transcript the SessionStart hook recorded for ENGSYS_SESSION; --transcript wins) is over
# it and nothing is active (no <state-dir>/active, no running subagent), the status becomes
# `rotation requested — ctx <N>k`, sticky for that transcript, and a ROTATION_REQUESTED line says what to do.
# --repo / --issue default to `repo` / `ledger_issue` of resource-broker.yml, or in multi-fleet mode to
# the fleet's status issue (broker-config.sh). The status issue also carries other writers' blocks (the
# supervisor's `<!-- fleet-heartbeat -->`), so this rewrites only its own block, then reads the body back
# and retries (3 attempts) when a concurrent edit of the same body dropped its line. On a status issue
# with no broker block yet, the first heartbeat appends one.
set -euo pipefail
# shellcheck source=../../../lib/fleet-gh.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../../../lib/fleet-gh.sh"
fleet_gh_resolve

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source-path=SCRIPTDIR
# shellcheck source=broker-config.sh
. "$here/broker-config.sh"
# shellcheck source=../../../lib/monster.sh
. "$here/../../../lib/monster.sh"

REPO="" ISSUE="" STATUS="running" CONFIG="" CONFIG_DIR="" STATE_DIR="" ROTATE="" TRANSCRIPT=""
usage() { echo "usage: broker-heartbeat.sh [--repo owner/name] [--issue N] [--status text] [--config FILE | --config-dir DIR] [--state-dir DIR] [--rotate-context-tokens N] [--transcript PATH]" >&2; exit 2; }
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) [ $# -ge 2 ] || usage; REPO="$2"; shift 2 ;;
    --issue) [ $# -ge 2 ] || usage; ISSUE="$2"; shift 2 ;;
    --status) [ $# -ge 2 ] || usage; STATUS="$2"; shift 2 ;;
    --config) [ $# -ge 2 ] || usage; CONFIG="$2"; shift 2 ;;
    --config-dir) [ $# -ge 2 ] || usage; CONFIG_DIR="$2"; shift 2 ;;
    --state-dir) [ $# -ge 2 ] || usage; STATE_DIR="$2"; shift 2 ;;
    --rotate-context-tokens) [ $# -ge 2 ] || usage; ROTATE="$2"; shift 2 ;;
    --transcript) [ $# -ge 2 ] || usage; TRANSCRIPT="$2"; shift 2 ;;
    *) echo "unknown arg: $1" >&2; usage ;;
  esac
done
broker_find_config "$CONFIG" "$CONFIG_DIR" || exit 1
broker_fill_ledger REPO ISSUE || exit 1
broker_fill_var STATE_DIR state_dir
broker_fill_var ROTATE rotate_context_tokens
{ [ -n "$REPO" ] && [ -n "$ISSUE" ] && [ "$ISSUE" != 0 ]; } || { echo "broker-heartbeat: need --repo and --issue (or a resource-broker.yml with repo and a real ledger_issue)" >&2; exit 2; }

command -v gh >/dev/null || { echo "gh not found" >&2; exit 1; }

MONSTER_ROTATION=0
if [ -n "$STATE_DIR" ]; then
  monster_rotation_status "$STATE_DIR" "$STATUS" "$ROTATE" "$TRANSCRIPT"
  STATUS="$MONSTER_STATUS"
fi

NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)
TMP=$(mktemp)
trap 'rm -f "$TMP"' EXIT

LINE="last: $NOW — status: $STATUS"
attempt=0
while :; do
  attempt=$((attempt + 1))
  # The status travels through the environment, not `awk -v`, so a backslash in it is never interpreted.
  "$FLEET_GH" issue view "$ISSUE" -R "$REPO" --json body --jq .body | BROKER_LINE="$LINE" awk '
    /<!-- broker-heartbeat -->/  { print; print ENVIRON["BROKER_LINE"]; skip=1; next }
    /<!-- \/broker-heartbeat -->/ { skip=0 }
    skip != 1 { print }
  ' > "$TMP"

  # Refuse to wipe the body unless exactly one open/close marker pair survived the rewrite: zero means
  # the markers were missing, more than one means the body is already malformed; either way
  # auto-editing would make it worse.
  OPEN_COUNT=$(grep -c "<!-- broker-heartbeat -->" "$TMP" || true)
  CLOSE_COUNT=$(grep -c "<!-- /broker-heartbeat -->" "$TMP" || true)
  # A fleet status issue is shared, and a broker's first heartbeat on it finds no block yet: append one
  # (never wrap or replace anything already there).
  if [ -n "$BROKER_FLEET" ] && [ "$OPEN_COUNT" = 0 ] && [ "$CLOSE_COUNT" = 0 ]; then
    { [ ! -s "$TMP" ] || [ -z "$(tail -n 1 "$TMP")" ] || echo; printf '<!-- broker-heartbeat -->\n%s\n<!-- /broker-heartbeat -->\n' "$LINE"; } >>"$TMP"
    OPEN_COUNT=1 CLOSE_COUNT=1
  fi
  if [ "$OPEN_COUNT" != 1 ] || [ "$CLOSE_COUNT" != 1 ]; then
    echo "ERROR: expected exactly one <!-- broker-heartbeat --> and one <!-- /broker-heartbeat --> marker in issue #$ISSUE body, found $OPEN_COUNT open / $CLOSE_COUNT close — not editing" >&2
    exit 1
  fi

  "$FLEET_GH" issue edit "$ISSUE" -R "$REPO" --body-file "$TMP" >/dev/null
  # Read back: another writer's read-modify-write of the same body can land after ours and drop the line.
  # Capture, then match: grep -q at the end of a pipe exits at the first match, and under pipefail the
  # writer's SIGPIPE would turn a found line into a failed read (SC2337).
  if READ_BACK="$("$FLEET_GH" issue view "$ISSUE" -R "$REPO" --json body --jq .body)" &&
    grep -Fxq -- "$LINE" <<<"${READ_BACK//$'\r'/}"; then break; fi
  [ "$attempt" -lt 3 ] || { echo "ERROR: heartbeat did not stick on $REPO#$ISSUE after $attempt attempts (a concurrent edit kept overwriting it)" >&2; exit 1; }
  echo "heartbeat: lost to a concurrent edit of $REPO#$ISSUE, retrying" >&2
  sleep "${BROKER_HEARTBEAT_RETRY_SECS:-2}"
done
[ -z "$STATE_DIR" ] || monster_heartbeat_mark "$STATE_DIR" # broker-tick.sh writes the next one only when due
echo "heartbeat: $NOW ($STATUS)"
if [ "$MONSTER_ROTATION" = 1 ]; then
  echo "ROTATION_REQUESTED broker ($STATUS) with nothing active: post the session-end digest and stop; the fleet supervisor relaunches the session"
fi
