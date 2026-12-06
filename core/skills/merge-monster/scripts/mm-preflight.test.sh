#!/usr/bin/env bash
# mm-preflight.test.sh — the signed security-verdict gate of mm-preflight.sh (engsys#197, option B), offline:
# a fake gh serves one PR's view JSON, and the verdicts are signed with core/lib/security-verdict.mjs using a
# throwaway key in a temp dir. Hermetic: nothing outside $T is read or written.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
SV="$HERE/../../../lib/security-verdict.mjs"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin"
pass=0 fail=0
ok() { pass=$((pass + 1)); echo "  ok   $1"; }
bad() { fail=$((fail + 1)); echo "  FAIL $1"; [ -z "${2:-}" ] || printf '%s\n' "$2" | sed 's/^/       /'; }
rc_is() { if [ "$RC" = "$2" ]; then ok "$1"; else bad "$1 (exit $RC, want $2)" "$OUT"; fi; }
has() { case "$OUT" in *"$2"*) ok "$1" ;; *) bad "$1" "$OUT" ;; esac; }
hasnt() { case "$OUT" in *"$2"*) bad "$1" "$OUT" ;; *) ok "$1" ;; esac; }

HEAD_SHA="$(printf 'a%.0s' $(seq 1 40))"
OLD_SHA="$(printf 'b%.0s' $(seq 1 40))"
KEY="$T/security-verdict.key"
OTHER_KEY="$T/other.key"
node "$SV" keygen --key-file "$KEY"
node "$SV" keygen --key-file "$OTHER_KEY"

# The fake gh: `pr view` prints $T/view.json; `api graphql` prints the empty thread list, except for the issue queries of
# issue-contract.mjs fetch, which (with `api -i`) go to the shared gh stub (tests/fixtures/issue-contract/gh-stub.mjs, fixture
# $IC_STUB). The contract path's REST reads (engsys#330): `pulls/7` (no --jq) is $FAKE/pull.json, compare is $FAKE/compare, and
# the contents API serves $FAKE/tree/<ref>/<path> (404 when absent, a `.type` file beside it names a non-file type).
# Every call is logged to $FAKE/gh.log.
IC_STUB_JS="$HERE/../../../../tests/fixtures/issue-contract/gh-stub.mjs"
cat >"$T/bin/gh" <<'SH'
#!/usr/bin/env bash
echo "$*" >>"$FAKE/gh.log"
case "$1 $2" in
  "pr view") cat "$FAKE/view.json" ;;
  "api repos/acme/app/rules/branches/main")
    echo "rules" >>"$FAKE/rules.calls"
    [ -f "$FAKE/rules.json" ] && [ ! -f "$FAKE/rules-fail" ] || { echo "gh: HTTP 403 Resource not accessible" >&2; exit 1; }
    jq -c '.[]' "$FAKE/rules.json" ;;
  "api graphql")
    case "$*" in *"issue(number"*) exec node "$IC_STUB_JS" "$@" ;; esac
    echo '{"nodes":[]}' ;;
  "api -i") exec node "$IC_STUB_JS" "$@" ;;
  "api repos/acme/app/pulls/7/files"*) [ ! -f "$FAKE/files-fail" ] || { echo "gh: HTTP 502" >&2; exit 1; }; cat "$FAKE/files.json" ;;
  "api repos/acme/app/pulls/7")
    [ ! -f "$FAKE/files-fail" ] || { echo "gh: HTTP 502" >&2; exit 1; }
    case "$*" in *--jq*) echo "$(cat "$FAKE/changed") $(cat "$FAKE/headsha")" ;; *) cat "$FAKE/pull.json" ;; esac ;;
  "api repos/acme/app/compare/"*) cat "$FAKE/compare" ;;
  "api repos/acme/app/contents/"*)
    c="${2#repos/acme/app/contents/}"; ref="${c##*\?ref=}"; c="${c%%\?*}"
    [ ! -f "$FAKE/contents-fail" ] || { echo "gh: HTTP 502 Bad Gateway" >&2; exit 1; }
    [ -f "$FAKE/tree/$ref/$c" ] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
    t=file; [ ! -f "$FAKE/tree/$ref/$c.type" ] || t="$(cat "$FAKE/tree/$ref/$c.type")"
    jq -n -c --arg p "$c" --arg t "$t" --arg c "$(base64 <"$FAKE/tree/$ref/$c")" --argjson n "$(wc -c <"$FAKE/tree/$ref/$c" | tr -d ' ')" \
      '{type: $t, path: $p, size: $n, encoding: "base64", content: $c}' ;;
  *) echo "fake gh: unexpected $*" >&2; exit 2 ;;
esac
SH
chmod +x "$T/bin/gh"
export FAKE="$T" FLEET_GH="$T/bin/gh" IC_STUB_JS
printf '%s\n' "$HEAD_SHA" >"$T/headsha"
mkdir -p "$T/cfg0" "$T/home"; export CLAUDE_CONFIG_DIR="$T/cfg0" HOME="$T/home"; unset FLEET_CLAUDE_CONFIG_DIR ENGSYS_CONFIG_DIR_SESSIONS ENGSYS_MM_CONFIG   # hermetic: no real plugin install is looked at for a fleet config
unset FLEET_STATE GH_APP_ENV_FILE

# sign <key> <sha> <verdict> <text> [minutes-ago] → a comment body on stdout, signed by the real library
sign() {
  node --input-type=module -e '
    import fs from "node:fs";
    import { readKeyFile, signVerdict } from "'"$SV"'";
    process.stdout.write(signVerdict({ key: readKeyFile(process.argv[1]), repo: "acme/app", pr: 7, sha: process.argv[2], verdict: process.argv[3], reviewText: process.argv[4], now: () => Date.now() - Number(process.argv[5] || 0) * 60000 }));
  ' "$1" "$2" "$3" "$4" "${5:-0}"
}
DEFAULT_CLOSING='[{"number":1,"repository":{"name":"app","owner":{"login":"acme"}}}]'
# view <comment body>... → writes $T/view.json with one comment per argument
view() {
  local arr="[]" b
  for b in "$@"; do arr="$(jq -c --arg b "$b" '. + [{body:$b, createdAt:"2026-10-19T10:00:00Z", author:{login:"app[bot]"}}]' <<<"$arr")"; done
  # headRefName (default agent/1-x) and closingIssuesReferences (default: issue 1) are what the contract path reads (engsys#330)
  jq -n --argjson c "$arr" --arg h "$HEAD_SHA" --argjson LBL "${LABELS:-[]}" --arg br "${HEAD_REF:-agent/1-x}" \
    --argjson cl "${CLOSING:-$DEFAULT_CLOSING}" \
    '{isDraft:false,mergeable:"MERGEABLE",mergeStateStatus:"CLEAN",baseRefName:"main",headRefName:$br,headRefOid:$h,body:"Closes #1",comments:$c,files:[],commits:[],labels:$LBL,closingIssuesReferences:$cl}' >"$T/view.json"
}
run() { RC=0; OUT="$(bash "$HERE/mm-preflight.sh" --repo acme/app --pr 7 "$@" 2>&1)" || RC=$?; }

