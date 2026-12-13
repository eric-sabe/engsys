#!/usr/bin/env bash
# mm-act.test.sh — `mm-act.sh merge` refuses a PR the spec gate or the ruleset gate holds unless gate-check exits 0 for that gate
# and that head, and always refuses specGate.mergeBy "operator" (engsys#369). Offline.
#
# The script under test is the real mm-act.sh, copied into a kit of this run's own: its mm-preflight.sh is a stub that prints
# $FAKE/pf.json and exits $FAKE/pf.rc (preflight's own rules are tested in mm-preflight.test.sh), its lib/ holds the real libraries
# (gate-check.mjs and issue-contract.mjs run for real), and lib/lease/baton.mjs is a stub that logs the merge it was asked to send.
# With MM_ACT_REAL_BATON set the stub runs the real baton.mjs instead. A fake gh serves gate-check's GitHub reads from
# $FAKE/gh.json. Nothing outside $T is read or written.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
LIB="$(cd "$HERE/../../../lib" && pwd -P)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
pass=0 fail=0
ok() { pass=$((pass + 1)); echo "  ok   $1"; }
bad() { fail=$((fail + 1)); echo "  FAIL $1"; [ -z "${2:-}" ] || printf '%s\n' "$2" | sed 's/^/       /'; }
rc_is() { if [ "$RC" = "$2" ]; then ok "$1"; else bad "$1 (exit $RC, want $2)" "$OUT"; fi; }
has() { case "$OUT" in *"$2"*) ok "$1" ;; *) bad "$1" "$OUT" ;; esac; }
no_put() { if [ -s "$T/baton.log" ]; then bad "$1" "$(cat "$T/baton.log")"; else ok "$1"; fi; }
put_was() { if [ "$(cat "$T/baton.log" 2>/dev/null)" = "$2" ]; then ok "$1"; else bad "$1" "baton got: $(cat "$T/baton.log" 2>/dev/null)"; fi; }

