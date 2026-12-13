#!/usr/bin/env bash
# mm-act.sh — every mutating act of a monster, fenced by its baton (engsys#62). Wraps
# <engsys-root>/lib/lease/baton.mjs: it fences (assertHeld with 60 s left + the local deadline + the
# post-takeover wait), re-checks that under 30 s passed since the fence started, then sends with a
# 30 s timeout. A refused fence sends nothing. MUTATING: deliberately not auto-approved.
#
# Usage: mm-act.sh merge --repo owner/name --state-dir DIR --pr N --sha <validated head> --method merge|squash|rebase
#                       [--gate <gate id> --requester <login>]   (required for a PR the spec or ruleset gate holds)
#        mm-act.sh guard --repo owner/name --state-dir DIR -- gh <args…>
#        mm-act.sh guard --repo owner/name --state-dir DIR -- <engsys-root>/skills/merge-monster/scripts/gate-request.sh <args…>
#        mm-act.sh guard --repo owner/name --state-dir DIR -- fleet msg send --to <fleet>:<session> [--re owner/repo#n] --body-file -|<tmp/ file>
#          (a nudge's address is routed first, read-only and unfenced: <engsys-root>/fleet/msg.mjs route <address>;
#          only exit 0 "other fleet" sends here, exit 3 is a SendMessage. The body comes from stdin or a file
#          under the session's tmp/ — the launch directory's, ENGSYS_SESSION_ROOT — nothing else: engsys#78, #108;
#          a heredoc on it needs a quoted delimiter, <<'EOF': engsys#106)
#        mm-act.sh guard --repo owner/name --state-dir DIR --pr N -- git -C <wt> push --force-with-lease origin HEAD:refs/heads/<PR head branch>
#        mm-act.sh guard --repo owner/name --state-dir DIR --new-branch -- git -C <wt> push origin HEAD:refs/heads/<agent/… new branch>
#   [--role maintain]  Maintenance Monster's acts (mnt-act.sh passes it); default merge
#   merge   PUT /pulls/{n}/merge with sha=<validated head>; never retried (exit 3 = unknown: re-snapshot).
#           Before the fence it runs a fresh mm-preflight.sh for the PR and refuses (exit 1, nothing sent) when
#           preflight does not exit 0, when the head preflight read is not --sha, when specGate.mergeBy is
#           "operator" (always: the operator merges that PR by hand), or when specGate or rulesetGate is gated
#           and gate-check does not exit 0 for --gate, --requester, kind merge and the target <repo>#N@<sha>.
#           The target and the kind are built here, never taken from the caller, and the operator source is
#           the issue contract's (the default branch's config and the host files, never the working
#           directory's). A --gate given for a PR no gate holds must exit 0 too (engsys#369). A ruleset gate
#           preflight could not read (rulesetGate.unreadable) is refused too: whether it holds the PR is unknown.
#           The environment is host-level and trusted the way a flag is, for example: ENGSYS_MM_CONFIG and CLAUDE_CONFIG_DIR
#           choose merge configs (and with them the operator source; a merge config's operators win over
#           .claude/engsys-operators.yml, as the spec's CT-IG-18 says), FLEET_GH chooses the gh binary every read
#           goes through. So ENGSYS_MM_CONFIG naming an outsider as an operator lets that outsider's approval
#           open a gated PR: a known residual. This stops a session that misreads the skill, not one that sets
#           its own environment; the boundary for that is a separate GitHub identity (engsys#220). The PUT pins the head only: the base, or an
#           approval, can still change in the seconds between these checks and the send.
#   guard   gh mutations (pr ready, labels, comments, close, api) and gate requests; never `gh pr merge`
#           or --admin; a git push only in the two shapes above (checked against the PR / origin, run with
#           hooks off). Its command's stdout passes through; a JSON status line goes to stderr.
# Exit: merge 0 merged | 1 refused | 3 unknown/error; guard = the command's exit, or 1/3/5 when the
# fence refused (nothing ran).
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
lib="$here/../../../lib/lease/baton.mjs"
command -v node >/dev/null || { echo "mm-act: node not found" >&2; exit 3; }
[ -f "$lib" ] || { echo "mm-act: $lib not found (engsys core lib/ missing from this install)" >&2; exit 3; }
op="${1:-}"
case "$op" in
  merge | guard) shift ;;
  *) echo "usage: mm-act.sh merge|guard --repo owner/name --state-dir DIR …" >&2; exit 2 ;;