GOOD="$(sign "$KEY" "$HEAD_SHA" PASS 'No findings.')"
UNSIGNED=$'<!-- nyx-review -->\nNYX-VERDICT: PASS\n\nLooks fine.'

echo "gate OFF (the default): behaviour is unchanged"
view "$UNSIGNED"
run
rc_is "an unsigned nyx-review comment does not matter without --security-verdict" 0
hasnt "  …and no securityVerdict is reported" "securityVerdict"

echo "gate ON"
view "$GOOD"
run --security-verdict --security-key-file "$KEY"
rc_is "positive control: a verdict signed with the key for the current head passes" 0
has "  …reported as verified" '"state": "verified"'
run --require-security-verdict --security-key-file "$KEY"
rc_is "  …and satisfies --require-security-verdict" 0

view "$UNSIGNED"
run --security-verdict --security-key-file "$KEY"
rc_is "no MAC at all is rejected" 1
has "  …as forged_or_unsigned" "forged_or_unsigned"

view "$(sign "$OTHER_KEY" "$HEAD_SHA" PASS 'No findings.')"
run --security-verdict --security-key-file "$KEY"
rc_is "a verdict signed with the wrong key is rejected" 1

view "${GOOD//No findings./Nothing to see.}"
run --security-verdict --security-key-file "$KEY"
rc_is "a tampered review text is rejected" 1

view "$(sign "$KEY" "$OLD_SHA" PASS 'No findings.')"
run --security-verdict --security-key-file "$KEY"
rc_is "a verdict signed for an older head passes through as no verdict when not required (no replay credit)" 0
has "  …reported as only_stale_verdicts" "only_stale_verdicts"
run --require-security-verdict --security-key-file "$KEY"
rc_is "…and fails when a verdict is required" 3
has "  …as no_valid_verdict" "no_valid_verdict"

view "$(sign "$KEY" "$HEAD_SHA" FINDINGS 'Finding: F1.')"
run --security-verdict --security-key-file "$KEY"
rc_is "a signed FINDINGS verdict for the head blocks" 1
has "  …as findings" signed_findings_for_head

echo "a FINDINGS verdict is sticky across a push (engsys#197 review)"
FIND_OLD="$(sign "$KEY" "$OLD_SHA" FINDINGS 'Finding: F1.' 60)"
view "$FIND_OLD"
run --security-verdict --security-key-file "$KEY"
rc_is "FINDINGS signed for the OLD head still blocks on the new head (a whitespace push does not clear it): exit 3, ask for a review" 3
has "  …as unresolved on an earlier head" "signed_findings_on_earlier_head_unresolved"
has "  …reported as a review request (engsys#231 review: a fix push must ask again)" '"reason":"security_review_required"'
hasnt "  …never as passing" '"state": "verified"'
run --require-security-verdict --security-key-file "$KEY"
rc_is "  …in require mode too" 3
view "$FIND_OLD" "$(sign "$KEY" "$HEAD_SHA" PASS 'Fixed; no findings.' 5)"
run --security-verdict --security-key-file "$KEY"
rc_is "a later signed PASS for the new head clears it (positive control)" 0
EARLY_PASS="$(sign "$KEY" "$HEAD_SHA" PASS 'ok' 120)"
view "$EARLY_PASS" "$(sign "$KEY" "$HEAD_SHA" FINDINGS 'bad' 60)" "$EARLY_PASS"
run --security-verdict --security-key-file "$KEY"
rc_is "re-posting an earlier authentic PASS after a later FINDINGS does not flip it" 1

view
run --require-security-verdict --security-key-file "$KEY"
rc_is "--require with no verdict at all fails" 3
run --security-verdict --security-key-file "$KEY"
rc_is "…and without --require a PR with no nyx-review comment passes (presence stays with review_marker)" 0

view "$GOOD"
run --security-verdict --security-key-file "$T/missing.key"
rc_is "an unreadable key fails closed" 1
run --security-verdict
rc_is "no key file configured fails closed" 1
has "  …naming the misconfiguration" "security_verdict_unconfigured"
chmod 644 "$KEY"
run --security-verdict --security-key-file "$KEY"
rc_is "a group/other-readable key is refused" 1
chmod 600 "$KEY"
run --security-verdict --security-key-file "$KEY"
rc_is "…and accepted again once fixed (positive control)" 0

echo "engsys#229: preflight decides --require-security-verdict itself, from the repo's config"
CFG="$T/merge-monster.yml"
cat >"$CFG" <<'YML'
repo: acme/app
ready_requirements:
  signed_security_verdict: true