# --- the kit ------------------------------------------------------------------------------------
KIT="$T/kit"; S="$KIT/skills/merge-monster/scripts"
mkdir -p "$S" "$KIT/lib/lease" "$T/bin" "$T/work" "$T/home" "$T/cfg"
cp "$HERE/mm-act.sh" "$S/mm-act.sh"
for f in "$LIB"/*; do [ "$(basename "$f")" = lease ] || ln -s "$f" "$KIT/lib/$(basename "$f")"; done
cat >"$S/mm-preflight.sh" <<'SH'
#!/usr/bin/env bash
echo "$*" >>"$FAKE/preflight.log"
cat "$FAKE/pf.json"
[ ! -f "$FAKE/pf.err" ] || cat "$FAKE/pf.err" >&2
exit "$(cat "$FAKE/pf.rc")"
SH
cat >"$KIT/lib/lease/baton.mjs" <<'JS'
import fs from "node:fs";
const argv = process.argv.slice(2);
if (process.env.MM_ACT_REAL_BATON) {
  const m = await import(process.env.MM_ACT_REAL_BATON);
  process.exitCode = await m.main(argv);
} else {
  fs.appendFileSync(`${process.env.FAKE}/baton.log`, `${argv.join(" ")}\n`);
  process.stdout.write(`${JSON.stringify({ merged: true, sent: true, code: "merged" })}\n`);
}
JS

# The fake gh: `api -i -X GET <path>` answers $FAKE/gh.json's rest[<path>] (a ?per_page=100 suffix ignored), else 404; `api graphql`
# answers the reviewDecision query and the comment edit-history query. Anything else fails loudly. Every call is logged.
cat >"$T/bin/gh.mjs" <<'JS'
import fs from "node:fs";
const argv = process.argv.slice(2);
fs.appendFileSync(`${process.env.FAKE}/gh.log`, `${argv.join(" ")}\n`);
const fx = JSON.parse(fs.readFileSync(`${process.env.FAKE}/gh.json`, "utf8"));
const out = (s) => { fs.writeSync(1, s); };
if (argv[0] === "api" && argv[1] === "-i") {
  const p = argv[argv.length - 1].replace(/[?&]per_page=100$/, "");
  const r = fx.rest[p] ?? { status: 404, json: { message: "Not Found" } };
  out(`HTTP/2.0 ${r.status} X\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(r.json)}`);
  process.exit(r.status >= 400 ? 1 : 0);
}
if (argv[0] === "api" && argv[1] === "graphql") {
  const q = argv.find((a) => a.startsWith("query=")) ?? "";
  if (q.includes("reviewDecision")) { out(JSON.stringify({ data: { repository: { pullRequest: { reviewDecision: fx.reviewDecision ?? null } } } })); process.exit(0); }
  if (q.includes("lastEditedAt")) {
    const data = {};
    for (const m of q.matchAll(/(c\d+):node/g)) data[m[1]] = { lastEditedAt: null };
    out(JSON.stringify({ data })); process.exit(0);
  }
}
fs.writeSync(2, `fake gh: unexpected ${argv.join(" ")}\n`);
process.exit(2);
JS
printf '#!/usr/bin/env bash\nexec node "%s/bin/gh.mjs" "$@"\n' "$T" >"$T/bin/gh"
chmod +x "$T/bin/gh" "$S/mm-preflight.sh"
export PATH="$T/bin:$PATH" FAKE="$T" FLEET_GH="$T/bin/gh" HOME="$T/home" CLAUDE_CONFIG_DIR="$T/cfg"
export ENGSYS_SESSION=acme-mm ENGSYS_SESSION_RUN=r1 ENGSYS_SINGLETON_ROLE=merge   # armed as the launcher arms a merge monster
unset FLEET_ID FEDERATION_FILE GH_TOKEN GITHUB_TOKEN GH_APP_ENV_FILE ENGSYS_MM_CONFIG FLEET_CLAUDE_CONFIG_DIR ENGSYS_CONFIG_DIR_SESSIONS MM_ACT_REAL_BATON

HEAD="$(printf 'c%.0s' $(seq 40))"   # the PR's head now
OLD="$(printf 'b%.0s' $(seq 40))"    # its head before the last push

# pf <specGate JSON> [rulesetGate JSON] [head] [exit]: what the stub preflight prints and its exit
pf() {
  local rg="${2:-}"; [ -n "$rg" ] || rg='{"gated":false}'
  jq -n -c --argjson sg "$1" --argjson rg "$rg" --arg h "${3:-$HEAD}" \
    '{headRefOid: $h, specGate: $sg, rulesetGate: $rg}' >"$T/pf.json"
  printf '%s\n' "${4:-0}" >"$T/pf.rc"; rm -f "$T/pf.err"
}
SPEC_GATED='{"gated":true,"kind":"spec_edit","files":["docs/specs/a.md"],"warnings":[],"head":"'"$HEAD"'","mergeBy":"gate"}'
SPEC_OPERATOR='{"gated":true,"kind":"spec_edit","files":["docs/specs/a.md"],"warnings":[],"head":"'"$HEAD"'","mergeBy":"operator"}'
RULESET_GATED='{"gated":true,"rules":[{"rulesetId":1,"reviewer":{"type":"Team","id":7},"minimumApprovals":1,"files":["infra/x.tf"]}]}'
UNGATED='{"gated":false}'

# gh_fixture <request target sha> [<reviewer login:id> <reviewed sha>]: PR acme/app#12 at HEAD, one merge gate request (id merge-1,
# by app[bot]) for the target sha, and optionally one approving review. The operators are op (id 42) on the default branch's
# .claude/engsys-operators.yml; the checking identity is an App (GET /user answers 403).
gh_fixture() {
  local reviews="[]"
  if [ -n "${2:-}" ]; then
    reviews="$(jq -n -c --arg l "${2%%:*}" --argjson id "${2##*:}" --arg c "$3" \
      '[{id: 2001, user: {login: $l, id: $id, type: "User"}, state: "APPROVED", commit_id: $c, submitted_at: "2026-12-10T11:00:00Z", html_url: "https://github.com/acme/app/pull/12#r2001"}]')"
  fi
  jq -n -c --arg t "$1" --arg h "$HEAD" --argjson reviews "$reviews" \
    --arg ops "$(printf 'operators: [op:42]\n' | base64)" --argjson n "$(printf 'operators: [op:42]\n' | wc -c | tr -d ' ')" '
    def ok(j): {status: 200, json: j};
    { reviewDecision: "APPROVED", rest: {
      "/user": {status: 403, json: {message: "Resource not accessible by integration"}},
      "/user/42": ok({login: "op", id: 42, type: "User"}),
      "/user/66": ok({login: "mallory", id: 66, type: "User"}),
      "/repos/acme/app": ok({default_branch: "main"}),
      "/repos/acme/app/contents/.claude/engsys-operators.yml?ref=main": ok({type: "file", path: ".claude/engsys-operators.yml", size: $n, encoding: "base64", content: $ops}),
      "/repos/acme/app/issues/12/comments": ok([{id: 1001, node_id: "IC_1001", user: {login: "app[bot]", id: 99, type: "Bot"},
        body: "<!-- gate-request id=\"merge-1\" kind=\"merge\" target=\"acme/app#12@\($t)\" -->\nApprove the merge of this PR.",
        created_at: "2026-12-10T10:00:00Z", updated_at: "2026-12-10T10:00:00Z", html_url: "https://github.com/acme/app/pull/12#c1001"}]),
      "/repos/acme/app/issues/12": ok({comments: 1}),
      "/repos/acme/app/pulls/12": ok({state: "open", merged: false, head: {sha: $h}}),
      "/repos/acme/app/pulls/12/reviews": ok($reviews),
      "/repos/acme/app/issues/12/timeline": ok([]),
      "/repos/acme/app/commits/\($h)": ok({commit: {committer: {date: "2026-12-09T00:00:00Z"}}})
    } }' >"$T/gh.json"
}
merge() { # merge [extra flags]: mm-act merge of acme/app#12 at HEAD; RC, OUT
  : >"$T/baton.log"; : >"$T/preflight.log"; : >"$T/gh.log"
  RC=0; OUT="$(cd "$T/work" && bash "$S/mm-act.sh" merge --repo acme/app --state-dir "$T/state" --pr 12 --sha "${SHA:-$HEAD}" --method squash "$@" 2>&1)" || RC=$?
}
GATE=(--gate merge-1 --requester 'app[bot]')

echo "a PR no gate holds"
pf "$UNGATED"; gh_fixture "$HEAD"
merge
rc_is "an ungated PR passes the gates and goes to the fence" 0
put_was "  …the merge sent is the validated head, without this script's own flags" "merge --role merge --repo acme/app --state-dir $T/state --pr 12 --sha $HEAD --method squash"
if [ "$(cat "$T/preflight.log")" = "--repo acme/app --pr 12" ]; then ok "  …after a fresh preflight of that PR"; else bad "  …after a fresh preflight of that PR" "$(cat "$T/preflight.log")"; fi
if [ ! -s "$T/gh.log" ]; then ok "  …and no gate-check (no gate holds it, none was passed)"; else bad "  …and no gate-check" "$(cat "$T/gh.log")"; fi

echo "the spec gate (engsys#369 test rows)"
pf "$SPEC_GATED"; gh_fixture "$HEAD"
merge
rc_is "a gated spec_edit PR with no gate passed: exit 1" 1
has "  …gate_required" '"code":"gate_required"'
no_put "  …and no PUT"
merge "${GATE[@]}"
rc_is "a gated spec_edit PR whose gate request has no approval: exit 1" 1
has "  …gate_not_approved" '"code":"gate_not_approved"'
has "  …gate-check said waiting (exit 3)" '"gateExit":3'
no_put "  …and no PUT"
gh_fixture "$HEAD" op:42 "$HEAD"
merge "${GATE[@]}"
rc_is "the same PR with an operator's approval of its head: merges" 0
put_was "  …pinned to that head" "merge --role merge --repo acme/app --state-dir $T/state --pr 12 --sha $HEAD --method squash"
if grep -q 'api -i -X GET /repos/acme/app/pulls/12/reviews' "$T/gh.log"; then ok "  …after gate-check read the reviews"; else bad "  …after gate-check read the reviews" "$(cat "$T/gh.log")"; fi
merge --gate merge-1
rc_is "  …but not without --requester" 1
has "  …gate_required" '"code":"gate_required"'

echo "an approval for an older head"
gh_fixture "$OLD" op:42 "$OLD"
SHA="$OLD" merge "${GATE[@]}"
rc_is "merging the approved older head after a push: exit 1" 1
has "  …head_moved, from the fresh preflight" '"code":"head_moved"'
no_put "  …and no PUT"
merge "${GATE[@]}"
rc_is "merging the new head on the old head's gate request: exit 1" 1
has "  …gate_not_approved" '"code":"gate_not_approved"'
has "  …the request names the old head" "does not match the expected target"
no_put "  …and no PUT"
gh_fixture "$HEAD" op:42 "$OLD"
merge "${GATE[@]}"
rc_is "a request for the new head with only the old head approved: exit 1" 1
has "  …gate-check waiting" '"gateExit":3'
no_put "  …and no PUT"

echo "who approves"
gh_fixture "$HEAD" mallory:66 "$HEAD"
mkdir -p "$T/work/.claude"; printf 'operators: [mallory:66]\n' >"$T/work/.claude/merge-monster.yml"; cp "$T/work/.claude/merge-monster.yml" "$T/work/.claude/engsys-operators.yml"
merge "${GATE[@]}" --operators mallory:66 --operators-team acme/evil
rc_is "an outsider's approval, with a working-directory config and flags naming them: exit 1" 1
has "  …gate_not_approved" '"code":"gate_not_approved"'
no_put "  …and no PUT"
rm -rf "$T/work/.claude"

echo "mergeBy operator"
pf "$SPEC_OPERATOR"; gh_fixture "$HEAD" op:42 "$HEAD"
merge "${GATE[@]}"
rc_is "a mergeBy operator PR with an approval of its head: always refused" 1
has "  …merge_by_operator" '"code":"merge_by_operator"'
no_put "  …and no PUT"
merge
rc_is "  …and without one" 1
has "  …merge_by_operator" '"code":"merge_by_operator"'

echo "the ruleset gate"
pf "$UNGATED" "$RULESET_GATED"; gh_fixture "$HEAD"
merge
rc_is "a PR the ruleset gate holds, no gate passed: exit 1" 1
has "  …gate_required, naming the gate" '"gated":"rulesetGate"'
merge "${GATE[@]}"
rc_is "  …with its request unapproved: exit 1" 1
no_put "  …and no PUT"
gh_fixture "$HEAD" op:42 "$HEAD"
merge "${GATE[@]}"
rc_is "  …approved for its head: merges" 0
pf "$SPEC_GATED" "$RULESET_GATED"
merge "${GATE[@]}"
rc_is "both gates, one merge request approved for the head: merges" 0

echo "unreadable rulesets (engsys#369 review)"
pf "$UNGATED" '{"gated":false,"unreadable":"rulesets: gh: HTTP 403 Resource not accessible"}'; gh_fixture "$HEAD" op:42 "$HEAD"
merge "${GATE[@]}"
rc_is "rulesets preflight could not read: exit 1, whatever the gate says" 1
has "  …ruleset_unreadable" '"code":"ruleset_unreadable"'
no_put "  …and no PUT"

echo "gate-check that prints no verdict (engsys#369 review)"
pf "$SPEC_GATED"; gh_fixture "$HEAD" op:42 "$HEAD"
rm "$KIT/lib/gate-check.mjs"; printf 'process.stdout.write("not a verdict\\n");\n' >"$KIT/lib/gate-check.mjs"
merge "${GATE[@]}"
rc_is "a gate-check that crashes after printing text: exit 1" 1
has "  …gate_not_approved, still one JSON line" '"code":"gate_not_approved"'
no_put "  …and no PUT"
rm "$KIT/lib/gate-check.mjs"; ln -s "$LIB/gate-check.mjs" "$KIT/lib/gate-check.mjs"

echo "a gate passed for a PR no gate holds"
pf "$UNGATED"; gh_fixture "$HEAD"
merge "${GATE[@]}"
rc_is "an unapproved --gate on an ungated PR (a handoff operator_gate): exit 1" 1
has "  …gate_not_approved" '"code":"gate_not_approved"'
no_put "  …and no PUT"

echo "preflight"
pf "$UNGATED" '{"gated":false}' "$HEAD" 1; printf '%s\n' '{"ok":false,"state":"error","reason":"head_moved","detail":"the PR head moved while it was read"}' >"$T/pf.err"
merge
rc_is "a preflight that fails: exit 1" 1
has "  …preflight_failed, with preflight's reason" 'preflight_failed'
has "  …and its exit" '"preflightExit":1'
no_put "  …and no PUT"
pf "$UNGATED" '{"gated":false}' "$HEAD" 3
merge
rc_is "a preflight that needs a security review (exit 3): exit 1" 1
no_put "  …and no PUT"
printf '{"headRefOid":"%s","specGate":{"gated":"no"},"rulesetGate":{"gated":false}}\n' "$HEAD" >"$T/pf.json"; printf '0\n' >"$T/pf.rc"
merge
rc_is "a snapshot whose gate fields are not what preflight writes: exit 1" 1
has "  …preflight_unreadable" 'preflight_unreadable'
no_put "  …and no PUT"
printf '{"headRefOid":"%s","specGate":{"gated":true,"mergeBy":"someone"},"rulesetGate":{"gated":false}}\n' "$HEAD" >"$T/pf.json"
merge "${GATE[@]}"
rc_is "  …or a gated specGate with an unknown mergeBy: exit 1" 1
has "  …preflight_unreadable" 'preflight_unreadable'

echo "usage"
RC=0; OUT="$(bash "$S/mm-act.sh" merge --repo acme/app --state-dir "$T/state" --pr 12 --sha nothex --method squash 2>&1)" || RC=$?
rc_is "a --sha that is not 40 hex is a usage error before anything runs" 2

echo "the baton still decides once the gates pass"
pf "$UNGATED"; gh_fixture "$HEAD"; mkdir -p "$T/state"; printf '{"at":"2026-10-04T12:00:00.000Z","code":"lost"}\n' >"$T/state/baton-merge.lost"
MM_ACT_REAL_BATON="$LIB/lease/baton.mjs" merge
rc_is "a lost baton: exit 1" 1
has "  …lost_earlier, from baton.mjs" '"code":"lost_earlier"'

echo
echo "mm-act.test: $pass passed, $fail failed"
[ "$fail" = 0 ]
