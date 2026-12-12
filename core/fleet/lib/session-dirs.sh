# shellcheck shell=bash
# session-dirs.sh — which roster sessions use the fleet's Claude config dir, and (with
# FLEET_CLAUDE_CONFIG_DIR_PER_SESSION=on, engsys#205) where each one's own dir is. Sourced by launch.sh,
# verify.sh, sync.sh and config-dir.sh after fleet-env.sh. The classification (interactive, Claude-only, security
# lane, supervised) used to live in launch.sh; it reads the rendered roster in $FLEET_STATE/roster and the host
# roles (fleet_host_init), so call fleet_roster_prepare first when you did not render the roster yourself.
#
# One Claude login per session. Claude Code keeps one refresh token per config dir (the Keychain item is named
# from the dir), rotating on every refresh. Several long-lived processes on one dir race it at the access
# token's expiry (about every 8 hours); the loser persists an emptied credential over the winner's
# (anthropics/claude-code#88583), and every session on the dir shows "Login expired". With the setting on, each
# session that uses the fleet's dir gets its own, <FLEET_CLAUDE_CONFIG_DIR>.sessions/<session name>, so no two
# long-lived processes share a credential, and a lost login costs one session, not all of them.

# fleet_roster_prepare → renders the roster and loads the host roles (idempotent), so the classifiers below work.
fleet_roster_prepare() {
  [ -f "$FLEET_REPO/fleet/roster.tmpl" ] || fleet_die "$FLEET_REPO/fleet/roster.tmpl not found"
  mkdir -p "$FLEET_STATE"
  fleet_render "$FLEET_REPO/fleet/roster.tmpl" "$FLEET_STATE/roster"
  fleet_host_init
}

ROSTER_LINE_RE='^[A-Za-z0-9][A-Za-z0-9._-]*\|'
roster_field() { # roster_field <name> <n> → field n of <name>'s rendered roster line
  awk -F'|' -v n="$1" -v k="$2" '$1 == n { print $k; exit }' "$FLEET_STATE/roster"
}
roster_default_env() { sed -n 's/^ENV_FILE=//p' "$FLEET_STATE/roster" | tail -n 1 | sed -e 's/[[:space:]][[:space:]]*#.*$//' -e 's/[[:space:]]*$//'; }
roster_model_header() { sed -n 's/^MODEL=//p' "$FLEET_STATE/roster" | tail -n 1 | sed -e 's/[[:space:]][[:space:]]*#.*$//' -e 's/[[:space:]]*$//'; }
norm_words() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | tr '_ ' '--'; }
# A security-tier line, as the launcher reads it (lib/session-env.sh is_security_line, sourced by launch-agent-sessions.sh): its env file
# (5th field, else the roster's ENV_FILE) is named security or nyx in any case, or any --model in its flags
# (or the roster's MODEL=) names Claude Opus 4.8.
is_security_session() { # is_security_session <name>
  local envf flags b tok prev="" m
  envf="$(roster_field "$1" 5)"; [ -n "$envf" ] || envf="$(roster_default_env)"
  b="${envf##*/}"; b="${b%.*}"; b="$(printf '%s' "$b" | tr '[:upper:]' '[:lower:]' | tr -d "\"' ")"
  case "$b" in security | nyx) return 0 ;; esac
  flags="$(roster_model_header) $(roster_field "$1" 4)"
  set -f
  # shellcheck disable=SC2086
  for tok in $flags; do
    m=""; [ "$prev" = --model ] && m="$tok"; case "$tok" in --model=*) m="${tok#--model=}" ;; esac
    if [ -n "$m" ]; then
      m="$(printf '%s' "$m" | tr '[:upper:]' '[:lower:]' | tr -d "\"'")"
      case "$m" in claude-opus-4-8* | claude-opus-4.8* | security) set +f; return 0 ;; esac
    fi
    prev="$tok"
  done
  set +f
  return 1
}
# Supervised (and security-lane) sessions: merge, maintain, broker, any monster, any ledger-bearing
# session, any prompt that names a monster (with the launcher's tolerance for case, `_` and spaces), and
# any security-tier line. They run on Claude only.
claude_only() { # claude_only <name> → 0 when <name> is a supervised or security-lane session
  case "$(fleet_host_kind_of "$1")" in merge | maintain | broker | monster) return 0 ;; esac
  grep -Fxq -- "$1" <<<"$(fleet_ledger_sessions)" && return 0   # a here-string, never a pipe into grep -q (SC2337)
  case "$(norm_words "$(roster_field "$1" 3)")" in *merge-monster* | *maintenance-monster* | *resource-broker*) return 0 ;; esac
  is_security_session "$1"
}
# Positively interactive: a roster line this host classifies as interactive and that is none of the above.
# Anything else (an unknown or unclassified name) is treated as supervised: it fails toward the fleet dir.
is_interactive() { [ "$(fleet_host_kind_of "$1")" = interactive ] && ! claude_only "$1"; }
# Which sessions get CLAUDE_CONFIG_DIR=<fleet dir>: every one (scope all), or every non-interactive one.
uses_fleet_config_dir() { # uses_fleet_config_dir <name>
  [ -n "${FLEET_CLAUDE_CONFIG_DIR:-}" ] || return 1
  [ "${FLEET_CLAUDE_CONFIG_DIR_SCOPE:-all}" = supervised ] || return 0
  ! is_interactive "$1"
}
roster_names() { grep -E "$ROSTER_LINE_RE" "$FLEET_STATE/roster" | cut -d'|' -f1; }