security_sensitive_label: security
security_sensitive_globs:
  - services/dashboard/app/(auth)/**
  - services/dashboard/app/api/auth/[...nextauth]/**
  - "**/*.bicep"
  - .github/workflows/**
YML
files() { # files <name>... → $T/files.json (one array) and the changed_files count
  local arr="[]" f
  for f in "$@"; do arr="$(jq -c --arg f "$f" '. + [{filename:$f, status:"modified"}]' <<<"$arr")"; done
  printf '%s\n' "$arr" >"$T/files.json"; printf '%s\n' "$#" >"$T/changed"
}
view
files README.md services/api/src/x.ts
run --config "$CFG" --security-key-file "$KEY"
rc_is "config on, no sensitive file: passes without a verdict, and the flag was omitted" 0
has "  …the gate ran (turned on by the config)" "\"state\": \"none\""
files "services/dashboard/app/(auth)/login/page.tsx"
view
run --config "$CFG" --security-key-file "$KEY"
rc_is "a route-group path with no signed PASS is blocked although the session omitted the flag" 3
has "  …reason" "no_valid_verdict"
view "$UNSIGNED"
run --config "$CFG" --security-key-file "$KEY"
rc_is "…an unsigned PASS comment does not satisfy it" 3
view "$GOOD"
run --config "$CFG" --security-key-file "$KEY"
rc_is "…a signed PASS for the head does (positive control)" 0
has "  …recorded why it was required" "glob:services/dashboard/app/(auth)/**"
view
files "services/dashboard/app/api/auth/[...nextauth]/route.ts"
run --config "$CFG" --security-key-file "$KEY"
rc_is "a [...nextauth] path matches literally and needs the verdict" 3
files "services/dashboard/app/api/auth/n/route.ts" "services/dashboard/app/auth/page.tsx" "services/dashboard/app/authx/page.tsx"
run --config "$CFG" --security-key-file "$KEY"
rc_is "brackets and parentheses are not regex: n/ and auth/ do not match" 0
files infrastructure/main.bicep
run --config "$CFG" --security-key-file "$KEY"
rc_is "**/x.bicep matches a nested file" 3
files main.bicep
run --config "$CFG" --security-key-file "$KEY"
rc_is "…and a root-level one" 3
# a large PR: patch bodies of several MB per page must not reach an argument list (E2BIG)
node -e 'const big="x".repeat(400000);const a=[];for(let i=0;i<30;i++)a.push({filename:"f"+i+".md",patch:big});process.stdout.write(JSON.stringify(a))' >"$T/files.json"; echo 30 >"$T/changed"
run --config "$CFG" --security-key-file "$KEY"
rc_is "30 files with 400 KB patches each: listed and judged, not an argument-size failure" 0
# renames: both the new and the old path count
jq -n '[{filename:"docs/moved.md", previous_filename:"services/dashboard/app/(auth)/old.tsx", status:"renamed"}]' >"$T/files.json"; echo 1 >"$T/changed"
run --config "$CFG" --security-key-file "$KEY"
rc_is "a rename OUT of a sensitive path is sensitive (old path)" 3
jq -n '[{filename:"services/dashboard/app/(auth)/new.tsx", previous_filename:"docs/old.md", status:"renamed"}]' >"$T/files.json"
run --config "$CFG" --security-key-file "$KEY"
rc_is "a rename INTO a sensitive path is sensitive (new path)" 3
# the label alone
files README.md
LABELS='[{"name":"Security"}]' view
run --config "$CFG" --security-key-file "$KEY"
rc_is "the security label alone requires the verdict (case-insensitive)" 3
LABELS='[{"name":"docs"}]' view
run --config "$CFG" --security-key-file "$KEY"
rc_is "…another label does not (positive control)" 0
# pagination: pages come back as concatenated arrays
printf '[{"filename":"a.md"}]\n[{"filename":".github/workflows/ci.yml"}]\n' >"$T/files.json"; echo 2 >"$T/changed"
run --config "$CFG" --security-key-file "$KEY"
rc_is "a sensitive file on page 2 is found" 3
# fail closed
printf '[{"filename":"a.md"}]\n' >"$T/files.json"; echo 5 >"$T/changed"
run --config "$CFG" --security-key-file "$KEY"
rc_is "a file list shorter than changed_files fails closed" 1
has "  …naming it" "security_file_list_unreadable"
printf '[{"filename":"a.md"}]\n' >"$T/files.json"; echo 3001 >"$T/changed"
run --config "$CFG" --security-key-file "$KEY"
rc_is "more than 3000 changed files cannot be listed in full: the verdict is required" 3
has "  …naming the reason" "no_valid_verdict"
view "$GOOD"
run --config "$CFG" --security-key-file "$KEY"
rc_is "…and a signed PASS satisfies it" 0
view; touch "$T/files-fail"
run --config "$CFG" --security-key-file "$KEY"
rc_is "an unreadable file list (API error) fails closed" 1
has "  …naming it" "security_file_list_unreadable"
rm -f "$T/files-fail"
run --config "$T/nope.yml" --security-key-file "$KEY"
rc_is "an unreadable config fails closed" 1
has "  …naming it" "security_config_unreadable"
printf 'security_sensitive_globs: oops\n' >"$T/bad.yml"
run --config "$T/bad.yml" --security-verdict --security-key-file "$KEY"
rc_is "a malformed glob list fails closed" 1
# the key
files "services/dashboard/app/(auth)/x.tsx"; view "$GOOD"
run --config "$CFG" --security-key-file "$T/missing.key"
rc_is "an unreadable key fails closed" 1
has "  …as key_unavailable" "key_unavailable"
# the config does not opt in: unchanged behaviour; discovery
printf 'repo: acme/app\nsecurity_sensitive_globs:\n  - services/**\n' >"$T/off.yml"
run --config "$T/off.yml" --security-key-file "$KEY"
rc_is "config without signed_security_verdict: the gate stays off (opt-in unchanged)" 0
view
RC=0; OUT="$(ENGSYS_MM_CONFIG="$CFG" bash "$HERE/mm-preflight.sh" --repo acme/app --pr 7 --security-key-file "$KEY" 2>&1)" || RC=$?
rc_is "ENGSYS_MM_CONFIG supplies the config when --config is omitted" 3
mkdir -p "$T/wd/.claude"; cp "$CFG" "$T/wd/.claude/merge-monster.yml"
RC=0; OUT="$(cd "$T/wd" && bash "$HERE/mm-preflight.sh" --repo acme/app --pr 7 --security-key-file "$KEY" 2>&1)" || RC=$?
rc_is "…and so does .claude/merge-monster.yml in the cwd" 3
# the head moves between `pr view` and the file list: fail closed rather than judge two different commits
files "services/api/x.ts"; view; printf '%s\n' "$OLD_SHA" >"$T/headsha"
run --config "$CFG" --security-key-file "$KEY"
rc_is "a PR head that moved while the files were read fails closed" 1
has "  …naming it" "the PR head moved"
printf '%s\n' "$HEAD_SHA" >"$T/headsha"
# a session-supplied --config can add requirements, never replace the discoverable ones (CodeRabbit, major)
printf 'repo: x\n' >"$T/weak.yml"
files "services/dashboard/app/(auth)/x.tsx"; view
RC=0; OUT="$(ENGSYS_MM_CONFIG="$CFG" bash "$HERE/mm-preflight.sh" --repo acme/app --pr 7 --config "$T/weak.yml" --security-key-file "$KEY" 2>&1)" || RC=$?
rc_is "a weak --config does not replace ENGSYS_MM_CONFIG" 3
RC=0; OUT="$(cd "$T/wd" && bash "$HERE/mm-preflight.sh" --repo acme/app --pr 7 --config "$T/weak.yml" --security-key-file "$KEY" 2>&1)" || RC=$?
rc_is "…nor the repo's .claude/merge-monster.yml" 3
run --config "$T/weak.yml" --security-key-file "$KEY"
rc_is "…and on its own a weak config (no globs, gate not on) is what it says, unchanged (positive control)" 0
RC=0; OUT="$(ENGSYS_MM_CONFIG="$T/nope.yml" bash "$HERE/mm-preflight.sh" --repo acme/app --pr 7 --config "$CFG" --security-key-file "$KEY" 2>&1)" || RC=$?
rc_is "an unreadable discoverable config fails closed even when --config is fine" 1
# a config path with a space (or one that is a substring of another) never hides a stricter one
mkdir -p "$T/my dir"; cp "$T/weak.yml" "$T/my dir/.claude"
files "services/dashboard/app/(auth)/x.tsx"; view
RC=0; OUT="$(cd "$T/wd" && ENGSYS_MM_CONFIG="$T/my dir/.claude" bash "$HERE/mm-preflight.sh" --repo acme/app --pr 7 --security-key-file "$KEY" 2>&1)" || RC=$?
rc_is "a weak config whose path contains a space does not drop the repo's stricter config" 3
# --require-security-verdict can still ask for more, never for less
files README.md
run --config "$CFG" --require-security-verdict --security-key-file "$KEY"
rc_is "the flag still requires a verdict when nothing sensitive changed" 3
# the capability the fleet probes for, and the signing grant
RC=0; OUT="$(bash "$HERE/mm-preflight.sh" --capabilities 2>&1)" || RC=$?
if [ "$RC" = 0 ] && [ "$OUT" = "$(printf 'security-verdict\nsecurity-sensitive-globs\nsecurity-review-request\nruleset-review-gates')" ]; then ok "--capabilities reports the tokens the fleet probes for"; else bad "capabilities tokens" "$OUT"; fi
printf 'review\n' >"$T/body.md"
RC=0; OUT="$(env -u ENGSYS_SECURITY_VERDICT_KEY_FILE node "$SV" post --repo acme/app --pr 7 --sha "$HEAD_SHA" --verdict PASS --body-file "$T/body.md" 2>&1)" || RC=$?
rc_is "security-verdict post refuses without ENGSYS_SECURITY_VERDICT_KEY_FILE" 1
has "  …saying why" "not a security-lane session"
view "$GOOD"; files README.md
run --config "$CFG" --security-key-file "$KEY"
rc_is "…while verification by key-file path keeps working (positive control)" 0