esac
role=merge args=()
while [ $# -gt 0 ]; do
  case "$1" in
    --role) role="${2:?--role needs a value}"; shift 2 ;;
    --) break ;;
    *) args+=("$1"); shift ;;
  esac
done

# merge: the gates (engsys#369). Everything here only reads; nothing slow may sit between the fence and the send, so it runs
# before baton.mjs fences. --gate and --requester are this script's own flags and are not passed on.
if [ "$op" = merge ]; then
  m_repo="" m_pr="" m_sha="" m_gate="" m_req="" fwd=() i=0
  while [ "$i" -lt "${#args[@]}" ]; do
    a="${args[$i]}" v="${args[$((i + 1))]-}"
    case "$a" in
      --gate) m_gate="$v"; i=$((i + 2)); continue ;;
      --requester) m_req="$v"; i=$((i + 2)); continue ;;
      --repo) m_repo="$v" ;;
      --pr) m_pr="$v" ;;
      --sha) m_sha="$v" ;;
    esac
    fwd+=("$a"); i=$((i + 1))
  done
  args=(${fwd[@]+"${fwd[@]}"})
  [[ $m_repo =~ ^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$ ]] || { echo "mm-act: merge needs --repo owner/name" >&2; exit 2; }
  [[ $m_pr =~ ^[1-9][0-9]{0,9}$ ]] || { echo "mm-act: merge needs --pr N" >&2; exit 2; }
  [[ $m_sha =~ ^[0-9a-f]{40}$ ]] || { echo "mm-act: merge needs --sha <the validated 40-hex head sha>" >&2; exit 2; }
  command -v jq >/dev/null || { echo "mm-act: jq not found" >&2; exit 3; }
  # refuse <code> <reason> [extra JSON object]: one JSON line on stdout, as baton.mjs prints its results; nothing was sent
  refuse() {
    local x="${3:-}"; [ -n "$x" ] || x='{}'
    jq -n -c --arg c "$1" --arg r "$2" --argjson pr "$m_pr" --arg sha "$m_sha" --argjson x "$x" \
      '{merged: false, sent: false, code: $c, pr: $pr, sha: $sha, reason: $r} + $x'
    exit 1
  }
  pf_err="$(mktemp)"
  pf_rc=0; pf_out="$(bash "$here/mm-preflight.sh" --repo "$m_repo" --pr "$m_pr" 2>"$pf_err")" || pf_rc=$?
  pf_why="$(grep -v '^mm-preflight: warning:' "$pf_err" | head -c 400 || true)"; rm -f "$pf_err"
  [ "$pf_rc" -eq 0 ] || refuse preflight_failed "mm-preflight.sh exited $pf_rc: $pf_why" "$(jq -n -c --argjson e "$pf_rc" '{preflightExit: $e}')"
  # the gate fields must be there and be what preflight writes: anything else is not a snapshot this script can judge
  jq -e '(.headRefOid | type == "string") and (.specGate.gated | type == "boolean") and (.rulesetGate.gated | type == "boolean")
    and (if .specGate.gated then (.specGate.mergeBy == "gate" or .specGate.mergeBy == "operator") else true end)' <<<"$pf_out" >/dev/null 2>&1 \
    || refuse preflight_unreadable "the preflight snapshot has no headRefOid, specGate or rulesetGate this script can read"
  pf_head="$(jq -r '.headRefOid' <<<"$pf_out")"
  [ "$pf_head" = "$m_sha" ] || refuse head_moved "the PR head is $pf_head, not --sha $m_sha: validate the new head (a gated PR needs a gate request for it)"
  [ "$(jq -r '.specGate.mergeBy // ""' <<<"$pf_out")" != operator ] \
    || refuse merge_by_operator "the PR's author is an operator (specGate.mergeBy: operator): the operator merges it by hand, never Merge Monster"
  # preflight never fails on unreadable rulesets (it infers nothing); a merge cannot know whether a ruleset holds the PR, so it waits
  if [ "$(jq -r '.rulesetGate.unreadable // empty | tostring' <<<"$pf_out")" != "" ]; then
    refuse ruleset_unreadable "the base branch's rulesets could not be read, so whether a ruleset gate holds the PR is unknown: $(jq -r '.rulesetGate.unreadable | tostring' <<<"$pf_out" | head -c 300)"
  fi
  gated="$(jq -r '[if .specGate.gated then "specGate" else empty end, if .rulesetGate.gated then "rulesetGate" else empty end] | join(",")' <<<"$pf_out")"
  if [ -n "$gated" ] || [ -n "$m_gate" ]; then
    { [ -n "$m_gate" ] && [ -n "$m_req" ]; } \
      || refuse gate_required "the PR is held by $gated: pass --gate <id> --requester <login> of its merge gate request" "$(jq -n -c --arg g "$gated" '{gated: $g}')"
    # shellcheck disable=SC2016 # the JavaScript is literal; its arguments come as argv
    MM_GATE_JS='