# fleet_session_config_dir <name> → the session's own config dir, <base>.sessions/<name>; rc 1 (and nothing) when
# per-session mode is off or the name is not a plain roster name. A name with a slash, a leading dot or ".." can
# not leave the base, whatever the roster says.
fleet_session_config_dir() {
  [ "${FLEET_CLAUDE_CONFIG_DIR_PER_SESSION:-off}" = on ] && [ -n "${FLEET_CLAUDE_CONFIG_DIR:-}" ] || return 1
  case "$1" in '' | .* | */* | *..* | *[!A-Za-z0-9._-]*) return 1 ;; esac
  printf '%s.sessions/%s' "${FLEET_CLAUDE_CONFIG_DIR%/}" "$1"
}
# fleet_session_dir_names [--include-excluded] → the roster sessions on this host that get their own dir, one per line
# (per-session mode). A session this host excludes (ROLES / ROSTER_EXCLUDE / registry) is left out, unless
# --include-excluded: `fleet launch <name> --force-excluded` still needs its dir, its init and its verify.
fleet_session_dir_names() {
  [ "${FLEET_CLAUDE_CONFIG_DIR_PER_SESSION:-off}" = on ] || return 0
  local n
  while IFS= read -r n; do
    [ -n "$n" ] || continue
    [ "${1:-}" = --include-excluded ] || ! fleet_host_excluded "$n" >/dev/null || continue
    uses_fleet_config_dir "$n" || continue
    fleet_session_config_dir "$n" >/dev/null || { echo "fleet: WARNING session '$n' has a name that can't be a config dir name; skipped" >&2; continue; }
    printf '%s\n' "$n"
  done < <(roster_names)
}

# fleet_session_dirs_missing → the per-session-mode sessions whose own config dir does not exist yet, one per line
# (engsys#212: the flag was turned on before `fleet config-dir init` ran).
fleet_session_dirs_missing() {
  local n
  while IFS= read -r n; do
    [ -z "$n" ] || [ -d "$(fleet_session_config_dir "$n")" ] || printf '%s\n' "$n"
  done < <(fleet_session_dir_names)
}
# fleet_config_dir_fix [<session>] → the adoption steps in one line (engsys#212). A dir that is missing never
# appears by itself; the login and the workspace trust are one-time and need the Mac's GUI session, not SSH (the
# login Keychain is not readable there, engsys#210).
fleet_config_dir_fix() {
  if [ "${FLEET_CLAUDE_CONFIG_DIR_PER_SESSION:-off}" = on ]; then
    echo "fleet config-dir init${1:+ --session $1}, then log in once and accept workspace trust once per session ($(fleet_login_cmd "<dir>"): /login, /exit) from a terminal in the Mac's own GUI session, not SSH, then fleet sync, fleet verify, and restart each monster (fleet guide § 6.1)"
  else
    echo "fleet config-dir init, then log in once and accept workspace trust ($(fleet_login_cmd "<dir>"): /login, /exit) from a terminal in the Mac's own GUI session, not SSH, then fleet sync and fleet restart --all (fleet guide § 6.1)"
  fi
}

# fleet_session_alive <name> [<tmux session>] → 0 when a claude process is running in the session's tmux window: a window of that name
# exists (any tmux session, like launch.sh's own check: `-a`) and its pane's foreground command is not a login shell
# (the launcher runs claude from the window's shell, so a shell in the foreground means it exited). Anything
# unreadable (no tmux server, no window) is "not running": the caller then asks the CLI, which is safe only because
# nothing else holds that credential. Used by verify.sh and restart.sh to keep periodic work off a live session's
# credential (engsys#223).
fleet_session_alive() {
  local out
  # NOTE: the shell-name pattern below now decides whether a LIVE credential gets a claude process started on it (verify's
  # CLI fallback): a pane whose foreground command matches it reads as "exited". Only login shells belong here; a name that
  # a running claude can show (a wrapper script's bash or sh) would make verify start a short-lived claude on its login,
  # which can rotate the refresh token out from under it (anthropics/claude-code#88583).
  # The window name is matched exactly, and the session is live if ANY pane of ANY window of that name has a non-shell
  # foreground command: an unrelated same-named window sitting at a shell must not hide a live one.
  # The separator is a printable `|` with the command first, never a TAB (engsys#250): without a UTF-8 locale (launchd sets
  # only PATH) tmux prints a TAB in format output as `_`, so no window ever matched and every live session read as exited.
  # A command name has no `|`; everything after the first one is the window name, whatever it contains.
  # (No early `exit` in the awk: it would SIGPIPE tmux and fail the pipeline under pipefail.)
  if [ -n "${2:-}" ]; then   # scoped to one tmux session: what `fleet restart` acts on
    out="$(tmux list-panes -t "$2:$1" -F '#{pane_current_command}' 2>/dev/null | awk '$0 != "" && $0 !~ /^-?(zsh|bash|sh|fish)$/ { l = 1 } END { if (l) print "live" }')" || return 1
  else
    out="$(tmux list-panes -a -F '#{pane_current_command}|#{window_name}' 2>/dev/null | awk -v n="$1" '{ i = index($0, "|"); c = substr($0, 1, i - 1) } i && substr($0, i + 1) == n && c != "" && c !~ /^-?(zsh|bash|sh|fish)$/ { l = 1 } END { if (l) print "live" }')" || return 1
  fi
  [ -n "$out" ]
}
# fleet_live_sessions → the roster sessions (this host's roster) that are running, one per line.
fleet_live_sessions() {
  local n
  while IFS= read -r n; do
    [ -z "$n" ] || ! fleet_session_alive "$n" || printf '%s\n' "$n"
  done < <(roster_names)
}

# The sessions whose own dir `fleet sync` left behind because they were running (engsys#253): a second claude on a live
# session's login can rotate its refresh token out from under it (anthropics/claude-code#88583). One name per line in
# $FLEET_STATE/sync-deferred; the dir is synced when the session is down: by `fleet launch` before it starts the session,
# and by the supervisor's `fleet verify --auto-sync --session` before it judges the dir.
fleet_sync_deferred() { # fleet_sync_deferred <name> → 0 when <name>'s dir is waiting for a sync
  grep -Fxq -- "$1" "$FLEET_STATE/sync-deferred" 2>/dev/null
}
# A full sync, a launch's `sync.sh --session` and the supervisor's can each edit the list, so the read-modify-write runs
# under a mkdir lock (atomic). The edit takes milliseconds: a lock held for 10 s belongs to a holder that died, and is taken over.
fleet_sync_deferred_set() { # fleet_sync_deferred_set add|drop <name>
  local f="$FLEET_STATE/sync-deferred" l="$FLEET_STATE/locks/sync-deferred.lock" t i=0 rc=0
  # a drop goes on while there is a since record, even with the list gone (an operator deleted it, engsys#260): a since
  # record left behind would date the session's next deferral from the old one, and its 24h alert would fire at once
  [ "$1" = add ] || [ -f "$f" ] || [ -e "$f.since/$2" ] || return 0
  [ "$1" != add ] || ! fleet_sync_deferred "$2" || return 0
  mkdir -p "$FLEET_STATE/locks"
  until mkdir "$l" 2>/dev/null; do
    i=$((i + 1)); [ "$i" -lt 100 ] || { rm -rf "$l"; i=0; continue; }
    sleep 0.1
  done
  t="$(mktemp "$f.XXXXXX")" || rc=1
  if [ "$rc" = 0 ]; then
    { grep -Fxv -- "$2" "$f" 2>/dev/null || true; [ "$1" != add ] || printf '%s\n' "$2"; } >"$t"
    if [ -s "$t" ]; then mv "$t" "$f"; else rm -f "$t" "$f"; fi
    # since when (fleet_sync_deferred_alert): kept from the first deferral until the dir is synced
    mkdir -p "$f.since"
    if [ "$1" = add ]; then [ -f "$f.since/$2" ] || date +%s >"$f.since/$2"; else rm -f "$f.since/$2"; fi
  fi
  rmdir "$l" 2>/dev/null || true
  return "$rc"
}
# fleet_sync_deferred_alert [<github url>] → once per tick (supervise.sh): one `fleet notify --level action` per session
# deferred for longer than SYNC_DEFER_ALERT_HOURS (fleet.conf, default 24), latched in sync-deferred.alerted.<name>,
# and resolved once the session is no longer deferred. A deferral never clears by itself while the session runs.
# A deferred ~/.claude (scope supervised, sync-deferred.user-claude) gets its own at once (engsys#302).
# The action level needs a link (--re, an https URL with no markup: notify.mjs drops anything else, engsys#238, #255): the
# caller's status or ledger issue; with none that qualifies it is posted as info. Routing (the host operator's DM for
# action) is notify's.
fleet_sync_deferred_alert() {
  local url="${1:-}" h="${SYNC_DEFER_ALERT_HOURS:-24}" f="$FLEET_STATE/sync-deferred" lf n at now host lvl
  [[ "$h" =~ ^[0-9]+$ ]] || h=24
  now="$(date +%s)" host="$(hostname -s 2>/dev/null || echo this host)"
  for lf in "$f".alerted.*; do
    [ -f "$lf" ] || continue
    n="${lf##*.alerted.}"
    fleet_sync_deferred "$n" && continue
    node "$FLEET_KIT_DIR/notify.mjs" --incident "sync-deferred-$n" --resolve "Resolved: session $n on $host restarted, and its config dir was synced to the pins." >&2 && rm -f "$lf"
  done
  lvl=(--level info)
  local re_ok='^https://[^][:space:]<>|`]+$'
  if [ "${#url}" -le 508 ] && [[ "$url" =~ $re_ok ]]; then lvl=(--level action --re "$url"); fi
  # engsys#302: ~/.claude left behind by an unattended sync while interactive roles ran on it (sync.sh,
  # sync-deferred.user-claude). No restart syncs it, so it is alerted at once, latched in sync-deferred.user-claude.alerted;
  # fleet verify does not hold the monsters for it while its installs match their own release.
  local uf="$f.user-claude"
  if [ -f "$uf" ] && [ ! -f "$uf.alerted" ]; then
    node "$FLEET_KIT_DIR/notify.mjs" "${lvl[@]}" --incident sync-deferred-user-claude "Fleet on $host: ~/.claude, which the interactive roles run on, is behind the pins. The supervisor's fleet sync left it alone because they were running on it (a second claude on their login can log them out), and nothing syncs it by itself. Please run fleet sync. Until then the interactive roles, and the security reviews they dispatch, run on the plugins they had; the monsters are not held for it while those still match their own release (fleet verify)." >&2 \
      && date +%s >"$uf.alerted"
  elif [ ! -f "$uf" ] && [ -f "$uf.alerted" ]; then
    node "$FLEET_KIT_DIR/notify.mjs" --incident sync-deferred-user-claude --resolve "Resolved: ~/.claude on $host was synced to the pins." >&2 && rm -f "$uf.alerted"
  fi
  [ -f "$f" ] || return 0
  while IFS= read -r n; do
    [ -n "$n" ] && [ ! -f "$f.alerted.$n" ] || continue
    at="$(cat "$f.since/$n" 2>/dev/null)" && [[ "$at" =~ ^[0-9]+$ ]] || continue
    [ $((now - at)) -ge $((h * 3600)) ] || continue
    node "$FLEET_KIT_DIR/notify.mjs" "${lvl[@]}" --incident "sync-deferred-$n" "Fleet on $host: session $n has been running on its old plugins for over ${h}h. fleet sync left its config dir behind the pins while it runs (a second claude on its login can log it out), and it is synced when the session restarts. Please restart it when convenient: fleet restart $n (or fleet restart --stale)." >&2 \
      && date +%s >"$f.alerted.$n"
  done <"$f"
}
# fleet_sync_deferred_run <name> → syncs <name>'s own dir when fleet sync deferred it and the session is not running now
# (rc 0 when there was nothing to do too). --no-jobs: the callers can run inside the supervisor's launchd job.
fleet_sync_deferred_run() {
  fleet_sync_deferred "$1" && ! fleet_session_alive "$1" || return 0
  echo "fleet: session $1 is down and fleet sync left its config dir behind while it ran: syncing that dir now" >&2
  bash "$FLEET_KIT_DIR/sync.sh" --instance "$FLEET_REPO" --no-jobs --session "$1" </dev/null >&2
}