echo "engsys#229: the fleet-config-dir copy of the merge config is discovered (keystone has no .claude/merge-monster.yml)"
FLEETCFG="$T/cfg1"; PLUG="$FLEETCFG/plugins/cache/acme-fleet/acme/1.0.0"
mkdir -p "$PLUG/repos/acme/app" "$FLEETCFG/plugins"
cp "$CFG" "$PLUG/repos/acme/app/merge-monster.yml"
jq -n --arg p "$PLUG" '{version:2, plugins:{"acme@acme-fleet":[{scope:"user", installPath:$p, version:"1.0.0"}]}}' >"$FLEETCFG/plugins/installed_plugins.json"
files "services/dashboard/app/(auth)/x.tsx"; view
RC=0; OUT="$(cd "$T/cfg0" && CLAUDE_CONFIG_DIR="$FLEETCFG" bash "$HERE/mm-preflight.sh" --repo acme/app --pr 7 --security-key-file "$KEY" 2>&1)" || RC=$?
rc_is "no flag, no --config, no env, no repo config: the fleet copy still blocks a sensitive PR without a verdict" 3
has "  …through the gate" "no_valid_verdict"
files README.md
RC=0; OUT="$(cd "$T/cfg0" && CLAUDE_CONFIG_DIR="$FLEETCFG" bash "$HERE/mm-preflight.sh" --repo acme/app --pr 7 --security-key-file "$KEY" 2>&1)" || RC=$?
rc_is "…and passes a non-sensitive one (the fleet copy turned the gate on)" 0
has "  …gate ran" '"state": "none"'
# the cache walk finds it without installed_plugins.json, and a lowercased directory name works
rm -f "$FLEETCFG/plugins/installed_plugins.json"
files "services/dashboard/app/(auth)/x.tsx"
RC=0; OUT="$(cd "$T/cfg0" && CLAUDE_CONFIG_DIR="$FLEETCFG" bash "$HERE/mm-preflight.sh" --repo acme/app --pr 7 --security-key-file "$KEY" 2>&1)" || RC=$?
rc_is "found through plugins/cache without installed_plugins.json" 3
has "  …and it was the sensitive-path gate that blocked it" "no_valid_verdict"
# fleet-managed but no merge config: fail closed, a session --config cannot paper over it
FLEETCFG2="$T/cfg2"; mkdir -p "$FLEETCFG2/plugins/cache/acme-fleet/acme/1.0.0/repos/acme/app"
: >"$FLEETCFG2/plugins/cache/acme-fleet/acme/1.0.0/repos/acme/app/context.md"
files README.md
RC=0; OUT="$(cd "$T/cfg0" && CLAUDE_CONFIG_DIR="$FLEETCFG2" bash "$HERE/mm-preflight.sh" --repo acme/app --pr 7 --security-key-file "$KEY" 2>&1)" || RC=$?
rc_is "a fleet-managed repo with no readable merge-monster.yml fails closed" 1
has "  …naming it" "security_config_unreadable"
RC=0; OUT="$(cd "$T/cfg0" && CLAUDE_CONFIG_DIR="$FLEETCFG2" bash "$HERE/mm-preflight.sh" --repo acme/app --pr 7 --config "$T/weak.yml" --security-key-file "$KEY" 2>&1)" || RC=$?
rc_is "…even with a weak --config" 1
RC=0; OUT="$(cd "$T/wd" && CLAUDE_CONFIG_DIR="$FLEETCFG2" bash "$HERE/mm-preflight.sh" --repo acme/app --pr 7 --security-key-file "$KEY" 2>&1)" || RC=$?
rc_is "…unless the repo carries its own .claude/merge-monster.yml (in-repo wins; positive control)" 0
RC=0; OUT="$(cd "$T/cfg0" && CLAUDE_CONFIG_DIR="$FLEETCFG2" bash "$HERE/mm-preflight.sh" --repo other/repo --pr 7 --security-key-file "$KEY" 2>&1)" || RC=$?
rc_is "a repo with no fleet directory is not fleet-managed: unchanged opt-in (positive control)" 0

