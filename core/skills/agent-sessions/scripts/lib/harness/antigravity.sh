# shellcheck shell=bash
# Harness adapter: Google Antigravity CLI, agy (engsys#287). Sourced by launch-agent-sessions.sh after
# lib/session-env.sh; the interface is described in SKILL.md § Harness adapters.

harness_bin() { printf 'agy'; }

# Interactive sessions only: no monster, broker, supervised or security-tier line, and no trust key or merge
# config. Its lines get the fleet's Claude config dir like any other line (claude_config_dir), as they always have.
# remote_control: per-session --remote-control naming (#283) and the opt-in host daemon (harness_prelaunch).
harness_capabilities() { printf 'claude_config_dir remote_control inbox_hook'; }

# Claude-style roster flags → shell-escaped agy flags. When a 2nd argument (<session-name>) is supplied and
# --remote-control (or AGY_REMOTE_CONTROL=1) is active, appends `--remote-control-name <session-name>` unless
# `--remote-control-name` was already passed explicitly (#283). Fails on the security model rather than map it.
# Models (engsys#486), from antigravity-models.conf beside this file:
# - A tier alias (opus, pro, sonnet, fable, haiku, flash, and a claude-* id with no effort level) becomes that tier's
#   agy id. A claude-* id that ends in an effort level is an agy Claude id and passes as written.
# - agy ids end in their effort (gemini-4-neon-high) and agy refuses one beside a different --effort. For an id of a
#   family on a `levels` line, --effort replaces the level (max becomes xhigh where the family has xhigh) and is
#   not passed on; a level the family lacks leaves the id as it was, with a warning. A bare family name takes the
#   level the same way.
# - Any other id that ends in a level is passed as written, its --effort dropped with a warning. An id with no
#   level keeps --effort as given, after the other flags. With no --model, agy runs the map's default family, so
#   --effort max becomes xhigh when that family has xhigh and no max.
harness_translate_flags() { # harness_translate_flags <claude-style flags> <session name>
  local raw="$1" session_name="${2:-}" out=() tok q=() has_rc=0 has_rc_name=0
  local models_file effort="" effort_used=0 prev="" tier id want fam lvls
  local map_read=0 map_tiers="" map_levels="" map_default="" model_named=0 m_line m_parts m_fam m_lv
  models_file="$(dirname "${BASH_SOURCE[0]}")/antigravity-models.conf"
  if [ -f "$models_file" ]; then
    map_read=1
    while IFS= read -r m_line || [ -n "$m_line" ]; do
      m_line="${m_line%%#*}"
      m_line="${m_line//$'\r'/}"
      case "$m_line" in *[!A-Za-z0-9._[:space:]-]*)
        echo "error: $models_file: a name has a character outside A-Z a-z 0-9 . _ -: $m_line" >&2; return 1 ;;
      esac
      # shellcheck disable=SC2206 # the line holds only name characters and white space, so nothing globs
      m_parts=($m_line)
      [ "${#m_parts[@]}" -gt 0 ] || continue
      if [ "${m_parts[0]}" = default ]; then
        [ "${#m_parts[@]}" -eq 2 ] || { echo "error: $models_file: bad default line: $m_line" >&2; return 1; }
        map_default="${m_parts[1]}"
      elif [ "${m_parts[0]}" = levels ]; then
        [ "${#m_parts[@]}" -ge 3 ] || { echo "error: $models_file: bad levels line: $m_line" >&2; return 1; }
        map_levels+="${m_parts[*]:1}"$'\n'
      else
        [ "${#m_parts[@]}" -eq 2 ] || { echo "error: $models_file: bad line: $m_line" >&2; return 1; }
        map_tiers+="${m_parts[0]} ${m_parts[1]}"$'\n'
      fi
    done <"$models_file"
  fi
  set -f
  # shellcheck disable=SC2086
  set -- $raw
  set +f
  for tok in "$@"; do
    [ "$prev" != --effort ] || effort="$tok"
    prev="$tok"
  done
  while [ $# -gt 0 ]; do
    tok="$1"; shift
    case "$tok" in
      --dangerously-skip-permissions)
        out+=(--dangerously-skip-permissions) ;;
      --remote-control)
        out+=(--remote-control); has_rc=1 ;;
      --remote-control-name)
        has_rc_name=1
        if [ $# -gt 0 ]; then out+=(--remote-control-name "$1"); shift; fi ;;
      --remote-control-name=*)
        has_rc_name=1
        out+=("$tok") ;;
      --permission-mode)
        if [ "${1:-}" = "bypassPermissions" ]; then out+=(--dangerously-skip-permissions); fi
        [ $# -eq 0 ] || shift ;;
      --effort)
        [ $# -eq 0 ] || shift ;;
      --model)
        if [ $# -gt 0 ]; then
          if is_security_model "$1"; then
            echo "error: Antigravity cannot run the security model ($1); refusing to map it to another model" >&2
            return 1
          fi
          tier="" id=""
          case "$1" in
            opus | pro) tier=judgement ;;
            sonnet) tier=execution ;;
            fable) tier=escalation ;;
            haiku | flash) tier=fast ;;
            claude-*-none | claude-*-low | claude-*-medium | claude-*-high | claude-*-xhigh | claude-*-max) id="$1" ;;
            claude-*sonnet*) tier=execution ;;
            claude-*fable*) tier=escalation ;;
            claude-*haiku*) tier=fast ;;
            claude-*) tier=judgement ;;
            inherit) ;;
            *) id="$1" ;;
          esac
          if [ -n "$tier" ]; then
            [ "$map_read" = 1 ] || { echo "error: Antigravity model map not found: $models_file" >&2; return 1; }
            while read -r m_fam m_lv; do
              if [ "$m_fam" = "$tier" ]; then id="$m_lv"; break; fi
            done <<<"$map_tiers"
            [ -n "$id" ] || { echo "error: $models_file names no model for the $tier tier" >&2; return 1; }
          fi
          if [ -n "$id" ] && [ -n "$effort" ]; then
            fam="" lvls=""
            while read -r m_fam m_lv; do
              [ -n "$m_fam" ] || continue
              if [ "$id" = "$m_fam" ]; then fam="$m_fam" lvls="$m_lv"; break; fi
              case "$id" in "$m_fam"-*)
                case " $m_lv " in *" ${id#"$m_fam"-} "*) fam="$m_fam" lvls="$m_lv"; break ;; esac ;;
              esac
            done <<<"$map_levels"
            if [ -n "$fam" ]; then
              want="$effort"
              if [ "$want" = max ]; then
                case " $lvls " in *" max "*) ;; *" xhigh "*) want=xhigh ;; esac
              fi
              case " $lvls " in
                *" $want "*) id="$fam-$want" ;;
                *) echo "warning: agy lists no '$effort' effort for $fam (it has: $lvls); launching $id as written" >&2 ;;
              esac
              effort_used=1
            else
              case "$id" in *-none | *-low | *-medium | *-high | *-xhigh | *-max)
                [ "${id##*-}" = "$effort" ] ||
                  echo "warning: $id carries its own effort level; --effort $effort is dropped (agy refuses both)" >&2
                effort_used=1 ;;
              esac
            fi
          fi
          [ -z "$id" ] || { out+=(--model "$id"); model_named=1; }
          shift
        fi ;;
      # ~ is spliced as a literal prefix, never by pattern substitution (an & in HOME, bash 5.2+)
      --*=~ | --*=~/*)
        out+=("${tok%%=\~*}=$HOME${tok#*=\~}") ;;
      \~ | \~/*)
        out+=("$HOME${tok#\~}") ;;
      *)
        out+=("$tok") ;;
    esac
  done
  if [ -n "$effort" ] && [ "$effort_used" = 0 ]; then
    # No --model: agy runs its default family (the map's default line), which may have no max level.
    if [ "$model_named" = 0 ] && [ "$effort" = max ] && [ -n "$map_default" ]; then
      while read -r m_fam m_lv; do
        if [ "$m_fam" = "$map_default" ]; then
          case " $m_lv " in *" max "*) ;; *" xhigh "*) effort=xhigh ;; esac
          break
        fi
      done <<<"$map_levels"
    fi
    out+=(--effort "$effort")
  fi
  if [ "${AGY_REMOTE_CONTROL:-0}" = 1 ] && [ "$has_rc" = 0 ]; then
    out+=(--remote-control); has_rc=1
  fi
  if [ "$has_rc" = 1 ] && [ "$has_rc_name" = 0 ] && [ -n "$session_name" ]; then
    out+=(--remote-control-name "$session_name")
  fi
  if [ "${#out[@]}" -gt 0 ]; then
    local item
    for item in "${out[@]}"; do
      q+=("$(printf '%q' "$item")")
    done
    printf '%s' "${q[*]}"
  fi
}

# No positional workdir (#279): the launch line has already cd'd there.
harness_run_cmd() { # harness_run_cmd <name> <prompt> <translated flags>
  local cmdline="agy"
  [ -z "$2" ] || cmdline+=" -i $(printf %q "$2")"
  [ -z "$3" ] || cmdline+=" $3"
  printf '%s' "$cmdline"
}

# Per-session `--remote-control --remote-control-name <name>` is self-contained per tmux TUI process (#283). The
# standalone host background daemon (`agy remote-control start`, which serves saved
# `~/.gemini/antigravity-cli/conversations/*.pb` files from disk in a separate headless process) is strictly opt-in
# via AGY_REMOTE_CONTROL_AUTOSTART=1 and defaults to off (0) so it does not compete with or cold-load `.pb` files
# away from live tmux sessions. Reads the launcher's SESSIONS and NAMESPACE.
harness_prelaunch() {
  [ "${AGY_REMOTE_CONTROL_AUTOSTART:-0}" = 1 ] || return 0
  local agy_needs_rc=0 spec agy_rc_name agy_rc_status
  if [ "${AGY_REMOTE_CONTROL:-0}" = 1 ]; then
    agy_needs_rc=1
  else
    for spec in "${SESSIONS[@]}"; do
      case "$spec" in *--remote-control*) agy_needs_rc=1; break ;; esac
    done
  fi
  [ "$agy_needs_rc" = 1 ] || return 0
  # The status is captured first: the launcher runs this under pipefail, where grep -q at the end of a pipe can fail on the
  # writer's SIGPIPE after its match and start a second daemon (SC2337, engsys#385).
  agy_rc_status="$(agy remote-control status 2>/dev/null)" || agy_rc_status=""
  if ! grep -Eqi 'Daemon status:[[:space:]]*(running|active)' <<<"$agy_rc_status"; then
    agy_rc_name="${FLEET_ID:-$NAMESPACE}-$(hostname -s 2>/dev/null || echo host)"
    if agy remote-control start --name "$agy_rc_name" >/dev/null 2>&1; then
      echo "started Antigravity remote-control daemon: $agy_rc_name"
    else
      echo "warning: agy remote-control start failed (sessions start anyway)" >&2
    fi
  fi
  return 0
}