import { pathToFileURL } from "node:url";
const load = (f) => import(pathToFileURL(`${process.env.MM_LIB}/${f}`).href);
const [repo, pr, gate, requester, target] = process.argv.slice(1);
const out = (v) => { process.stdout.write(`${JSON.stringify(v)}\n`); process.exit(v.exit === 0 ? 0 : v.exit || 1); };
let ic, gc;
try { ic = await load("issue-contract.mjs"); gc = await load("gate-check.mjs"); } catch (e) { out({ status: "error", exit: 1, reason: `gate-check could not be loaded: ${e?.message ?? e}` }); }
const api = gc.ghApiClient({ gh: ic.ghRunner({ bin: ic.resolveGh(process.env), env: process.env }) });
// who counts as an operator: the issue contract source (the default branch copy and the host files), never the cwd or a flag
const cfg = await ic.loadOperatorConfig({ repo, env: process.env, api });
if (cfg.status !== "ok") out({ status: "error", exit: 1, reason: `operator_source_unreadable: ${cfg.detail ?? ""}` });
out(await gc.checkGate(api, { repo, pr, gate, requester, target, kind: "merge", operatorsTeam: cfg.operatorsTeam || undefined, operators: cfg.operators }));
'
    gc_rc=0
    gc_out="$(MM_LIB="$here/../../../lib" env -u NODE_OPTIONS node --input-type=module -e "$MM_GATE_JS" -- \
      "$m_repo" "$m_pr" "$m_gate" "$m_req" "$m_repo#$m_pr@$m_sha")" || gc_rc=$?
    if [ "$gc_rc" -ne 0 ]; then
      # gate-check's verdict is one JSON line; anything else (a crash, a warning) is still a refusal, never a jq exit under set -e
      gc_json="$(jq -c '{status, reason: (.reason // .message), stale}' <<<"$gc_out" 2>/dev/null | tail -n 1 || true)"
      refuse gate_not_approved "gate-check gave exit $gc_rc for gate $m_gate on $m_repo#$m_pr@$m_sha${gated:+ (held by $gated)}" \
        "$(jq -n -c --argjson e "$gc_rc" --argjson g "${gc_json:-null}" '{gateExit: $e, gate: $g}')"
    fi
  fi
fi
exec env -u NODE_OPTIONS node "$lib" "$op" --role "$role" ${args[@]+"${args[@]}"} "$@"