echo "engsys#229 review round: capabilities, pruned env config, repointed config dir, case-insensitive match"
RC=0; OUT="$(bash "$HERE/mm-preflight.sh" --capabilities 2>&1)" || RC=$?
rc_is "--capabilities exits 0 without touching GitHub (no gh, no repo)" 0
eq_out() { if [ "$OUT" = "$2" ]; then ok "$1"; else bad "$1" "$OUT"; fi; }
eq_out "…and prints exactly the four tokens, one per line" "$(printf 'security-verdict\nsecurity-sensitive-globs\nsecurity-review-request\nruleset-review-gates')"
RC=0; OUT="$(bash "$HERE/mm-preflight.sh" --capabilities --repo a/b 2>&1)" || RC=$?
rc_is "…and only as the sole argument (anything else is the normal usage path)" 2
# a pruned ENGSYS_MM_CONFIG falls back to the discovered copy, with a warning
files "services/dashboard/app/(auth)/x.tsx"; view
RC=0; OUT="$(cd "$T/cfg0" && CLAUDE_CONFIG_DIR="$FLEETCFG" ENGSYS_MM_CONFIG="$T/pruned/merge-monster.yml" bash "$HERE/mm-preflight.sh" --repo acme/app --pr 7 --security-key-file "$KEY" 2>&1)" || RC=$?
rc_is "a pruned ENGSYS_MM_CONFIG with a discovered copy: the copy is enforced (blocked without a verdict)" 3
has "  …it was the gate, not a config failure" "no_valid_verdict"
has "  …with a warning" "ENGSYS_MM_CONFIG"
files README.md
RC=0; OUT="$(cd "$T/cfg0" && CLAUDE_CONFIG_DIR="$FLEETCFG" ENGSYS_MM_CONFIG="$T/pruned/merge-monster.yml" bash "$HERE/mm-preflight.sh" --repo acme/app --pr 7 --security-key-file "$KEY" 2>&1)" || RC=$?
rc_is "…and a non-sensitive PR passes on the copy" 0
RC=0; OUT="$(cd "$T/cfg0" && CLAUDE_CONFIG_DIR="$T/cfg0" ENGSYS_MM_CONFIG="$T/pruned/merge-monster.yml" bash "$HERE/mm-preflight.sh" --repo acme/app --pr 7 --security-key-file "$KEY" 2>&1)" || RC=$?
rc_is "a pruned ENGSYS_MM_CONFIG with no readable strict source still fails closed" 1
has "  …naming it" "security_config_unreadable"
# CLAUDE_CONFIG_DIR repointed at an empty dir does not hide the fleet's own dirs
files "services/dashboard/app/(auth)/x.tsx"
mkdir -p "$T/empty"
RC=0; OUT="$(cd "$T/cfg0" && CLAUDE_CONFIG_DIR="$T/empty" FLEET_CLAUDE_CONFIG_DIR="$FLEETCFG" bash "$HERE/mm-preflight.sh" --repo acme/app --pr 7 --security-key-file "$KEY" 2>&1)" || RC=$?
rc_is "CLAUDE_CONFIG_DIR=<empty> does not escape: \$FLEET_CLAUDE_CONFIG_DIR is searched" 3
has "  …by the gate" "no_valid_verdict"
mkdir -p "$T/fleetdir.sessions/acme-mm/plugins/cache/acme-fleet/acme/1.0.0/repos/acme"
cp -R "$PLUG/repos/acme/app" "$T/fleetdir.sessions/acme-mm/plugins/cache/acme-fleet/acme/1.0.0/repos/acme/app"
mkdir -p "$T/fleetdir"
RC=0; OUT="$(cd "$T/cfg0" && CLAUDE_CONFIG_DIR="$T/empty" FLEET_CLAUDE_CONFIG_DIR="$T/fleetdir" bash "$HERE/mm-preflight.sh" --repo acme/app --pr 7 --security-key-file "$KEY" 2>&1)" || RC=$?
rc_is "…and so are the per-session dirs beside it (<dir>.sessions/*)" 3
mkdir -p "$T/home/.claude/plugins/cache/acme-fleet/acme/1.0.0/repos/acme"
cp -R "$PLUG/repos/acme/app" "$T/home/.claude/plugins/cache/acme-fleet/acme/1.0.0/repos/acme/app"
RC=0; OUT="$(cd "$T/cfg0" && CLAUDE_CONFIG_DIR="$T/empty" bash "$HERE/mm-preflight.sh" --repo acme/app --pr 7 --security-key-file "$KEY" 2>&1)" || RC=$?
rc_is "…and ~/.claude" 3
rm -rf "$T/home/.claude"
# a differently cased directory name
mkdir -p "$T/cfg5/plugins/cache/acme-fleet/acme/1.0.0/repos/ACME"
cp -R "$PLUG/repos/acme/app" "$T/cfg5/plugins/cache/acme-fleet/acme/1.0.0/repos/ACME/App"
RC=0; OUT="$(cd "$T/cfg0" && CLAUDE_CONFIG_DIR="$T/cfg5" bash "$HERE/mm-preflight.sh" --repo acme/app --pr 7 --security-key-file "$KEY" 2>&1)" || RC=$?
rc_is "directories named ACME/App are found for acme/app (case-insensitive listing)" 3

echo "engsys#231 review: FINDINGS -> fix push -> review again"
cd "$T/cfg0"; files "services/dashboard/app/(auth)/x.tsx"
view "$(sign "$KEY" "$OLD_SHA" FINDINGS 'Finding: F1.' 60)"
RC=0; bash "$HERE/mm-preflight.sh" --repo acme/app --pr 7 --config "$CFG" --security-key-file "$KEY" >"$T/out.json" 2>"$T/err.json" || RC=$?
OUT="$(cat "$T/err.json")"
rc_is "FINDINGS on an earlier head, the fix pushed (no verdict for the new head yet): exit 3" 3
[ "$(jq -r .verdictReason "$T/err.json")" = signed_findings_on_earlier_head_unresolved ] && [ "$(jq -r .state "$T/err.json")" = findings ] \
  && ok "  …with a distinct verdictReason and state findings" || bad "  …verdictReason" "$OUT"
jq -e '.securityVerdict.reviewRequired == true and .securityVerdict.ok == false' "$T/out.json" >/dev/null && ok "  …stdout snapshot flags the review, still not ok" || bad "  …stdout" "$(cat "$T/out.json")"
view "$(sign "$KEY" "$OLD_SHA" FINDINGS 'Finding: F1.' 60)" "$(sign "$KEY" "$HEAD_SHA" FINDINGS 'Still F1.' 5)"
run --config "$CFG" --security-key-file "$KEY"
rc_is "FINDINGS signed for the CURRENT head stays a plain failure (exit 1)" 1
hasnt "  …no review request" "security_review_required"
view "$(sign "$KEY" "$OLD_SHA" FINDINGS 'Finding: F1.' 60)" "$(sign "$KEY" "$HEAD_SHA" PASS 'Fixed.' 5)"
run --config "$CFG" --security-key-file "$KEY"
rc_is "a later signed PASS for the new head after the earlier FINDINGS: exit 0" 0
view "$(sign "$KEY" "$OLD_SHA" FINDINGS 'Finding: F1.' 60)" "$UNSIGNED"
run --config "$CFG" --security-key-file "$KEY"
rc_is "an unsigned PASS claim beside the earlier FINDINGS does not clear it (still a review request, never a pass)" 3
cd "$HERE"

echo "engsys#231: verdict required, none valid is its own machine-readable outcome (exit 3, security_review_required)"
cd "$T/cfg0"
files "services/dashboard/app/(auth)/x.tsx"; view
RC=0; bash "$HERE/mm-preflight.sh" --repo acme/app --pr 7 --config "$CFG" --security-key-file "$KEY" >"$T/out.json" 2>"$T/err.json" || RC=$?
OUT="$(cat "$T/err.json")"
rc_is "a sensitive PR with no verdict exits 3, not 1" 3
[ "$(jq -r .reason "$T/err.json")" = security_review_required ] && ok "  …stderr: one JSON line, reason security_review_required" || bad "stderr reason" "$OUT"
[ "$(jq -r .verdictReason "$T/err.json")" = no_valid_verdict ] && [ "$(jq -r .head "$T/err.json")" = "$HEAD_SHA" ] && ok "  …with the verify reason and the head it is about" || bad "stderr fields" "$OUT"
[ "$(jq -r .reviewLabel "$T/err.json")" = security-review-requested ] && ok "  …and the label to request it with (default security-review-requested)" || bad "stderr label" "$OUT"
jq -e '.requiredBy | index("glob:services/dashboard/app/(auth)/**")' "$T/err.json" >/dev/null && ok "  …and why it is required" || bad "stderr requiredBy" "$OUT"
OUT="$(cat "$T/out.json")"
jq -e '.securityVerdict.reviewRequired == true and .securityVerdict.state == "missing" and .securityVerdict.reviewLabel == "security-review-requested"' "$T/out.json" >/dev/null \
  && ok "  …stdout: the full snapshot, securityVerdict.reviewRequired (the rest of the preflight can still be judged)" || bad "stdout snapshot" "$OUT"
jq -e '.reviewThreads and .headRefOid and (.comments | type) == "object"' "$T/out.json" >/dev/null && ok "  …with the other preflight fields" || bad "stdout other fields" "$OUT"
printf 'security_review_label: needs-nyx\n' >>"$CFG.2"; cat "$CFG" >>"$CFG.2"
RC=0; bash "$HERE/mm-preflight.sh" --repo acme/app --pr 7 --config "$CFG.2" --security-key-file "$KEY" >"$T/out.json" 2>"$T/err.json" || RC=$?
OUT="$(cat "$T/err.json")"
rc_is "security_review_label from the config" 3
[ "$(jq -r .reviewLabel "$T/err.json")" = needs-nyx ] && [ "$(jq -r .securityVerdict.reviewLabel "$T/out.json")" = needs-nyx ] && ok "  …names the label on both streams" || bad "configured label" "$OUT"
printf 'security_review_label: other-label\n' >"$T/lbl.yml"
RC=0; OUT="$(ENGSYS_MM_CONFIG="$T/lbl.yml" bash "$HERE/mm-preflight.sh" --repo acme/app --pr 7 --config "$CFG.2" --security-key-file "$KEY" 2>&1)" || RC=$?
rc_is "two sources naming different review labels fail closed" 1
has "  …naming both" "security_review_label is 'other-label'"
printf 'security_review_label: NEEDS-NYX\n' >"$T/lbl.yml"
RC=0; OUT="$(ENGSYS_MM_CONFIG="$T/lbl.yml" bash "$HERE/mm-preflight.sh" --repo acme/app --pr 7 --config "$CFG.2" --security-key-file "$KEY" 2>&1)" || RC=$?
rc_is "…the same label in another case agrees (positive control)" 3
view "$(sign "$KEY" "$HEAD_SHA" FINDINGS 'Finding: F1.')"
run --config "$CFG" --security-key-file "$KEY"
rc_is "a signed FINDINGS on a required PR stays a plain failure (exit 1, not a review request)" 1
hasnt "  …no review requested" "security_review_required"
view "$GOOD"
run --config "$CFG" --security-key-file "$KEY"
rc_is "a signed PASS for the head: exit 0" 0
has "  …and the snapshot still names the review label (for whoever clears it)" '"reviewLabel": "security-review-requested"'
files README.md; view "$UNSIGNED"
run --config "$CFG" --security-key-file "$KEY"
rc_is "a forged claim on a PR that needs no verdict stays exit 1 (forged_or_unsigned)" 1
hasnt "  …not a review request" "security_review_required"
files README.md; LABELS='[{"name":"security-review-requested"}]' view
run --config "$CFG" --security-key-file "$KEY"
rc_is "the review label alone requires nothing (it is a request, not a sensitivity marker)" 0
printf 'security_review_label: needs-nyx\n' >"$T/rl.yml"; printf 'security_sensitive_label: Needs-Nyx\n' >"$T/sl.yml"
RC=0; OUT="$(ENGSYS_MM_CONFIG="$T/rl.yml" bash "$HERE/mm-preflight.sh" --repo acme/app --pr 7 --config "$T/sl.yml" --security-verdict --security-key-file "$KEY" 2>&1)" || RC=$?
rc_is "…and so is one source's review label equal to another source's sensitive label" 1
has "  …naming it" "is also a security_sensitive_label"
printf 'security_review_label: security\nsecurity_sensitive_label: Security\n' >"$T/same.yml"
run --config "$T/same.yml" --security-verdict --security-key-file "$KEY"
rc_is "a review label equal to the sensitive label is refused (removing it would drop the requirement)" 1
has "  …as an unreadable config" "security_config_unreadable"
cd "$HERE"

echo "engsys#271: a ruleset's path-based required reviewers mark the PR operator-gated up front"
export MM_RULESET_CACHE_DIR="$T/rg-cache"
# keystone's main ruleset (13606201), as GET rules/branches/main returns it
cat >"$T/rules.json" <<'JSON'
[{"type":"deletion","ruleset_id":13606201,"parameters":{}},
 {"type":"pull_request","ruleset_id":13606201,"parameters":{"required_approving_review_count":0,"required_reviewers":[
   {"file_patterns":["infrastructure/**",".github/workflows/**",".claude/**","CLAUDE.md","**/CLAUDE.md","docs/architecture/adr/**",".gitleaks.toml"],"minimum_approvals":1,"reviewer":{"id":19613410,"type":"Team"}}]}}]
JSON
files_view() { # files_view <path>...: a clean PR changing these files
  view; jq --argjson f "$(printf '%s\n' "$@" | jq -R . | jq -s 'map({path: .})')" '.files = $f' "$T/view.json" >"$T/view.new" && mv "$T/view.new" "$T/view.json"
}
: >"$T/rules.calls"
files_view .claude/settings.json
run
rc_is "a pin PR (.claude/settings.json) still passes preflight" 0
has "  …marked gated by the ruleset" '"gated": true'
has "  …naming the ruleset" '"rulesetId": 13606201'
has "  …the reviewer team" '"id": 19613410'
has "  …and the matching file" '".claude/settings.json"'
files_view services/api/src/index.ts README.md
run
rc_is "a PR outside the rule's paths passes" 0
has "  …not gated" '"rulesetGate": {
    "gated": false
  }'
[ "$(wc -l <"$T/rules.calls" | tr -d ' ')" = 1 ] && ok "the rulesets were read once for both PRs (cached per repo and base)" || bad "the rulesets were read once" "$(cat "$T/rules.calls")"
files_view docs/architecture/adr/031-x.md services/x/CLAUDE.md
run
has "nested patterns match (ADRs, **/CLAUDE.md)" '"docs/architecture/adr/031-x.md"'
has "  …both files" '"services/x/CLAUDE.md"'
rm -rf "$T/rg-cache"; touch "$T/rules-fail"
files_view .claude/settings.json
run
rc_is "unreadable rulesets never fail the preflight" 0
has "  …and infer nothing" '"gated": false'
has "  …saying why" '"unreadable": "rulesets: gh: HTTP 403'
run
[ "$(grep -c rules "$T/rules.calls")" -ge 3 ] && ok "  …and a failure is not cached" || bad "  …and a failure is not cached" "$(cat "$T/rules.calls")"
rm -f "$T/rules-fail"; unset MM_RULESET_CACHE_DIR

echo "engsys#330: preflight fetches its own issue contract (CT-IG-30, NA-IG-7)"
BASE_SHA="$(printf 'c%.0s' $(seq 1 40))"
# ic_fixture <kind>: the gh stub's fixture for issue 1 of acme/app. The operator is `op` (id 42, listed in the operators file on the
# default branch); `mallory` (66) is an outsider. Kinds: trusted (schema 2, spec_refs feat.md#Goal, touches src/**), forged (the same
# block written by the outsider), bug (a trusted schema 2 bug with no spec_refs), gone (the issue read fails).
ic_fixture() {
  node - "$1" "$T/ic.json" <<'JS'
const fs = require('fs');
const [kind, out] = process.argv.slice(2);
const OPEN = ['<', '!-- engsys:', 'issue-meta'].join('');
const meta = (track, refs) => [OPEN, 'schema: 2', `track: ${track}`, 'touches:', '  - src/**', ...(refs ? ['spec_refs:', `  - ${refs}`] : []), '-->'].join('\n');
const user = (login, id) => ({ __typename: 'User', login, databaseId: id });
const author = kind === 'forged' ? user('mallory', 66) : user('op', 42);
const body = `${kind === 'bug' ? meta('bug', null) : meta('feature', 'docs/specs/feat.md#Goal')}\n\nDo the thing.`;
const issue = kind === 'gone' ? { __status: 502 } : { number: 1, title: 'Test issue', url: 'https://github.com/acme/app/issues/1', state: 'OPEN',
  createdAt: '2026-11-01T00:00:00Z', body, authorAssociation: kind === 'forged' ? 'NONE' : 'OWNER', lastEditedAt: null, author, userContentEdits: { totalCount: 0, nodes: [] } };
const graphql = { issue, 'comments:first': { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } };
const ops = 'operators: [op:42]\n';
const rest = { '/orgs/acme/teams/ops': { status: 403, json: { message: 'no' } }, '/user': { status: 200, json: { login: 'op', id: 42, type: 'User' } },
  '/repos/acme/app': { status: 200, json: { default_branch: 'main' } },
  '/repos/acme/app/contents/.claude/engsys-operators.yml?ref=main': { status: 200, json: { type: 'file', path: '.claude/engsys-operators.yml', size: ops.length, encoding: 'base64', content: Buffer.from(ops).toString('base64') } } };
fs.writeFileSync(out, JSON.stringify({ graphql, rest }));
JS
}
SPEC_TEXT=$'---\nspec_id: SPEC-2026-FEAT\ntier: M\nstatus: active\n---\n# Feat\n\n## Goal\n\nDo it.\n'
# files_json <path>...: one REST page of modified files
files_json() { printf '%s\n' "$@" | jq -R '{filename: ., status: "modified"}' | jq -s -c .; }
# files_range <from> <to> [path...]: one REST page of src/f<from>.ts … src/f<to>.ts, then the extra paths
files_range() { local a=() i; for ((i = $1; i <= $2; i++)); do a+=("src/f$i.ts"); done; shift 2; files_json "${a[@]}" "$@"; }
# pr_setup: the API's view of PR 7 (base BASE_SHA, head HEAD_SHA), one changed file, the spec on the base and the head
pr_setup() {
  rm -rf "$T/tree" "$T/contents-fail"; mkdir -p "$T/tree/$BASE_SHA/docs/specs" "$T/tree/$HEAD_SHA/docs/specs"
  printf '%s' "$SPEC_TEXT" >"$T/tree/$BASE_SHA/docs/specs/feat.md"
  printf '%s' "$SPEC_TEXT" >"$T/tree/$HEAD_SHA/docs/specs/feat.md"
  jq -n -c --arg b "$BASE_SHA" --arg h "$HEAD_SHA" --argjson n "${1:-1}" '{base: {sha: $b, repo: {full_name: "acme/app"}}, head: {sha: $h}, changed_files: $n}' >"$T/pull.json"
  printf 'ahead\n' >"$T/compare"
  files_json src/a.ts >"$T/files.json"
  : >"$T/gh.log"
}
CLONE="$T/clone"; mkdir -p "$CLONE"; git -C "$CLONE" init -q; git -C "$CLONE" remote add origin git@github.com:evil/other.git
export IC_STUB="$T/ic.json"

view; pr_setup; ic_fixture trusted
cd "$CLONE"
# decoys a session can write in its own clone: a recorded issue file naming other touches, an operator file naming the outsider
mkdir -p "$CLONE/tmp" "$CLONE/.claude"
printf '%s\n' '{"contract":{"meta":{"schema":"2","touches":["nothing/**"],"spec_refs":["docs/specs/feat.md#Goal"]},"metaSource":"body","ignored":[],"restrict":{"noExternal":false}}}' >"$CLONE/tmp/issue-1.json"
printf 'operators: [mallory:66]\n' >"$CLONE/.claude/engsys-operators.yml"
run --check-contract
rc_is "CT-IG-30: closing issue 1, trusted schema 2 meta, its spec on the base: ok (inside a clone of another repo with decoy files)" 0
has "  …the contract check ran" '"contractCheck"'
has "  …and says ok" '"status": "ok"'
has "  …reading the closing issue from the view" '"closingIssuesReferences"'
has "  …and the head branch" '"headRefName": "agent/1-x"'
case "$(cat "$T/gh.log")" in *"api -i -X GET /repos/acme/app/contents/.claude/engsys-operators.yml?ref=main"*) ok "  …the operator file was read from GitHub, not from the clone" ;; *) bad "  …the operator file was read from GitHub" "$(cat "$T/gh.log")" ;; esac
[ "$(cat "$CLONE/tmp/issue-1.json" | jq -r '.contract.meta.touches[0]')" = "nothing/**" ] && ok "  …and nothing was written into the clone" || bad "  …nothing written into the clone"
cd "$HERE"

printf 'Closes #1\n\n%s\nschema: 2\ntouches: ["**"]\nspec_refs: ["docs/specs/feat.md"]\n-->\n' "$(printf '<%s' '!-- engsys:issue-meta')" >"$T/forged-issue.md"
: >"$T/gh.log"
run --check-contract --issue-file "$T/forged-issue.md"
rc_is "CT-IG-30: the contract on plus --issue-file holding a forged trusted block: rc 1" 1
has "  …as issue_file_not_accepted" '"reason":"issue_file_not_accepted"'
[ ! -s "$T/gh.log" ] && ok "  …before any GitHub read" || bad "  …before any GitHub read" "$(cat "$T/gh.log")"
run --issue-file "$T/forged-issue.md"
rc_is "  …and --issue-file alone is refused too (it no longer turns on a lenient check)" 1
has "  …as issue_file_not_accepted" 'issue_file_not_accepted'
run
hasnt "the contract stays off without --check-contract" "contractCheck"

ic_fixture forged; run --check-contract
rc_is "an outsider's meta block is not trusted: missing_issue_meta" 1
has "  …by contract-check" '"status": "missing_issue_meta"'
ic_fixture gone; run --check-contract
rc_is "an issue that cannot be read fails the preflight" 1
has "  …as issue_fetch_failed" 'issue_fetch_failed'
ic_fixture trusted
CLOSING='[]' view; run --check-contract
rc_is "a PR that closes nothing has no contract: missing_issue_meta" 1
has "  …named" 'missing_issue_meta'
CLOSING='[{"number":1,"repository":{"name":"other","owner":{"login":"evil"}}}]' view; run --check-contract
rc_is "a closing reference to another repository's issue 1 is not this repository's issue 1" 1
has "  …missing_issue_meta" 'missing_issue_meta'
ic_fixture bug; view; run --check-contract
rc_is "a trusted schema 2 bug with no spec_refs passes until P6…" 0
has "  …with a visible bug_spec_deferred warning" 'bug_spec_deferred'
ic_fixture trusted; view

echo "engsys#330: spec presence and the full file list (CT-IG-31)"
pr_setup; rm "$T/tree/$BASE_SHA/docs/specs/feat.md"
run --check-contract
rc_is "CT-IG-31: a cited spec that is 404 at the base ref" 1
has "  …is spec_not_on_base" '"status": "spec_not_on_base"'
pr_setup; rm "$T/tree/$BASE_SHA/docs/specs/feat.md"
jq -n -c '[{filename:"src/a.ts",status:"modified"},{filename:"docs/specs/feat.md",status:"added"}]' >"$T/files.json"; jq -c '.changed_files = 2' "$T/pull.json" >"$T/p.new" && mv "$T/p.new" "$T/pull.json"
run --check-contract
rc_is "CT-IG-31: a PR that adds a file cited in its own spec_refs (present at the head, absent at the base)" 1
has "  …is spec_not_on_base" '"status": "spec_not_on_base"'
pr_setup; jq -n -c '[{filename:"src/a.ts",status:"modified"},{filename:"docs/specs/feat.md",status:"added"}]' >"$T/files.json"; jq -c '.changed_files = 2' "$T/pull.json" >"$T/p.new" && mv "$T/p.new" "$T/pull.json"
run --check-contract
rc_is "  …and when the base answers that it has the file, the PR's own 'added' still wins" 1
has "  …spec_not_on_base" '"status": "spec_not_on_base"'
pr_setup; jq -n -c '[{filename:"src/a.ts",status:"modified"},{filename:"docs/specs/feat.md",status:"modified"}]' >"$T/files.json"; jq -c '.changed_files = 2' "$T/pull.json" >"$T/p.new" && mv "$T/p.new" "$T/pull.json"
run --check-contract
rc_is "  …positive control: the same PR editing an existing cited spec is fine (an implicit touch)" 0

pr_setup 150
{ files_range 1 100; files_range 101 149 lib/page2-last.ts; } >"$T/files.json"
run --check-contract
rc_is "CT-IG-31: 150 changed files over 2 REST pages, the last on page 2 outside touches" 1
has "  …contract-check received the 150th path" '"lib/page2-last.ts"'
hasnt "  …and reports only that one" '"src/f100.ts"'
{ files_range 1 100; files_range 101 150; } >"$T/files.json"
run --check-contract
rc_is "  …positive control: 150 files, all declared" 0
case "$(cat "$T/gh.log")" in *"pulls/7/files?per_page=100 --paginate"*) ok "  …listed through the paginated REST endpoint" ;; *) bad "  …listed through the REST endpoint" "$(cat "$T/gh.log")" ;; esac
jq -c '.changed_files = 151' "$T/pull.json" >"$T/p.new" && mv "$T/p.new" "$T/pull.json"
run --check-contract
rc_is "a file list shorter than the PR's changed_files fails closed" 1
has "  …as file_list_unreadable" 'file_list_unreadable'
pr_setup; jq -n -c '[{filename:"src/new.ts",previous_filename:"lib/old.ts",status:"renamed"}]' >"$T/files.json"; run --check-contract
rc_is "a rename's old path counts as touched (it leaves lib/)" 1
has "  …undeclared_touches names it" '"lib/old.ts"'
pr_setup; jq -n -c '[{filename:"src/a\nb.ts",status:"modified"}]' >"$T/files.json"; run --check-contract
rc_is "a changed path with a line break fails closed (a newline-separated list could not carry it)" 1
has "  …as file_list_unreadable" 'file_list_unreadable'
touch "$T/files-fail"; pr_setup; touch "$T/files-fail"; run --check-contract
rc_is "an unreadable file list fails closed" 1
rm -f "$T/files-fail"

echo "engsys#330: the base and head come from the API; nothing else counts"
pr_setup; jq -c '.head.sha = "'"$OLD_SHA"'"' "$T/pull.json" >"$T/p.new" && mv "$T/p.new" "$T/pull.json"
run --check-contract
rc_is "a head that moved since the view fails closed" 1
has "  …as pr_head_moved" 'pr_head_moved'
pr_setup; jq -c '.base.sha = .head.sha' "$T/pull.json" >"$T/p.new" && mv "$T/p.new" "$T/pull.json"
run --check-contract
rc_is "a base equal to the head is refused (an empty diff)" 1
has "  …as base_not_before_head" 'base_not_before_head'
for st in behind identical; do
  pr_setup; printf '%s\n' "$st" >"$T/compare"
  run --check-contract
  rc_is "a head already in the base's history ($st) is refused" 1
  has "  …as base_not_before_head" 'base_not_before_head'
done
pr_setup; printf 'diverged\n' >"$T/compare"; run --check-contract
rc_is "  …positive control: a diverged head is fine" 0
pr_setup; printf 'surprise\n' >"$T/compare"; run --check-contract
rc_is "a compare status it does not know fails closed" 1
pr_setup; jq -c 'del(.base.sha)' "$T/pull.json" >"$T/p.new" && mv "$T/p.new" "$T/pull.json"; run --check-contract
rc_is "a pull request with no base commit fails closed" 1
pr_setup; touch "$T/contents-fail"; run --check-contract
rc_is "a spec read that fails for any reason but 404 fails closed" 1
has "  …as spec_snapshot_unreadable" 'spec_snapshot_unreadable'
pr_setup; printf 'symlink\n' >"$T/tree/$BASE_SHA/docs/specs/feat.md.type"; run --check-contract
rc_is "a cited spec that is a symlink at the base fails closed" 1
has "  …as spec_snapshot_unreadable" 'spec_snapshot_unreadable'
pr_setup; printf 'Z' >"$T/tree/$HEAD_SHA/docs/specs/feat.md"; run --check-contract
rc_is "the head's own copy of a spec is read at the head commit (a tier M edit passes)" 0
case "$(cat "$T/gh.log")" in *"contents/docs/specs/feat.md?ref=$BASE_SHA"*"contents/docs/specs/feat.md?ref=$HEAD_SHA"*) ok "  …both sides read by commit SHA, never a branch name" ;; *) bad "  …both sides read by SHA" "$(cat "$T/gh.log")" ;; esac

echo "engsys#330: fail closed when contract-check cannot run"
KIT="$T/kit"; mkdir -p "$KIT/skills/merge-monster/scripts"; cp "$HERE/mm-preflight.sh" "$KIT/skills/merge-monster/scripts/"; cp -R "$HERE/../../../lib" "$KIT/lib"
pr_setup; rm "$KIT/lib/contract-check.mjs"
RC=0; OUT="$(bash "$KIT/skills/merge-monster/scripts/mm-preflight.sh" --repo acme/app --pr 7 --check-contract 2>&1)" || RC=$?
rc_is "a missing contract-check.mjs fails the preflight, never skips the check" 1
has "  …as contract_check_unavailable" 'contract_check_unavailable'
rm -rf "$KIT"
pr_setup; view; run
hasnt "no contract path without --check-contract: no pulls/N read" "pulls/7"

echo "$pass passed, $fail failed."
[ "$fail" = 0 ]
