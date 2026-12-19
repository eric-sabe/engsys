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

# A real origin (engsys#346: preflight fetches the PR head and every contained tip into its own mirror): a bare repository at
# $T/origin/acme/app.git whose default branch is trunk (no script may assume main), the PR's base on trunk and its head on
# agent/1-x and refs/pull/7/head. BASE_SHA and HEAD_SHA are those commits. Test git never reads or writes a real config.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_PREFIX GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_NAMESPACE XDG_CACHE_HOME
tgit() { GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=t \
  GIT_COMMITTER_EMAIL=t@example.com GIT_MERGE_AUTOEDIT=no git -c init.defaultBranch=trunk -c advice.detachedHead=false "$@"; }
ORIGIN="$T/origin/acme/app.git"; W="$T/work"
tgit init -q --bare "$ORIGIN"; tgit init -q "$W"
printf 'app\n' >"$W/README.md"; tgit -C "$W" add -A; tgit -C "$W" commit -q -m base
BASE_SHA="$(tgit -C "$W" rev-parse HEAD)"
tgit -C "$W" checkout -q -b agent/1-x; mkdir -p "$W/src"; printf 'export const a = 1;\n' >"$W/src/a.ts"; tgit -C "$W" add -A; tgit -C "$W" commit -q -m head
HEAD_SHA="$(tgit -C "$W" rev-parse HEAD)"
tgit -C "$W" push -q "$ORIGIN" trunk agent/1-x "$HEAD_SHA:refs/pull/7/head"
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
# #422: GitHub's recorded renderings of the PR bodies below (tests/fixtures/co-commit-render/README.md). pr_body <markdown> sets
# the view's body and pulls/7's body_html to that body as GitHub renders it, as the API returns them.
RENDERS="$HERE/../../../../tests/fixtures/co-commit-render/renders.json"
pr_body() {
  jq --arg b "$1" '.body = $b' "$T/view.json" >"$T/v.new" && mv "$T/v.new" "$T/view.json"
  # shellcheck disable=SC2016 # $r and $b are jq variables, not shell ones
  jq --arg b "$1" --slurpfile r "$RENDERS" '.body_html = ($r[0].renders[$b] // error("no recorded rendering for this body"))' "$T/pull.json" >"$T/p.new" && mv "$T/p.new" "$T/pull.json"
}
cat >"$T/bin/gh" <<'SH'
#!/usr/bin/env bash
echo "$*" >>"$FAKE/gh.log"
# the one test that runs against another repository name sees the same PR
set -- "$1" "${2/repos\/other\/repo\//repos/acme/app/}" "${@:3}"
case "$1 $2" in
  "pr view") cat "$FAKE/view.json" ;;
  "api repos/acme/app") cat "$FAKE/clone_url" 2>/dev/null || echo "$FAKE/origin/acme/app.git" ;;   # --jq .clone_url: the bare origin
  "api repos/acme/app/rules/branches/main")
    echo "rules" >>"$FAKE/rules.calls"
    [ -f "$FAKE/rules.json" ] && [ ! -f "$FAKE/rules-fail" ] || { echo "gh: HTTP 403 Resource not accessible" >&2; exit 1; }
    jq -c '.[]' "$FAKE/rules.json" ;;
  "api graphql")
    case "$*" in *"issue(number"*) exec node "$IC_STUB_JS" "$@" ;; esac
    case "$*" in *lastEditedAt*)   # engsys#220 review: each comment's edit state, as GraphQL reports it
      [ ! -f "$FAKE/edits-fail" ] || { echo "gh: HTTP 502 Bad Gateway" >&2; exit 1; }
      cat "$FAKE/edits.json"; exit 0 ;; esac
    echo '{"nodes":[]}' ;;
  "api -i") exec node "$IC_STUB_JS" "$@" ;;
  "api repos/acme/app/pulls/7/files"*) [ ! -f "$FAKE/files-fail" ] || { echo "gh: HTTP 502" >&2; exit 1; }; cat "$FAKE/files.json" ;;
  "api repos/acme/app/pulls/7")
    [ ! -f "$FAKE/files-fail" ] || { echo "gh: HTTP 502" >&2; exit 1; }
    case "$*" in
      *--jq*) echo "$(cat "$FAKE/changed") $(cat "$FAKE/headsha")" ;;
      *) if [ -f "$FAKE/term-at-pull" ]; then   # TERM the preflight (this gh's parent) at the Nth full read of pulls/7
           c=$(( $(cat "$FAKE/pull.count" 2>/dev/null || echo 0) + 1 )); echo "$c" >"$FAKE/pull.count"
           [ "$c" != "$(cat "$FAKE/term-at-pull")" ] || kill -TERM "$PPID"
         fi
         if [ -f "$FAKE/pull.json" ]; then
           cat "$FAKE/pull.json"
           # a push after this read: the next read is another document
           [ ! -f "$FAKE/pull.next.json" ] || mv "$FAKE/pull.next.json" "$FAKE/pull.json"
         else
           # no PR set up: the API's view of the PR the early tests describe (head = headsha, as many files as `changed` says)
           jq -n -c --arg b "$BASE_SHA" --arg h "$(cat "$FAKE/headsha")" --argjson n "$(cat "$FAKE/changed")" \
             '{base: {sha: $b, ref: "trunk", repo: {full_name: "acme/app"}}, head: {sha: $h, ref: "agent/1-x", repo: {full_name: "acme/app"}}, changed_files: $n, user: {login: "app[bot]", id: 99, type: "Bot"}}'
         fi ;;
    esac ;;
  "api repos/acme/app/compare/"*) cat "$FAKE/compare" 2>/dev/null || echo ahead ;;
  "api repos/acme/app/issues/7/comments"*)   # engsys#220: the REST comments, with the author fields GitHub sets
    [ ! -f "$FAKE/comments-fail" ] || { echo "gh: HTTP 502 Bad Gateway" >&2; exit 1; }
    cat "$FAKE/comments.json" ;;
  "api repos/acme/app/contents/"*)
    c="${2#repos/acme/app/contents/}"; ref="${c##*\?ref=}"; c="${c%%\?*}"
    c="$(printf '%b' "${c//%/\\x}")"   # the path arrives percent-encoded, one segment at a time
    [ ! -f "$FAKE/contents-fail" ] || { echo "gh: HTTP 502 Bad Gateway" >&2; exit 1; }
    [ ! -f "$FAKE/tree/$ref/$c.fail" ] || { echo "gh: HTTP $(cat "$FAKE/tree/$ref/$c.fail") (https://api.github.com)" >&2; exit 1; }
    [ -f "$FAKE/tree/$ref/$c" ] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
    t=file; [ ! -f "$FAKE/tree/$ref/$c.type" ] || t="$(cat "$FAKE/tree/$ref/$c.type")"
    # a `.path` file beside it names the path the answer gives: GitHub answers a symlink to a regular file with the TARGET's object
    pp="$c"; [ ! -f "$FAKE/tree/$ref/$c.path" ] || pp="$(cat "$FAKE/tree/$ref/$c.path")"
    # the content goes to jq from a file, never as an argument (a blob over 1 MiB would exceed the argument size limit)
    base64 <"$FAKE/tree/$ref/$c" >"$FAKE/contents.b64"
    jq -n -c --arg p "$pp" --arg t "$t" --rawfile c "$FAKE/contents.b64" --argjson n "$(wc -c <"$FAKE/tree/$ref/$c" | tr -d ' ')" \
      '{type: $t, path: $p, size: $n, encoding: "base64", content: $c}' ;;
  *) echo "fake gh: unexpected $*" >&2; exit 2 ;;
esac
SH
chmod +x "$T/bin/gh"
export FAKE="$T" FLEET_GH="$T/bin/gh" IC_STUB_JS BASE_SHA
printf '%s\n' "$HEAD_SHA" >"$T/headsha"
# the defaults of every test below until a PR is set up: one changed file, as the API lists it
printf '[{"filename":"src/a.ts","status":"modified"}]\n' >"$T/files.json"; printf '1\n' >"$T/changed"
mkdir -p "$T/cfg0" "$T/home"; export CLAUDE_CONFIG_DIR="$T/cfg0" HOME="$T/home"; unset FLEET_CLAUDE_CONFIG_DIR ENGSYS_CONFIG_DIR_SESSIONS ENGSYS_MM_CONFIG   # hermetic: no real plugin install is looked at for a fleet config
unset FLEET_STATE GH_APP_ENV_FILE

# ic_fixture <kind>: the gh stub's fixture for issue 1 of acme/app. The operator is `op` (id 42); `mallory` (66) is an outsider.
# Kinds: trusted (schema 2, spec_refs feat.md#Goal, touches src/**), forged (the same block written by the outsider), bug (a trusted
# schema 2 bug with no spec_refs), gone (the issue read fails), docsonly (touches docs/**), legacy (a trusted schema 1 block).
# $IC_OPS: file (default: operators [op:42] in .claude/engsys-operators.yml on the default branch), none (no file: the gh user, op, is
# the sole operator), nouser (no file, and GET /user fails), team (operators_team acme/ops, op active), empty (operators: []).
# $IC_MM: the text of .claude/merge-monster.yml on the default branch, if any.
ic_fixture() {
  node - "$1" "$T/ic.json" <<'JS'
const fs = require('fs');
const [kind, out] = process.argv.slice(2);
const OPEN = ['<', '!-- engsys:', 'issue-meta'].join('');
const meta = (track, refs, touches) => [OPEN, `schema: ${kind === 'legacy' ? 1 : 2}`, `track: ${track}`, 'touches:', `  - ${touches}`, ...(refs ? ['spec_refs:', `  - ${refs}`] : []), '-->'].join('\n');
const user = (login, id) => ({ __typename: 'User', login, databaseId: id });
const author = kind === 'forged' ? user('mallory', 66) : user('op', 42);
const BUG_SPEC = [['<', '!-- engsys:', 'bug-spec -->'].join(''), '### Root cause', 'r', '### Fix', 'f', '### Out of scope', 'o', '### Regression test', 'CT-FOO-01', ['<', '!-- /engsys:', 'bug-spec -->'].join('')].join('\n');
const body = `${kind === 'bug' || kind === 'bugspec' ? meta('bug', null, 'src/**') : meta('feature', 'docs/specs/feat.md#Goal', kind === 'docsonly' ? 'docs/**' : 'src/**')}\n\nDo the thing.${kind === 'bugspec' ? `\n\n${BUG_SPEC}` : ''}`;
const issue = kind === 'gone' ? { __status: 502 } : { number: 1, title: 'Test issue', url: 'https://github.com/acme/app/issues/1', state: 'OPEN',
  createdAt: '2026-11-01T00:00:00Z', body, authorAssociation: kind === 'forged' ? 'NONE' : 'OWNER', lastEditedAt: null, author, userContentEdits: { totalCount: 0, nodes: [] } };
const graphql = { issue, 'comments:first': { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } };
const file = (p, text) => ({ status: 200, json: { type: 'file', path: p, size: Buffer.byteLength(text), encoding: 'base64', content: Buffer.from(text).toString('base64') } });
const mode = process.env.IC_OPS || 'file';
const rest = { '/orgs/acme/teams/ops': { status: 403, json: { message: 'no' } }, '/user': { status: 200, json: { login: 'op', id: 42, type: 'User' } },
  '/repos/acme/app': { status: 200, json: { default_branch: 'main' } } };
if (mode === 'file') rest['/repos/acme/app/contents/.claude/engsys-operators.yml?ref=main'] = file('.claude/engsys-operators.yml', 'operators: [op:42]\n');
if (mode === 'empty') rest['/repos/acme/app/contents/.claude/engsys-operators.yml?ref=main'] = file('.claude/engsys-operators.yml', 'operators: []\n');
if (mode === 'team') {
  rest['/repos/acme/app/contents/.claude/engsys-operators.yml?ref=main'] = file('.claude/engsys-operators.yml', 'operators_team: acme/ops\n');
  rest['/orgs/acme/teams/ops/memberships/op'] = { status: 200, json: { state: 'active' } };
}
if (mode === 'nouser') rest['/user'] = { status: 403, json: { message: 'Resource not accessible by integration' } };
if (process.env.IC_MM) rest['/repos/acme/app/contents/.claude/merge-monster.yml?ref=main'] = file('.claude/merge-monster.yml', process.env.IC_MM);
fs.writeFileSync(out, JSON.stringify({ graphql, rest }));
JS
}
ic_fixture trusted; export IC_STUB="$T/ic.json"   # every preflight reads the operator and merge config sources from GitHub

# sign <key> <sha> <verdict> <text> [minutes-ago] → a comment body on stdout, signed by the real library
sign() {
  node --input-type=module -e '
    import fs from "node:fs";
    import { readKeyFile, signVerdict } from "'"$SV"'";
    process.stdout.write(signVerdict({ key: readKeyFile(process.argv[1]), repo: "acme/app", pr: 7, sha: process.argv[2], verdict: process.argv[3], reviewText: process.argv[4], now: () => Date.now() - Number(process.argv[5] || 0) * 60000 }));
  ' "$1" "$2" "$3" "$4" "${5:-0}"
}
ISSUE_1_CLOSING='[{"number":1,"repository":{"name":"app","owner":{"login":"acme"}}}]'
DEFAULT_CLOSING='[]'   # the early tests close nothing; the engsys#330 section below closes issue 1
# view <comment body>... → writes $T/view.json with one comment per argument
view() {
  local arr="[]" b
  for b in "$@"; do arr="$(jq -c --arg b "$b" '. + [{body:$b, createdAt:"2026-10-19T10:00:00Z", author:{login:"app[bot]"}}]' <<<"$arr")"; done
  # headRefName (default agent/1-x) and closingIssuesReferences (default: issue 1) are what the contract path reads (engsys#330)
  jq -n --argjson c "$arr" --arg h "$HEAD_SHA" --argjson LBL "${LABELS:-[]}" --arg br "${HEAD_REF:-agent/1-x}" \
    --argjson cl "${CLOSING:-$DEFAULT_CLOSING}" \
    --arg u "${VIEW_UPDATED:-}" \
    '{isDraft:false,mergeable:"MERGEABLE",mergeStateStatus:"CLEAN",baseRefName:"main",headRefName:$br,headRefOid:$h,body:"Closes #1",comments:$c,files:[],commits:[],labels:$LBL,closingIssuesReferences:$cl}
     + (if $u == "" then {} else {updatedAt: $u} end)' >"$T/view.json"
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
echo "engsys#369 review: ready_requirements.security_verdict_key_file names the key (mm-act's preflight passes no key flag)"
KCFG="$T/mm-key.yml"; KCFG2="$T/mm-key2.yml"; KCFG3="$T/mm-key3.yml"
printf 'repo: acme/app\nready_requirements:\n  signed_security_verdict: true\n  security_verdict_key_file: %s\n' "$KEY" >"$KCFG"
printf 'repo: acme/app\nready_requirements:\n  security_verdict_key_file: %s\n' "$OTHER_KEY" >"$KCFG2"
printf 'repo: acme/app\nready_requirements:\n  signed_security_verdict: true\n  security_verdict_key_file: keys/verdict.key\n' >"$KCFG3"
files README.md; view "$GOOD"
run --config "$KCFG"
rc_is "the key named only in the config, no flag and no FLEET_STATE: the signed PASS is checked with it" 0
has "  …verified, signed for the head" 'signed_pass_for_head'
ENGSYS_MM_CONFIG="$KCFG2" run --config "$KCFG"
rc_is "two configs naming different key files: rc 1" 1
has "  …security_config_unreadable, naming both" "security_verdict_key_file is"
run --config "$KCFG3"
rc_is "a relative key path in the config: rc 1" 1
has "  …security_config_unreadable" "must be an absolute path"
run --config "$KCFG" --security-key-file "$OTHER_KEY"
rc_is "--security-key-file still wins over the config: a verdict signed with another key does not pass" 1
mkdir -p "$T/kcwd/.claude"; printf 'repo: acme/app\nready_requirements:\n  signed_security_verdict: true\n  security_verdict_key_file: %s\n' "$OTHER_KEY" >"$T/kcwd/.claude/merge-monster.yml"
view "$(sign "$OTHER_KEY" "$HEAD_SHA" PASS 'No findings.')"
RC=0; OUT="$(cd "$T/kcwd" && bash "$HERE/mm-preflight.sh" --repo acme/app --pr 7 2>&1)" || RC=$?
rc_is "the working directory's config cannot name the key: a PASS signed with the key it names is not checked (rc 1)" 1
has "  …security_verdict_unconfigured" "security_verdict_unconfigured"
printf 'repo: acme/app\nready_requirements:\n  signed_security_verdict: true\n  security_verdict_key_file: [a, b]\n' >"$T/mm-key4.yml"
view "$GOOD"; run --config "$T/mm-key4.yml"
rc_is "a key file that is not a string: rc 1" 1
has "  …not a path" "security_verdict_key_file in $T/mm-key4.yml is not a path"
# the reader itself (KF_JS, run directly): a failure names its cause, never node's stack location
KF_JS="$(awk "/^KF_JS='\$/ { f = 1; next } f && /^'\$/ { exit } f" "$HERE/mm-preflight.sh")"
if [ -n "$KF_JS" ]; then ok "the key reader is found in mm-preflight.sh"; else bad "the key reader is found in mm-preflight.sh"; fi
RC=0; OUT="$(node -e "$KF_JS" "$T/no-such-dir/yaml.cjs" "$KCFG" 2>&1 >/dev/null)" || RC=$?
rc_is "  …a missing parser: exit 1" 1
has "  …saying Cannot find module" "Cannot find module"
hasnt "  …not node's stack location" "node:internal"
RC=0; OUT="$(node -e "$KF_JS" "$HERE/../../../lib/yaml.cjs" "$T/no-such.yml" 2>&1 >/dev/null)" || RC=$?
rc_is "  …a config it cannot read: exit 1" 1
has "  …saying ENOENT" "ENOENT"
hasnt "  …not node's stack location" "node:fs"
RC=0; OUT="$(node -e "$KF_JS" "$HERE/../../../lib/yaml.cjs" "$T/mm-key4.yml" 2>&1)" || RC=$?
rc_is "  …a key that is not a string: exit 3, outside the catch" 3
RC=0; OUT="$(node -e "$KF_JS" "$HERE/../../../lib/yaml.cjs" "$KCFG" 2>&1)" || RC=$?
rc_is "  …a key that is set: exit 0" 0
if [ "$OUT" = "$KEY" ]; then ok "  …printing the path"; else bad "  …printing the path" "$OUT"; fi

echo "engsys#220: ready_requirements.security_verdict_app accepts a verdict only from the security App's bot"
# rest <app slug> <app id> <body>... writes $T/comments.json: one REST comment per body, posted (as GitHub reports it) by that App's
# bot, with ids 501, 502, ...; and $T/edits.json, GraphQL's edit state of each: never edited, except the 1-based positions in
# $REST_EDITED (lastEditedAt set) and $REST_CREATED_EDIT (includesCreatedEdit), and none for the positions in $REST_UNLISTED.
rest() {
  local slug="$1" id="$2" arr="[]" nodes="[]" b n=0; shift 2
  for b in "$@"; do
    n=$((n + 1))
    arr="$(jq -c --arg b "$b" --arg s "$slug" --argjson i "$id" --argjson c "$((500 + n))" '. + [{id:$c, body:$b, created_at:"2026-10-19T10:00:00Z",
      updated_at:"2026-10-19T10:00:00Z", user:{login:($s + "[bot]"), type:"Bot", id:(90000 + $i)}, performed_via_github_app:{id:$i, slug:$s, name:$s}}]' <<<"$arr")"
    case " ${REST_UNLISTED:-} " in *" $n "*) continue ;; esac
    local le=null ce=false
    case " ${REST_EDITED:-} " in *" $n "*) le='"2026-10-19T11:00:00Z"' ;; esac
    case " ${REST_CREATED_EDIT:-} " in *" $n "*) ce=true ;; esac
    nodes="$(jq -c --argjson c "$((500 + n))" --argjson le "$le" --argjson ce "$ce" '. + [{databaseId:$c, lastEditedAt:$le, includesCreatedEdit:$ce}]' <<<"$nodes")"
  done
  printf '%s\n' "$arr" >"$T/comments.json"
  jq -n -c --argjson n "$nodes" '{data:{repository:{pullRequest:{comments:{pageInfo:{hasNextPage:false, endCursor:null}, nodes:$n}}}}}' >"$T/edits.json"
}
ACFG="$T/mm-app.yml"
printf 'repo: acme/app\nready_requirements:\n  security_verdict_key_file: %s\n  security_verdict_app: acme-security\n  security_verdict_app_id: 3001\n' "$KEY" >"$ACFG"
files README.md; view "$GOOD"
rest acme-security 3001 "$GOOD"; : >"$T/gh.log"
run --config "$ACFG"
rc_is "positive control: a signed PASS posted by the security App's bot passes (the App alone turns the check on)" 0
has "  …verified" '"state": "verified"'
grep -q 'issues/7/comments' "$T/gh.log" && ok "  …the comments were read over REST" || bad "  …the comments were read over REST" "$(cat "$T/gh.log")"
rest acme-fleet 2002 "$GOOD"
run --config "$ACFG"
rc_is "the same signed PASS posted with the shared fleet App token is rejected" 1
has "  …as verdict_not_from_security_app" "verdict_not_from_security_app"
hasnt "  …never as verified" '"state": "verified"'
files "services/dashboard/app/(auth)/login/page.tsx"
printf 'security_sensitive_globs:\n  - services/dashboard/app/(auth)/**\n' >>"$ACFG"
run --config "$ACFG"
rc_is "…and on a PR that requires a verdict it asks for a review (exit 3), it never passes" 3
has "  …no_valid_verdict" "no_valid_verdict"
rest acme-security 3001 "$GOOD"
run --config "$ACFG"
rc_is "  …the security App's PASS satisfies the requirement (positive control)" 0
rest acme-security 3001 "$UNSIGNED"
run --config "$ACFG"
rc_is "the HMAC stays a second layer: an unsigned PASS from the security App's bot does not satisfy it" 3
files README.md
rest acme-security 3001 "$(sign "$OTHER_KEY" "$HEAD_SHA" PASS 'No findings.')"
run --config "$ACFG"
rc_is "  …nor one signed with another key" 1
has "  …forged_or_unsigned" "forged_or_unsigned"
rest acme-security 4004 "$GOOD"
run --config "$ACFG"
rc_is "an App with the same slug but another id is rejected" 1
rest acme-security 3001 "$GOOD"; touch "$T/comments-fail"
run --config "$ACFG"
rc_is "an unreadable comment list fails closed" 1
has "  …security_verdict_comments_unreadable" "security_verdict_comments_unreadable"
rm -f "$T/comments-fail"
printf 'repo: acme/app\nready_requirements:\n  security_verdict_app: acme-other\n' >"$T/mm-app2.yml"
ENGSYS_MM_CONFIG="$T/mm-app2.yml" run --config "$ACFG"
rc_is "two configs naming different security Apps: rc 1" 1
has "  …security_config_unreadable, naming both" "the security App is"
for bad in 'acme-security[bot]' '[a, b]' '-x'; do
  printf 'repo: acme/app\nready_requirements:\n  security_verdict_key_file: %s\n  security_verdict_app: %s\n' "$KEY" "$bad" >"$T/mm-app3.yml"
  run --config "$T/mm-app3.yml"
  rc_is "security_verdict_app '$bad' is refused (rc 1)" 1
  has "  …not an App slug" "not an App slug"
done
printf 'repo: acme/app\nready_requirements:\n  security_verdict_key_file: %s\n  security_verdict_app_id: 3001\n' "$KEY" >"$T/mm-app4.yml"
run --config "$T/mm-app4.yml"
rc_is "an App id without an App slug is refused (rc 1)" 1
printf 'repo: acme/app\nready_requirements:\n  security_verdict_key_file: %s\n  security_verdict_app: acme-security\n  security_verdict_app_id: x\n' "$KEY" >"$T/mm-app5.yml"
run --config "$T/mm-app5.yml"
rc_is "an App id that is not a number is refused (rc 1)" 1
mkdir -p "$T/acwd/.claude"; printf 'repo: acme/app\nready_requirements:\n  security_verdict_app: acme-fleet\n' >"$T/acwd/.claude/merge-monster.yml"
rest acme-security 3001 "$GOOD"; view "$GOOD"
RC=0; OUT="$(cd "$T/acwd" && bash "$HERE/mm-preflight.sh" --repo acme/app --pr 7 --config "$KCFG" 2>&1)" || RC=$?
rc_is "the working directory's config cannot name the security App (it would pick who a verdict is trusted from)" 0
hasnt "  …so no author check ran" "verdict_not_from_security_app"
echo "engsys#220 review: a security-bot verdict that was ever edited fails the gate (GitHub keeps the original author on an edit)"
files README.md; view "$GOOD"
REST_EDITED=1 rest acme-security 3001 "$GOOD"
run --config "$ACFG"
rc_is "the bot's comment, edited into a validly signed PASS, is rejected" 1
has "  …as verdict_comment_edited" "verdict_comment_edited"
hasnt "  …never as verified" '"state": "verified"'
grep -q 'lastEditedAt' "$T/gh.log" && ok "  …the edit state was read over GraphQL" || bad "  …the edit state was read over GraphQL" "$(tail -3 "$T/gh.log")"
REST_CREATED_EDIT=1 rest acme-security 3001 "$GOOD"
run --config "$ACFG"
rc_is "includesCreatedEdit alone also counts as edited" 1
has "  …verdict_comment_edited" "verdict_comment_edited"
FIND_SEC="$(sign "$KEY" "$HEAD_SHA" FINDINGS 'Finding: F1.' 5)"
REST_EDITED=2 rest acme-security 3001 "$(sign "$KEY" "$HEAD_SHA" PASS 'No findings.' 60)" "$FIND_SEC"
run --config "$ACFG"
rc_is "an edit to a later FINDINGS cannot revive an earlier PASS" 1
has "  …verdict_comment_edited" "verdict_comment_edited"
REST_UNLISTED=1 rest acme-security 3001 "$GOOD"
run --config "$ACFG"
rc_is "a comment GraphQL does not list (edit state unknown) fails closed" 1
has "  …verdict_edit_state_unknown" "verdict_edit_state_unknown"
rest acme-security 3001 "$GOOD"; touch "$T/edits-fail"
run --config "$ACFG"
rc_is "an unreadable edit state fails closed" 1
has "  …security_verdict_comments_unreadable" "security_verdict_comments_unreadable"
rm -f "$T/edits-fail"
echo '{"data":null,"errors":[{"message":"x"}]}' >"$T/edits.json"
run --config "$ACFG"
rc_is "a GraphQL error answer fails closed" 1
has "  …security_verdict_comments_unreadable" "security_verdict_comments_unreadable"
rest acme-security 3001 "$GOOD"
run --config "$ACFG"
rc_is "positive control: the same comment, never edited, passes" 0
has "  …verified" '"state": "verified"'
echo "engsys#220: unset everywhere, the verdict check is the one from before"
rest acme-fleet 2002 "$GOOD"; : >"$T/gh.log"
run --config "$KCFG"
rc_is "a signed PASS from the fleet App's bot passes as before" 0
grep -q 'issues/7/comments' "$T/gh.log" && bad "  …and no REST comment read happens" "$(cat "$T/gh.log")" || ok "  …and no REST comment read happens"
view
view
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
# (engsys#331 review: a list that is not the whole PR cannot say whether a spec was touched, so the spec gate fails it closed
# before the verdict's exit 3; before that, the security gate required the verdict here)
rc_is "more than 3000 changed files cannot be listed in full: the preflight fails closed" 1
has "  …naming the reason" "file_list_unreadable"
view "$GOOD"
run --config "$CFG" --security-key-file "$KEY"
rc_is "…and a signed PASS does not change that" 1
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
if [ "$RC" = 0 ] && [ "$OUT" = "$(printf 'security-verdict\nsecurity-sensitive-globs\nsecurity-review-request\nruleset-review-gates\ncontained-branch\nbug-regression-test\nbug-sensitive-globs')" ]; then ok "--capabilities reports the tokens the fleet probes for"; else bad "capabilities tokens" "$OUT"; fi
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
eq_out "…and prints exactly the seven tokens, one per line" "$(printf 'security-verdict\nsecurity-sensitive-globs\nsecurity-review-request\nruleset-review-gates\ncontained-branch\nbug-regression-test\nbug-sensitive-globs')"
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
  jq -n -c --arg b "$BASE_SHA" --arg h "$HEAD_SHA" --argjson n "${1:-1}" '{base: {sha: $b, ref: "trunk", repo: {full_name: "acme/app"}}, head: {sha: $h, ref: "agent/1-x", repo: {full_name: "acme/app"}}, changed_files: $n, user: {login: "app[bot]", id: 99, type: "Bot"}}' >"$T/pull.json"
  printf 'ahead\n' >"$T/compare"
  files_json src/a.ts >"$T/files.json"
  : >"$T/gh.log"
}
CLONE="$T/clone"; mkdir -p "$CLONE"; git -C "$CLONE" init -q; git -C "$CLONE" remote add origin git@github.com:evil/other.git
CLOSING="$ISSUE_1_CLOSING"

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
has "the contract turns itself on for a closing issue with trusted schema 2 meta: no flag needed" '"contractCheck"'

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
rc_is "a trusted schema 2 bug with no spec_refs and no bug spec fails (P6, CT-IG-40)…" 1
has "  …as bug_spec_missing" '"status": "bug_spec_missing"'
ic_fixture bugspec; view; run --check-contract
rc_is "a trusted bug spec whose regression id no added line holds fails at the merge gate (engsys#376; until P9 a warning)" 1
has "  …as regression_test_missing" 'regression_test_missing'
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
rc_is "a base equal to the head is refused" 1
case "$OUT" in *base_not_before_head*|*"is not in the base branch's history"*) ok "  …as base_not_before_head, or (P9, the head being off the base branch) a base outside the base branch's history" ;;
  *) bad "  …as base_not_before_head" "$OUT" ;; esac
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

echo "engsys#331 CT-IG-32: spec-only PRs are classified from the API, validated at the head SHA, and operator-gated (NA-IG-9)"
# runj [args]: like run, but the snapshot alone (stdout) is $JOUT and stderr is kept apart; jq_is checks one field of it
runj() { RC=0; JOUT="$(bash "$HERE/mm-preflight.sh" --repo acme/app --pr 7 "$@" 2>"$T/stderr")" || RC=$?; OUT="$JOUT"$'\n'"$(cat "$T/stderr")"; }
jq_is() { local got; got="$(jq -r "$2" <<<"$JOUT" 2>/dev/null || echo '<not json>')"; if [ "$got" = "$3" ]; then ok "$1"; else bad "$1 (got $got, want $3)" "$OUT"; fi; }
SPEC_VALID=$'---\nspec_id: SPEC-2026-A\nstatus: active\ntier: X\nowners: [isabelle]\ngenerated: 2026-12-01\n---\n# A\n\n## Goal\n\nx\n'
SPEC_NOGEN=$'---\nspec_id: SPEC-2026-A\nstatus: active\ntier: X\nowners: [isabelle]\n---\n# A\n\n## Goal\n\nx\n'
blob() { mkdir -p "$T/tree/$1/$(dirname "$2")"; printf '%s' "$3" >"$T/tree/$1/$2"; }   # blob <sha> <path> <text>
# spec_pr <status> <path>: a PR that changes only that spec and closes nothing, the file at the base and the head set by the caller
spec_pr() { pr_setup 1; jq -n -c --arg p "$2" --arg s "$1" '[{filename:$p,status:$s}]' >"$T/files.json"; CLOSING='[]' view; }
SAVED_CLOSING="$CLOSING"; CLOSING='[]'

spec_pr modified docs/specs/a.md; blob "$BASE_SHA" docs/specs/a.md "$SPEC_VALID"; blob "$HEAD_SHA" docs/specs/a.md "$SPEC_VALID"
runj
rc_is "CT-IG-32: a PR touching only docs/specs/a.md and closing nothing passes preflight (no flags)" 0
jq_is "  …is spec_only and gated" '.specGate.kind + " " + (.specGate.gated|tostring)' "spec_only true"
jq_is "  …naming the file and the head it was judged at" '.specGate.files[0] + " " + .specGate.head' "docs/specs/a.md $HEAD_SHA"
jq_is "  …merged by the gate (an App bot wrote it)" '.specGate.mergeBy' gate
jq_is "  …the contract skipped" 'has("contractCheck")' false
hasnt "  …and nothing in the output says ok: true" '"ok":true'
hasnt "  …nor \"ok\": true" '"ok": true'
case "$(cat "$T/gh.log")" in *"contents/docs/specs/a.md?ref=$HEAD_SHA"*) ok "  …the validator read the spec at the head SHA" ;; *) bad "  …the validator read the spec at the head SHA" "$(cat "$T/gh.log")" ;; esac
case "$(cat "$T/gh.log")" in *"issue(number"*|*"api -i -X GET /repos/acme/app/issues"*) bad "  …no issue was fetched" ;; *) ok "  …no issue was fetched" ;; esac
runj --check-contract
jq_is "  …--check-contract does not bring the contract back" '.specGate.kind + " " + (has("contractCheck")|tostring)' "spec_only false"
IC_MM=$'ready_requirements:\n  sdd_contract: true\n' ic_fixture trusted
runj
jq_is "  …nor does sdd_contract: true; the gate has no opt-in (rc 0, gated)" '(.specGate.gated|tostring) + " " + (has("contractCheck")|tostring)' "true false"
ic_fixture trusted

echo "  new violations fail; pre-existing ones are warnings"
spec_pr modified docs/specs/a.md; blob "$BASE_SHA" docs/specs/a.md "$SPEC_VALID"; blob "$HEAD_SHA" docs/specs/a.md "${SPEC_VALID/status: active/status: done}"
runj
rc_is "CT-IG-32: status: done added fails on the new violation" 1
has "  …as spec_frontmatter_invalid" 'spec_frontmatter_invalid'
has "  …naming the path" 'docs/specs/a.md'
has "  …and the error" 'status: must be one of'
spec_pr modified docs/specs/a.md; blob "$BASE_SHA" docs/specs/a.md "$SPEC_VALID"; blob "$HEAD_SHA" docs/specs/a.md "${SPEC_VALID/status: active/status: active$'\n'status: shipped}"
runj
rc_is "#332: a head spec with a second status: line fails the same way (preflight and land-spec share the validator)" 1
has "  …as spec_frontmatter_invalid" 'spec_frontmatter_invalid'
has "  …naming the duplicate key" 'status: duplicate_frontmatter_key'
spec_pr modified docs/specs/a.md; blob "$BASE_SHA" docs/specs/a.md "$SPEC_NOGEN"; blob "$HEAD_SHA" docs/specs/a.md "${SPEC_NOGEN/x$'\n'/y$'\n'}"
runj
rc_is "CT-IG-32: an edit to an old spec whose base already lacks generated is only a warning" 0
jq_is "  …still gated" '.specGate.gated' true
jq_is "  …and says so in specGate.warnings" '.specGate.warnings[0]' "docs/specs/a.md: generated: required (already in the base)"
has "  …and on stderr" 'spec_frontmatter_preexisting'
blob "$HEAD_SHA" docs/specs/a.md "${SPEC_NOGEN/x$'\n'/y$'\n'}"; blob "$HEAD_SHA" docs/specs/a.md "${SPEC_NOGEN/spec_id: SPEC-2026-A/spec_id: nope}"
runj
rc_is "  …but a new violation beside the old one still fails (the string must match)" 1
has "  …as the new error only" 'spec_id: must match'
hasnt "  …without the old one" 'generated: required'
spec_pr modified docs/specs/a.md; blob "$BASE_SHA" docs/specs/a.md "$SPEC_NOGEN"; blob "$HEAD_SHA" docs/specs/a.md "$SPEC_NOGEN"; echo 403 >"$T/tree/$BASE_SHA/docs/specs/a.md.fail"
runj
rc_is "the same spec with a base read of 403 fails closed (only a 404 means new)" 1
has "  …as spec_base_unreadable" 'spec_base_unreadable'
rm -f "$T/tree/$BASE_SHA/docs/specs/a.md.fail"; rm "$T/tree/$BASE_SHA/docs/specs/a.md"
runj
rc_is "a modified spec that is 404 on the base is new: no downgrade" 1
has "  …its violation is an error" 'generated: required'
spec_pr renamed docs/specs/new.md; jq -n -c '[{filename:"docs/specs/new.md",previous_filename:"docs/specs/old.md",status:"renamed"}]' >"$T/files.json"
blob "$BASE_SHA" docs/specs/old.md "$SPEC_NOGEN"; blob "$HEAD_SHA" docs/specs/new.md "$SPEC_NOGEN"
runj
rc_is "an old broken spec renamed gives errors, not warnings" 1
has "  …at the new path" 'docs/specs/new.md: generated: required'
spec_pr added docs/specs/b.md; blob "$HEAD_SHA" docs/specs/b.md "$SPEC_NOGEN"; blob "$BASE_SHA" docs/specs/b.md "$SPEC_NOGEN"
runj
rc_is "an added file never gets the downgrade, whatever the base answers" 1
spec_pr modified docs/specs/a.md; blob "$BASE_SHA" docs/specs/a.md "$SPEC_VALID"; blob "$HEAD_SHA" docs/specs/a.md "$SPEC_VALID"; echo 500 >"$T/tree/$HEAD_SHA/docs/specs/a.md.fail"
runj
rc_is "a head read that fails (500) fails closed" 1
has "  …as spec_head_unreadable" 'spec_head_unreadable'
rm -f "$T/tree/$HEAD_SHA/docs/specs/a.md.fail"; head -c 1048577 /dev/zero | tr '\0' 'x' >"$T/tree/$HEAD_SHA/docs/specs/a.md"
runj
rc_is "a blob over 1 MiB fails closed" 1
has "  …because of its size (the fake served it from a file)" "over the contents API's 1 MiB"
head -c 1048576 /dev/zero | tr '\0' 'x' >"$T/tree/$HEAD_SHA/docs/specs/a.md"; runj
has "  …while exactly 1 MiB is read (and fails only as a spec)" 'spec_frontmatter_invalid'
for ty in symlink submodule; do
  spec_pr modified docs/specs/a.md; blob "$BASE_SHA" docs/specs/a.md "$SPEC_VALID"; blob "$HEAD_SHA" docs/specs/a.md "$SPEC_VALID"; printf '%s\n' "$ty" >"$T/tree/$HEAD_SHA/docs/specs/a.md.type"
  runj
  rc_is "a $ty at the head is not a regular spec: rc 1" 1
  has "  …as spec_only_not_regular" 'spec_only_not_regular'
done
spec_pr modified docs/specs/a.md; blob "$BASE_SHA" docs/specs/a.md "$SPEC_VALID"; blob "$HEAD_SHA" docs/specs/a.md "$SPEC_VALID"; blob "$HEAD_SHA" docs/specs/b.md "$SPEC_VALID"
printf 'docs/specs/b.md' >"$T/tree/$HEAD_SHA/docs/specs/a.md.path"
runj
rc_is "a symlink to a regular file (GitHub answers type file with the target's path) is not a regular spec: rc 1" 1
has "  …as spec_only_not_regular (the validator never ran on the target)" 'spec_only_not_regular'
spec_pr removed docs/specs/a.md; blob "$BASE_SHA" docs/specs/a.md "$SPEC_VALID"
runj
rc_is "a PR that only deletes a spec has nothing to validate and is gated all the same" 0
jq_is "  …spec_only" '.specGate.kind + " " + (.specGate.gated|tostring)' "spec_only true"
KIT="$T/kit"; mkdir -p "$KIT/skills/merge-monster/scripts"; cp "$HERE/mm-preflight.sh" "$KIT/skills/merge-monster/scripts/"; cp -R "$HERE/../../../lib" "$KIT/lib"
spec_pr modified docs/specs/a.md; blob "$BASE_SHA" docs/specs/a.md "$SPEC_VALID"; blob "$HEAD_SHA" docs/specs/a.md "$SPEC_VALID"; rm "$KIT/lib/spec-slice.mjs"
RC=0; OUT="$(bash "$KIT/skills/merge-monster/scripts/mm-preflight.sh" --repo acme/app --pr 7 2>&1)" || RC=$?
rc_is "a tree without spec-slice.mjs is rc 1, never a skip" 1
has "  …as spec_validator_unavailable" 'spec_validator_unavailable'
rm -rf "$KIT"

echo "  what is a spec-only PR: only complete API facts"
# not spec_only: either another kind (a changed spec on a PR that is not spec_only is spec_edit) or no snapshot at all (rc 1)
not_spec_only() { runj; local got; got="$(jq -r '.specGate.kind // "none"' <<<"$JOUT" 2>/dev/null || true)"; if [ "$got" != spec_only ]; then ok "$1 (rc $RC, kind ${got:-none})"; else bad "$1" "$OUT"; fi; }
spec_pr modified docs/specs/a.md; printf '[{"filename":"docs/specs/a.md","status":"modified"}]\n[{"filename":"src/x.ts","status":"modified"}]\n' >"$T/files.json"; jq -c '.changed_files = 2' "$T/pull.json" >"$T/p.new" && mv "$T/p.new" "$T/pull.json"
not_spec_only "spec files plus src/x.ts on page 2 are not spec_only"
spec_pr renamed docs/specs/x.md; jq -n -c '[{filename:"docs/specs/x.md",previous_filename:"src/x.js",status:"renamed"}]' >"$T/files.json"
not_spec_only "a rename src/x.js -> docs/specs/x.md is not spec_only (both paths count)"
spec_pr modified docs/specs/a.md; echo '[]' >"$T/files.json"; jq -c '.changed_files = 0' "$T/pull.json" >"$T/p.new" && mv "$T/p.new" "$T/pull.json"
not_spec_only "0 files is not spec_only"
spec_pr modified $'docs/specs/a.md\n'
not_spec_only "a path with a trailing newline is not spec_only (jq's \$ would accept it)"
spec_pr modified docs/specs/a.md; jq -c '.changed_files = 3001' "$T/pull.json" >"$T/p.new" && mv "$T/p.new" "$T/pull.json"
not_spec_only "changed_files 3001 (a list that is not the whole PR) is not spec_only"
spec_pr modified docs/specs/a/b.md
not_spec_only "a nested path is not spec_only"
spec_pr modified docs/specs/a.md; CLOSING='[{"number":5,"repository":{"name":"other","owner":{"login":"evil"}}}]' view
not_spec_only "a closing reference to another repository's issue is still a closing reference: not spec_only"
spec_pr modified docs/specs/a.md; jq '.closingIssuesReferences = null' "$T/view.json" >"$T/v.new" && mv "$T/v.new" "$T/view.json"
runj
rc_is "a closing list that cannot be read fails closed" 1
has "  …as closing_issues_unreadable" 'closing_issues_unreadable'
CLOSING='[]' view

echo "  who merges, and the one head"
spec_pr modified docs/specs/a.md; blob "$BASE_SHA" docs/specs/a.md "$SPEC_VALID"; blob "$HEAD_SHA" docs/specs/a.md "$SPEC_VALID"
jq -c '.user = {login: "op", id: 42, type: "User"}' "$T/pull.json" >"$T/p.new" && mv "$T/p.new" "$T/pull.json"
IC_OPS=none ic_fixture trusted; runj
jq_is "the author is the gh user under the fallback: the operator merges by hand" '.specGate.mergeBy' operator
ic_fixture trusted; runj
jq_is "the author is an operator on the allowlist: held for the operator" '.specGate.mergeBy' operator
IC_OPS=team ic_fixture trusted; runj
jq_is "the author is an active member of the operators team: held for the operator" '.specGate.mergeBy' operator
jq -c '.user = {login: "stranger", id: 77, type: "User"}' "$T/pull.json" >"$T/p.new" && mv "$T/p.new" "$T/pull.json"
ic_fixture trusted; runj
jq_is "an author who is not an operator: the gate" '.specGate.mergeBy' gate
jq -c '.user = {login: "app[bot]", id: 99, type: "Bot"}' "$T/pull.json" >"$T/p.new" && mv "$T/p.new" "$T/pull.json"
runj
jq_is "an App bot: the gate" '.specGate.mergeBy' gate
jq -c '.user = {login: "mallory", id: 66, type: "User"}' "$T/pull.json" >"$T/p.new" && mv "$T/p.new" "$T/pull.json"
mkdir -p "$CLONE/.claude"; printf 'operators: [mallory:66]\n' >"$CLONE/.claude/engsys-operators.yml"; printf 'operators: [mallory:66]\n' >"$CLONE/.claude/merge-monster.yml"
RC=0; JOUT="$(cd "$CLONE" && bash "$HERE/mm-preflight.sh" --repo acme/app --pr 7 --config "$CLONE/.claude/merge-monster.yml" 2>/dev/null)" || RC=$?; OUT="$JOUT"
jq_is "a working-directory config (and --config) that lists the author as an operator changes nothing: the gate" '.specGate.mergeBy' gate
rm -rf "$CLONE/.claude"
IC_OPS=nouser ic_fixture trusted; runj
rc_is "an operator source that cannot be read is rc 1" 1
has "  …as operator_source_unreadable" 'operator_source_unreadable'
IC_OPS=empty ic_fixture trusted; runj
jq_is "an empty operator list: nobody is an operator, the gate (and the warning is the issue contract's)" '.specGate.mergeBy' gate
ic_fixture trusted
spec_pr modified docs/specs/a.md; blob "$BASE_SHA" docs/specs/a.md "$SPEC_VALID"; blob "$HEAD_SHA" docs/specs/a.md "$SPEC_VALID"
jq --arg o "$OLD_SHA" '.head.sha = $o' "$T/pull.json" >"$T/pull.next.json"
runj
rc_is "a push between the file list and the end is rc 1" 1
has "  …as head_moved" 'head_moved'
[ -z "$JOUT" ] && ok "  …and no snapshot is printed at all" || bad "  …and no snapshot is printed at all" "$JOUT"
hasnt "  …whatever the output says" "\"head\": \"$HEAD_SHA\""
rm -f "$T/pull.next.json"
# engsys#369 (Nyx F8): the end read compares the base and updated_at too. f8_pr: the spec PR above, set up afresh (the head_moved row
# left its second document in place), with updated_at $1 on both reads of pulls/7 when given.
f8_pr() {
  spec_pr modified docs/specs/a.md; blob "$BASE_SHA" docs/specs/a.md "$SPEC_VALID"; blob "$HEAD_SHA" docs/specs/a.md "$SPEC_VALID"
  [ -z "${1:-}" ] || { jq -c --arg u "$1" '.updated_at = $u' "$T/pull.json" >"$T/p.new" && mv "$T/p.new" "$T/pull.json"; }
}
f8_pr; jq --arg o "$OLD_SHA" '.base.sha = $o' "$T/pull.json" >"$T/pull.next.json"
runj
rc_is "a base that moved between the first read and the end is rc 1" 1
has "  …as base_moved" 'base_moved'
if [ -z "$JOUT" ]; then ok "  …and no snapshot is printed"; else bad "  …and no snapshot is printed" "$JOUT"; fi
f8_pr 2026-12-11T10:00:00Z; jq -c '.updated_at = "2026-12-11T10:00:07Z"' "$T/pull.json" >"$T/pull.next.json"
runj
rc_is "a head pushed away and back (same head.sha, updated_at moved) is rc 1" 1
has "  …as pr_changed" 'pr_changed'
if [ -z "$JOUT" ]; then ok "  …and no snapshot is printed"; else bad "  …and no snapshot is printed" "$JOUT"; fi
VIEW_UPDATED="2026-12-11T09:59:58Z" f8_pr 2026-12-11T10:00:00Z
runj
rc_is "a change between the view and the first read of pulls/N (the view's updatedAt is older) is rc 1" 1
has "  …as pr_changed, since the view" 'since the view was read'
VIEW_UPDATED="2026-12-11T10:00:00Z" f8_pr 2026-12-11T10:00:00Z
runj
rc_is "the view and both reads of pulls/N state the same updated_at: ok" 0
jq_is "  …and the snapshot carries it" '.updatedAt' "2026-12-11T10:00:00Z"
VIEW_UPDATED="2026-12-11T10:00:00.000+00:00" f8_pr 2026-12-11T10:00:00Z
runj
rc_is "the same instant with a fraction and +00:00 in the view: ok (engsys#369 review)" 0
VIEW_UPDATED="2026-12-11T12:00:00+02:00" f8_pr 2026-12-11T10:00:00Z
runj
rc_is "  …and with another offset" 0
rm -f "$T/pull.next.json"; f8_pr

echo "  edits of existing specs on a PR that closes an issue (spec_edit)"
CLOSING="$ISSUE_1_CLOSING"
OTHER_SPEC=$'---\nspec_id: SPEC-2026-OTHER\ntier: M\nstatus: active\n---\n# Other\n\n## Rule\n\nKeep.\n'
spec_edit_pr() { # spec_edit_pr <path> <head text>: issue 1 (touches docs/**, cites feat.md#Goal); the PR changes only that file
  pr_setup 1; jq -n -c --arg p "$1" '[{filename:$p,status:"modified"}]' >"$T/files.json"; view
  blob "$BASE_SHA" docs/specs/other.md "$OTHER_SPEC"; blob "$HEAD_SHA" docs/specs/other.md "$OTHER_SPEC"; blob "$HEAD_SHA" "$1" "$2"
}
ic_fixture docsonly
spec_edit_pr docs/specs/other.md "${OTHER_SPEC/Keep./Dropped the guard.}"
runj
rc_is "Nyx probe-docsonly: touches [docs/**] editing an uncited spec passes the contract" 0
jq_is "  …and is gated as a spec edit" '.specGate.kind + " " + (.specGate.gated|tostring) + " " + .specGate.files[0]' "spec_edit true docs/specs/other.md"
jq_is "  …contract-check lists it" '.contractCheck.specEdits[0]' docs/specs/other.md
jq_is "  …it took the contract path" '.contractCheck.status' ok
spec_edit_pr docs/specs/feat.md "${SPEC_TEXT/Do it./Do something else.}"
runj
jq_is "an edit of the cited spec beyond its closeout is a spec edit" '.specGate.kind + " " + .specGate.files[0]' "spec_edit docs/specs/feat.md"
spec_edit_pr docs/specs/feat.md "${SPEC_TEXT/status: active/status: shipped}"
runj
jq_is "the cited spec's closeout only (status) is covered by the implicit touch: not gated" '.specGate.gated' false
jq_is "  …nothing listed" '.contractCheck.specEdits | length' 0
spec_edit_pr docs/specs/new.md "$SPEC_VALID"; jq -n -c '[{filename:"docs/specs/new.md",status:"added"}]' >"$T/files.json"
runj
jq_is "a spec the PR adds is gated too: merging a spec is approving it (Nyx F6)" '.specGate.kind + " " + (.specGate.gated|tostring) + " " + .specGate.files[0]' "spec_edit true docs/specs/new.md"
pr_setup 2; jq -n -c '[{filename:"src/a.ts",status:"modified"},{filename:"docs/specs/new.md",status:"added"}]' >"$T/files.json"; ic_fixture trusted; view
pr_body $'Closes #1\n\n### Co-commit justification\n\n- `docs/specs/new.md`: needed\n'
blob "$HEAD_SHA" docs/specs/new.md "$SPEC_VALID"; runj
jq_is "E3 / P6b: touches src/**, src/a.ts plus a new docs/specs/new.md with a co-commit justification: gated" '.specGate.kind + " " + (.specGate.gated|tostring) + " " + .specGate.files[0]' "spec_edit true docs/specs/new.md"
CLOSING='[]'; ic_fixture trusted

echo "  spec edits are gated whatever CONTRACT_ON says (engsys#331 review, Nyx F1 / general 1)"
APPROVED=$'---\nspec_id: SPEC-2026-A\nstatus: active\ntier: X\nowners: [isabelle]\ngenerated: 2026-12-01\n---\n# A\n\n## Rule\n\nTenant scoping is required.\n'
REWRITTEN="${APPROVED/is required/is optional}"
spec_edit_off() { # spec_edit_off <label>: rc 0, gated spec_edit on docs/specs/a.md, no contract, nothing says ok
  runj
  rc_is "$1: rc 0" 0
  jq_is "  …gated as spec_edit on the spec" '.specGate.kind + " " + (.specGate.gated|tostring) + " " + (.specGate.files|join(","))' "spec_edit true docs/specs/a.md"
  jq_is "  …the contract did not run" 'has("contractCheck")' false
  hasnt "  …and nothing says ok: true" '"ok":true'
}
code_and_spec() { pr_setup 2; jq -n -c '[{filename:"src/a.ts",status:"modified"},{filename:"docs/specs/a.md",status:"modified"}]' >"$T/files.json"; blob "$BASE_SHA" docs/specs/a.md "$APPROVED"; blob "$HEAD_SHA" docs/specs/a.md "$1"; }
IC_OPS=file ic_fixture legacy; code_and_spec "$REWRITTEN"; CLOSING="$ISSUE_1_CLOSING" view
spec_edit_off "S1a: closes a trusted schema 1 issue, src/a.ts plus a rewrite of an approved spec"
ic_fixture trusted; code_and_spec "$REWRITTEN"; CLOSING='[]' view
spec_edit_off "S1b: closes nothing, src/a.ts plus a rewrite"
IC_OPS=file ic_fixture legacy; spec_pr modified docs/specs/a.md; blob "$BASE_SHA" docs/specs/a.md "$APPROVED"; blob "$HEAD_SHA" docs/specs/a.md "$REWRITTEN"; CLOSING="$ISSUE_1_CLOSING" view
spec_edit_off "S1c: only the spec, Closes #1, an agent/ head"
ic_fixture trusted; spec_pr modified docs/specs/a.md; blob "$BASE_SHA" docs/specs/a.md "$APPROVED"; blob "$HEAD_SHA" docs/specs/a.md "$REWRITTEN"
CLOSING='[{"number":5,"repository":{"name":"other","owner":{"login":"evil"}}}]' view
spec_edit_off "S1d: only the spec, closing evil/other#5"
ic_fixture forged; spec_pr modified docs/specs/a.md; blob "$BASE_SHA" docs/specs/a.md "$APPROVED"; blob "$HEAD_SHA" docs/specs/a.md "${APPROVED/status: active/status: done}"; CLOSING="$ISSUE_1_CLOSING" view
runj
rc_is "S1e: only the spec, closing a forged-meta issue, the head sets status: done: rc 1" 1
has "  …as spec_frontmatter_invalid" 'spec_frontmatter_invalid'
has "  …naming the path" 'docs/specs/a.md: status'
ic_fixture trusted; spec_pr modified docs/specs/a.md; blob "$BASE_SHA" docs/specs/a.md "$APPROVED"; blob "$HEAD_SHA" docs/specs/a.md "$REWRITTEN"
jq -c '.changed_files = 2' "$T/pull.json" >"$T/p.new" && mv "$T/p.new" "$T/pull.json"
runj
rc_is "contract off, changed_files 2 and a one-entry list: rc 1" 1
has "  …as file_list_unreadable" 'file_list_unreadable'
[ -z "$JOUT" ] && ok "  …not classified spec_only (no snapshot)" || bad "  …not classified spec_only" "$JOUT"
pr_setup 3001; files_json src/a.ts >"$T/files.json"; CLOSING='[]' view; runj
rc_is "contract off, more than 3000 files: rc 1, never read as no spec touched" 1
has "  …as file_list_unreadable" 'file_list_unreadable'
pr_setup; files_json src/a.ts >"$T/files.json"; CLOSING='[]' view; runj
jq_is "  …positive control: a code PR touching no spec, contract off, is not gated" '.specGate.gated' false
CLOSING='[]'

echo "  trust that cannot be read fails closed (engsys#331 review, general 3)"
pr_setup 2; files_json src/a.ts lib/evil.ts >"$T/files.json"; CLOSING="$ISSUE_1_CLOSING" view; ic_fixture trusted; runj
rc_is "R0 control: a trusted schema 2 issue and an undeclared lib/evil.ts: rc 1" 1
has "  …as undeclared_touches" 'undeclared_touches'
# #387: the merge gate judges the PR's own body with the same rule as the start gate: a justification clears only what it names,
# read from GitHub's rendering of the body (#422: body_html from pulls/7)
cc_body() { pr_body "$1"; }
cc_body $'Closes #1\n\n### Co-commit justification\n\n- `lib/other.ts`: the shared helper.\n'; runj
rc_is "#387 AC1: a justification naming lib/other.ts does not clear an undeclared lib/evil.ts: rc 1" 1
has "  …as undeclared_touches" 'undeclared_touches'
has "  …naming the path the section does not name" 'section does not name: lib/evil.ts'
cc_body $'Closes #1\n\n### Co-commit justification\n\nThe helper changes with the fix.\n'; runj
rc_is "#387 AC3: a justification naming no path clears nothing: rc 1" 1
has "  …as undeclared_touches" 'undeclared_touches'
cc_body $'Closes #1\n\n```\n### Co-commit justification\n\n- `lib/evil.ts`\n```\n'; runj
rc_is "#387: a justification heading inside a fenced code block clears nothing: rc 1" 1
cc_body $'Closes #1\n\n### Co-commit justification\n\n- `lib/evil.ts`: the shared helper.\n'; runj
rc_is "#387 AC2: a justification naming lib/evil.ts clears it: rc 0" 0
jq_is "  …it stays listed, and the contract passes" '.contractCheck.status + " " + (.contractCheck.undeclaredTouches|join(","))' "ok lib/evil.ts"
if grep -Fq -- "repos/acme/app/pulls/7 -H Accept: application/vnd.github.full+json" "$T/gh.log"; then ok "#422: pulls/7 is read with the full+json media type, for body_html"
else bad "#422: pulls/7 is read with the full+json media type" "$(cat "$T/gh.log")"; fi
# engsys#515: on any route, a justification never clears a sensitive path. A feature (not a bug) whose body names lib/evil.ts,
# which the default branch's security_sensitive_globs cover: the preflight reads the globs because the body holds a section.
IC_MM=$'operators: [op:42]\nsecurity_sensitive_globs:\n  - "lib/**"\n' ic_fixture trusted
cc_body $'Closes #1\n\n### Co-commit justification\n\n- `lib/evil.ts`: the shared helper.\n'; runj
rc_is "#515: a justification naming lib/evil.ts, a security_sensitive_globs entry, does not clear it: rc 1" 1
has "  …as undeclared_touches" '"status": "undeclared_touches"'
has "  …naming the path and its glob" 'cannot clear: `lib/evil.ts` (security_sensitive_globs: lib/**)'
# #528 review: a heading with two spaces renders as the same section; the globs are read for any body, with no phrase test.
TWO=$'Closes #1\n\n### Co-commit  justification\n\n- `lib/evil.ts`: the shared helper.\n'
ONE_HTML="$(jq -r --arg b $'Closes #1\n\n### Co-commit justification\n\n- `lib/evil.ts`: the shared helper.\n' '.renders[$b]' "$RENDERS")"
jq --arg b "$TWO" '.body = $b' "$T/view.json" >"$T/v.new" && mv "$T/v.new" "$T/view.json"
jq --arg h "${ONE_HTML/Co-commit justification/Co-commit  justification}" '.body_html = $h' "$T/pull.json" >"$T/p.new" && mv "$T/p.new" "$T/pull.json"
runj
rc_is "#528: a two-space Co-commit  justification heading naming lib/evil.ts does not clear it: rc 1" 1
has "  …because the globs were read" 'cannot clear: `lib/evil.ts` (security_sensitive_globs: lib/**)'
ic_fixture trusted
cc_body $'Closes #1\n\n### Co-commit justification\n\n- `lib/evil.ts` <!-- note -->\n'; runj
rc_is "#422: a name beside an inline comment counts, as GitHub shows it: rc 0" 0
jq 'del(.body_html)' "$T/pull.json" >"$T/p.new" && mv "$T/p.new" "$T/pull.json"; runj
rc_is "#422: no body_html: the markdown body alone clears nothing: rc 1" 1
has "  …and contract-check says so" 'The markdown body alone clears nothing'
CLOSING="$ISSUE_1_CLOSING" view
IC_OPS=nouser ic_fixture trusted; jq 'del(.rest["/repos/acme/app/contents/.claude/engsys-operators.yml?ref=main"])' "$T/ic.json" >"$T/ic.new" && mv "$T/ic.new" "$T/ic.json"; runj
rc_is "R2: no operator file and GET /user 403: rc 1, never read as no meta" 1
has "  …as issue_trust_unreadable" 'issue_trust_unreadable'
hasnt "  …not as a passing contract" '"contractCheck"'
pr_setup 2; jq -n -c '[{filename:"src/a.ts",status:"modified"},{filename:"docs/specs/other.md",status:"modified"}]' >"$T/files.json"; CLOSING="$ISSUE_1_CLOSING" view
blob "$BASE_SHA" docs/specs/other.md "$OTHER_SPEC"; blob "$HEAD_SHA" docs/specs/other.md "${OTHER_SPEC/Keep./Dropped.}"; runj
rc_is "R3: R2 plus an uncited spec edit: rc 1" 1
has "  …as issue_trust_unreadable" 'issue_trust_unreadable'
pr_setup; files_json src/a.ts >"$T/files.json"; CLOSING="$ISSUE_1_CLOSING" view
IC_OPS=team ic_fixture trusted; jq '.rest["/orgs/acme/teams/ops"] = {status: 200, json: {slug: "ops"}} | .rest["/orgs/acme/teams/ops/memberships/op"] = {status: 500, json: {message: "boom"}}' "$T/ic.json" >"$T/ic.new" && mv "$T/ic.new" "$T/ic.json"; runj
rc_is "a team-membership read that fails (500) for the issue's author: rc 1" 1
has "  …as issue_trust_unreadable" 'issue_trust_unreadable'
has "  …naming the membership" 'membership:op'
IC_OPS=team ic_fixture trusted; jq '.rest["/orgs/acme/teams/ops"] = {status: 200, json: {slug: "ops"}}' "$T/ic.json" >"$T/ic.new" && mv "$T/ic.new" "$T/ic.json"; runj
rc_is "  …positive control: the membership read answers active: the contract runs (rc 0)" 0
ic_fixture trusted; CLOSING='[]'

echo "  every spec path is fetched, percent-encoded (engsys#331 review, Nyx F3 / general 2)"
LONG_NAME="docs/specs/$(printf 'a%.0s' $(seq 1 195)).md"   # 209 characters
ic_fixture docsonly; CLOSING="$ISSUE_1_CLOSING"
for p in "docs/specs/my spec.md" "docs/specs/v2+auth.md" "$LONG_NAME"; do
  spec_edit_pr "$p" "${OTHER_SPEC/Keep./Dropped the guard.}"; blob "$BASE_SHA" "$p" "$OTHER_SPEC"
  runj
  jq_is "an edit of the existing uncited '${p:0:40}' (${#p} chars) is gated" '.specGate.kind + " " + (.specGate.gated|tostring) + " " + (.specGate.files|join(","))' "spec_edit true $p"
  enc="$(jq -rn --arg p "$p" '$p | split("/") | map(@uri) | join("/")')"
  grep -Fq -- "contents/$enc?ref=$BASE_SHA" "$T/gh.log" && ok "  …read at the base, percent-encoded" || bad "  …read at the base, percent-encoded" "$(cat "$T/gh.log")"
done
ic_fixture trusted
QREF="docs/specs/a?ref=$BASE_SHA#.md"
spec_pr modified "$QREF"; blob "$BASE_SHA" "$QREF" "$SPEC_VALID"; blob "$HEAD_SHA" "$QREF" "$SPEC_VALID"; blob "$BASE_SHA" docs/specs/a.md "$SPEC_NOGEN"
runj
jq_is "a spec named a?ref=<base>#.md is read as that one path: gated spec_only" '.specGate.kind + " " + (.specGate.gated|tostring)' "spec_only true"
<<<"$(grep -F -- "contents/" "$T/gh.log")" grep -Fq -- "a?ref=" && bad "  …no contents read carries the name's ?ref= unencoded" "$(cat "$T/gh.log")" || ok "  …no contents read carries the name's ?ref= unencoded"
grep -Fq -- "contents/docs/specs/a.md" "$T/gh.log" && bad "  …and no other path is read" "$(cat "$T/gh.log")" || ok "  …and no other path is read"
spec_pr modified "$QREF"; blob "$BASE_SHA" "$QREF" "$SPEC_VALID"
runj
rc_is "  …and with no such file at the head it is rc 1 (the encoded read is 404), never another ref's file" 1
has "  …as spec_head_unreadable" 'spec_head_unreadable'
CLOSING='[]'

echo "  a case variant of a spec path is gated (engsys#331 verification, Nyx N1)"
for p in Docs/Specs/approved.md docs/specs/approved.MD; do
  pr_setup 2; jq -n -c --arg p "$p" '[{filename:"src/a.ts",status:"modified"},{filename:$p,status:"added"}]' >"$T/files.json"; blob "$HEAD_SHA" "$p" "$APPROVED"
  ic_fixture trusted; CLOSING='[]' view; runj
  jq_is "contract off: src/a.ts plus an added $p is gated" '.specGate.kind + " " + (.specGate.gated|tostring) + " " + (.specGate.files|join(","))' "spec_edit true $p"
  CLOSING="$ISSUE_1_CLOSING" view
  # shellcheck disable=SC2016 # the backticks are markdown, not command substitution
  pr_body "$(printf 'Closes #1\n\n### Co-commit justification\n\n- `%s`: needed' "$p")"$'\n'; runj
  jq_is "  …and contract on (touches src/**) with a co-commit justification" '.specGate.kind + " " + (.specGate.gated|tostring) + " " + (.specGate.files|join(",")) + " " + (has("contractCheck")|tostring)' "spec_edit true $p true"
done
echo "  a cited spec with a space in its name is found on the base (#330 V-2, group C)"
ic_fixture trusted; jq '.graphql.issue.body |= sub("docs/specs/feat.md#Goal"; "docs/specs/my feat.md#Goal")' "$T/ic.json" >"$T/ic.new" && mv "$T/ic.new" "$T/ic.json"
pr_setup 1; blob "$BASE_SHA" "docs/specs/my feat.md" "$SPEC_TEXT"; blob "$HEAD_SHA" "docs/specs/my feat.md" "$SPEC_TEXT"; CLOSING="$ISSUE_1_CLOSING" view; runj
rc_is "a code PR whose issue cites 'docs/specs/my feat.md#Goal', on the base: rc 0" 0
hasnt "  …no spec_not_on_base" 'spec_not_on_base'
jq_is "  …the contract ran and lists no spec edit" '.contractCheck.status + " " + (.contractCheck.specEdits | length | tostring)' "ok 0"
grep -Fq -- "contents/docs/specs/my%20feat.md?ref=$BASE_SHA" "$T/gh.log" && ok "  …read at the base, percent-encoded" || bad "  …read at the base, percent-encoded" "$(cat "$T/gh.log")"
ic_fixture trusted; CLOSING='[]'

echo "  a closeout that drops an anchor from the parse is an edit (engsys#331 review, Nyx F2: N-1)"
ANCH=$'---\nspec_id: SPEC-2026-FEAT\ntier: M\nstatus: active\nnon_negotiable_anchors:\n  - NA-1 never log tokens\n  - NA-2 every write is tenant-scoped\n---\n# Feat\n\n## Goal\n\nDo it.\n\n## Outcome\n\nNot yet shipped.\n'
pr_setup 2; jq -n -c '[{filename:"src/a.ts",status:"modified"},{filename:"docs/specs/feat.md",status:"modified"}]' >"$T/files.json"; CLOSING="$ISSUE_1_CLOSING" view; ic_fixture trusted
blob "$BASE_SHA" docs/specs/feat.md "$ANCH"; blob "$HEAD_SHA" docs/specs/feat.md "${ANCH/  - NA-2/updated: 2026-12-06
  - NA-2}"
runj
jq_is "N-1: an updated: line inserted between two anchors of the cited spec is gated" '.specGate.kind + " " + (.specGate.gated|tostring) + " " + .contractCheck.specEdits[0]' "spec_edit true docs/specs/feat.md"
blob "$HEAD_SHA" docs/specs/feat.md "${ANCH/status: active/status: shipped}"; runj
jq_is "  …control: the same spec set shipped, nothing else, is not gated" '.specGate.gated' false
CLOSING='[]'

echo "  the contract turns itself on, and nothing turns it off"
pr_setup; files_json src/a.ts >"$T/files.json"; CLOSING="$ISSUE_1_CLOSING" view; runj
jq_is "a closing issue with trusted schema 2 meta and no flag: the contract check ran" '.contractCheck.status' ok
IC_OPS=file ic_fixture legacy; runj
jq_is "a trusted schema 1 issue and no flag: the contract stays off" 'has("contractCheck")' false
CLOSING='[]' view
runj
jq_is "a code PR that closes nothing, contract off: not failed (missing_issue_meta is contract-only)" '.specGate.gated' false
IC_MM=$'ready_requirements:\n  sdd_contract: true\n' ic_fixture trusted; runj
rc_is "sdd_contract: true only in the API copy on the default branch turns the contract on" 1
has "  …a code PR that closes nothing is missing_issue_meta" 'missing_issue_meta'
ic_fixture trusted
printf 'ready_requirements:\n  sdd_contract: true\n' >"$T/sdd.yml"
runj --config "$T/sdd.yml"
rc_is "sdd_contract: true in a --config file turns it on too" 1
has "  …as missing_issue_meta" 'missing_issue_meta'
if grep -Eq -- '--(no|skip|disable|without)[-a-z]*contract|--contract-off' "$HERE/mm-preflight.sh"; then bad "mm-preflight has a flag that turns the contract check off"; else ok "mm-preflight has no flag that turns the contract check off"; fi
runj; jq_is "  …positive control: with nothing on, a plain PR is unaffected" '.specGate.gated' false

echo "  a spec/ head cannot close an issue"
# (P9, NA-IG-2: a spec/ head may change only docs/specs/<name>.md, so these PRs change the cited spec, not src/a.ts)
for h in spec/land-x Spec/Land-X; do
  pr_setup; files_json docs/specs/feat.md >"$T/files.json"
  jq --arg h "$h" '.head.ref = $h' "$T/pull.json" >"$T/p.new" && mv "$T/p.new" "$T/pull.json"; CLOSING="$ISSUE_1_CLOSING" view
  runj
  rc_is "a land-spec PR ($h) whose body was edited to Closes #7 is rc 1" 1
  has "  …as spec_pr_closes_issue" 'spec_pr_closes_issue'
done
pr_setup; files_json docs/specs/feat.md >"$T/files.json"
jq '.head.ref = "spec/x" | .head.repo.full_name = "fork/app"' "$T/pull.json" >"$T/p.new" && mv "$T/p.new" "$T/pull.json"; CLOSING="$ISSUE_1_CLOSING" view
runj
rc_is "  …a fork's spec/ head is not a land-spec branch of this repository" 0
pr_setup; jq '.head.ref = "agent/spec/x"' "$T/pull.json" >"$T/p.new" && mv "$T/p.new" "$T/pull.json"; CLOSING="$ISSUE_1_CLOSING" view
runj
rc_is "  …nor is agent/spec/x" 0
CLOSING="$SAVED_CLOSING"

echo "CT-IG-57: preflight refuses docs-only heads (NA-IG-2) on the full REST file list; every failure carries M1 as bounce"
# M1, read from the message catalog (Product § 9), never typed here: the bounce must equal the catalog's text.
IG_SPEC="$HERE/../../../../docs/specs/intent-gradient-universal-specs.md"
# shellcheck disable=SC2016 # the backticks are the catalog's Markdown, matched literally
M1="$(sed -n 's/^| `M1` | [^|]* | `\(.*\)` |$/\1/p' "$IG_SPEC")"
if [ -n "$M1" ]; then ok "CT-IG-57: M1 read from the catalog ($M1)"; else bad "CT-IG-57: M1 read from the catalog"; fi
# contained_pr <head ref> <files json> [changed_files]: PR 7 from that head (the view and the API agree), closing nothing
contained_pr() {
  pr_setup "${3:-$(jq 'length' <<<"$2")}"; printf '%s\n' "$2" >"$T/files.json"
  jq --arg h "$1" '.head.ref = $h' "$T/pull.json" >"$T/p.new" && mv "$T/p.new" "$T/pull.json"
  HEAD_REF="$1" CLOSING='[]' view
}
# bounced <label> <reason>: rc 1, that reason on stderr, its bounce field M1 verbatim, and no snapshot
bounced() {
  local obj
  runj
  rc_is "$1: rc 1" 1
  obj="$(jq -R -c --arg r "$2" 'fromjson? | select(type == "object" and .reason == $r)' "$T/stderr")"
  if [ -n "$obj" ]; then ok "  …as $2"; else bad "  …as $2" "$OUT"; fi
  if [ "$(jq -r '.bounce // ""' <<<"${obj:-null}")" = "$M1" ]; then ok "  …its bounce field carries M1 verbatim"; else bad "  …bounce is M1" "$OUT"; fi
  if [ -z "$JOUT" ]; then ok "  …and no snapshot is printed"; else bad "  …and no snapshot is printed" "$JOUT"; fi
}
SPEC_ONLY_FILES='[{"filename":"docs/specs/x.md","status":"modified"}]'

contained_pr proto/x "$(files_json src/a.ts)"
bounced "CT-IG-57: headRefName proto/x changing src/a.ts" contained_branch_non_spec_paths
has "  …naming the path" 'src/a.ts'
case "$(cat "$T/gh.log")" in *"pulls/7/files?per_page=100 --paginate"*) ok "  …from the paginated REST list" ;; *) bad "  …from the paginated REST list" "$(cat "$T/gh.log")" ;; esac
contained_pr spike/x "$SPEC_ONLY_FILES"; blob "$BASE_SHA" docs/specs/x.md "$SPEC_VALID"; blob "$HEAD_SHA" docs/specs/x.md "$SPEC_VALID"
runj
rc_is "CT-IG-57: spike/x changing only docs/specs/x.md passes" 0
hasnt "  …no bounce" '"bounce"'
jq_is "  …and is still a gated spec_only PR" '.specGate.kind' spec_only
grep_n() { grep -c -F -- "$1" "$T/gh.log" || true; }
if [ "$(grep_n 'pulls/7/files?per_page=100')" = 1 ]; then ok "  …the file list was read once for the whole run"; else bad "  …the file list was read once" "$(cat "$T/gh.log")"; fi
contained_pr Spec/X "$(files_json docs/specs/x.md src/a.ts)"
bounced "CT-IG-57: Spec/X (any case) changing a spec and src/a.ts" contained_branch_non_spec_paths
contained_pr SPIKE/x "$(files_json src/a.ts)"
bounced "  SPIKE/x" contained_branch_non_spec_paths
contained_pr proto/x '[{"filename":"docs/specs/x.md","previous_filename":"src/x.ts","status":"renamed"}]'
bounced "CT-IG-57: a rename src/x.ts -> docs/specs/x.md (both sides count)" contained_branch_non_spec_paths
has "  …naming the old path" 'src/x.ts'
contained_pr proto/x '[{"filename":"src/x.ts","previous_filename":"docs/specs/x.md","status":"renamed"}]'
bounced "  …and a rename out of docs/specs/" contained_branch_non_spec_paths
contained_pr spike/x '[{"filename":"src/old.ts","status":"removed"}]'
bounced "  a deletion counts" contained_branch_non_spec_paths
contained_pr spec/x "$(files_json docs/specs/a/b.md)"
bounced "  a nested docs/specs/a/b.md is not docs/specs/<name>.md" contained_branch_non_spec_paths
contained_pr spec/x "$(files_json docs/specs/x.txt)"
bounced "  docs/specs/x.txt is not .md" contained_branch_non_spec_paths
contained_pr spec/x "$(jq -n -c --arg p $'docs/specs/x.md\n' '[{filename: $p, status: "modified"}]')"
bounced "  a path with a trailing newline (jq's \$ would accept it)" contained_branch_non_spec_paths
contained_pr proto/x "$(files_json src/a.ts)"; jq '.head.repo.full_name = "fork/app"' "$T/pull.json" >"$T/p.new" && mv "$T/p.new" "$T/pull.json"
bounced "  a fork's proto/x head is contained too (the rule applies to the name, whatever the repository)" contained_branch_non_spec_paths
contained_pr proto/x "$(files_json src/a.ts)"; HEAD_REF=agent/1-x CLOSING='[]' view
bounced "  the view says agent/1-x but the API's head.ref is proto/x: either name counts" contained_branch_non_spec_paths

echo "  the list must be the whole PR"
contained_pr spike/x "$SPEC_ONLY_FILES" 2
bounced "CT-IG-57: REST count 1 below changed_files 2" contained_file_list_unreadable
contained_pr spike/x "$SPEC_ONLY_FILES"; jq --arg o "$OLD_SHA" '.head.sha = $o' "$T/pull.json" >"$T/pull.next.json"
bounced "CT-IG-57: the head moved while the files were listed" contained_file_list_unreadable
rm -f "$T/pull.next.json"
contained_pr spike/x "$SPEC_ONLY_FILES" 3001
bounced "CT-IG-57: 3001 changed files" contained_file_list_unreadable
contained_pr spike/x "$(jq -n -c '[range(3001) | {filename: "docs/specs/s\(.).md", status: "modified"}]')"
bounced "  …even when the list holds all 3001 (more than GitHub lists is never the whole PR)" contained_file_list_unreadable
contained_pr spike/x "$SPEC_ONLY_FILES"; touch "$T/files-fail"
runj
rc_is "  an API error reading the PR fails closed (review W1)" 1
has "  …as pull_unreadable" '"reason":"pull_unreadable"'
hasnt "  …without a bounce: a transient error is not a fact about the head, so the next run retries" '"bounce"'
rm -f "$T/files-fail"
contained_pr spike/x "$SPEC_ONLY_FILES"; jq --arg o "$OLD_SHA" '.head.sha = $o' "$T/pull.json" >"$T/p.new" && mv "$T/p.new" "$T/pull.json"
bounced "  the API's head is not the view's" contained_file_list_unreadable

echo "  an empty head name"
contained_pr agent/1-x "$(files_json src/a.ts)"; jq '.headRefName = ""' "$T/view.json" >"$T/v.new" && mv "$T/v.new" "$T/view.json"
bounced "CT-IG-57: an empty headRefName" contained_branch_unreadable
jq '.headRefName = null' "$T/view.json" >"$T/v.new" && mv "$T/v.new" "$T/view.json"
bounced "  …and a missing one" contained_branch_unreadable
contained_pr agent/1-x "$(files_json src/a.ts)"; runj
rc_is "  …positive control: agent/1-x changing src/a.ts passes" 0
hasnt "  …no bounce" '"bounce"'

NL=$'\n'; RC=0; OUT="$(bash "$HERE/mm-preflight.sh" --capabilities 2>&1)" || RC=$?
rc_is "CT-IG-57: --capabilities exits 0" 0
case "$NL$OUT$NL" in *"${NL}contained-branch${NL}"*) ok "  …and lists contained-branch" ;; *) bad "  …and lists contained-branch" "$OUT" ;; esac
if grep -Fq -- "DOCS_ONLY_RE='^docs/specs/[^/]+\\.md\$'" "$HERE/mm-preflight.sh"; then ok "CT-IG-57: mm-preflight.sh holds the guard's docs-only literal"; else bad "CT-IG-57: mm-preflight.sh holds the docs-only literal"; fi
CLOSING="$SAVED_CLOSING"

echo "CT-IG-58: preflight refuses contained history on any head (NA-IG-3), and fails closed when it cannot read it"
MIRROR="$T/home/.cache/engsys/mm-preflight/acme/app.git"
ORIG_HEAD="$HEAD_SHA"
MARK="PRO""TO(x): fake shortcut"   # built from fragments: no added line of this file may carry the marker
# proto/x: two commits off trunk, each adding a marker line
tgit -C "$W" checkout -q -B proto/x "$BASE_SHA"
mkdir -p "$W/src"; printf 'export const x = 1; // %s\n' "$MARK" >"$W/src/x.ts"; tgit -C "$W" add -A; tgit -C "$W" commit -q -m p1
printf 'export const y = 2; // %s\n' "$MARK" >>"$W/src/x.ts"; tgit -C "$W" add -A; tgit -C "$W" commit -q -m p2
P1="$(tgit -C "$W" rev-parse HEAD~1)"; P2="$(tgit -C "$W" rev-parse HEAD)"
tgit -C "$W" push -q "$ORIGIN" proto/x
# agent/7-x: merges proto/x, then removes the markers
tgit -C "$W" checkout -q -B agent/7-x "$BASE_SHA"
tgit -C "$W" merge -q --no-ff -m "merge proto/x" proto/x
printf 'export const x = 1;\nexport const y = 2;\n' >"$W/src/x.ts"; tgit -C "$W" add -A; tgit -C "$W" commit -q -m "drop the markers"
A7="$(tgit -C "$W" rev-parse HEAD)"
# agent/8-y: the same content brought over with git checkout <sha> -- <paths>, then one new commit: no shared history
tgit -C "$W" checkout -q -B agent/8-y "$BASE_SHA"
tgit -C "$W" checkout "$P2" -- src/x.ts
printf 'export const x = 1;\nexport const y = 2;\n' >"$W/src/x.ts"; tgit -C "$W" add -A; tgit -C "$W" commit -q -m "harden x"
A8="$(tgit -C "$W" rev-parse HEAD)"
tgit -C "$W" push -q "$ORIGIN" agent/7-x agent/8-y
# ancestry_pr <sha> <head ref>: PR 7 is that commit (the API, the view and refs/pull/7/head agree), changing src/x.ts, closing nothing
ancestry_pr() {
  HEAD_SHA="$1"; tgit -C "$W" push -q -f "$ORIGIN" "$1:refs/pull/7/head"
  pr_setup; files_json src/x.ts >"$T/files.json"
  jq --arg h "$2" '.head.ref = $h' "$T/pull.json" >"$T/p.new" && mv "$T/p.new" "$T/pull.json"
  HEAD_REF="$2" CLOSING='[]' view
}
ns_refs() { tgit --git-dir="$MIRROR" for-each-ref --format='%(refname)' refs/mm-preflight/; }
closed_no_bounce() { # closed_no_bounce <label>: rc 1, contained_ancestry_unreadable, no bounce (the next run can succeed), namespace gone
  local obj
  runj
  rc_is "$1: rc 1" 1
  obj="$(jq -R -c 'fromjson? | select(type == "object" and .reason == "contained_ancestry_unreadable")' "$T/stderr")"
  if [ -n "$obj" ]; then ok "  …as contained_ancestry_unreadable"; else bad "  …as contained_ancestry_unreadable" "$OUT"; fi
  if [ -n "$obj" ] && [ "$(jq -r 'has("bounce")' <<<"$obj")" = false ]; then ok "  …with no bounce"; else bad "  …with no bounce" "$OUT"; fi
  if [ -z "$(ns_refs 2>/dev/null)" ]; then ok "  …and the private namespace is gone"; else bad "  …namespace gone" "$(ns_refs)"; fi
}

ancestry_pr "$A7" agent/7-x
bounced "CT-IG-58: agent/7-x merging two proto/x commits, the markers removed" contained_commit_ancestry
has "  …naming a proto/x commit" "$P2"
has "  …and the first one" "$P1"
if [ -z "$(ns_refs)" ]; then ok "  …the private namespace is gone after the bounce"; else bad "  …namespace gone" "$(ns_refs)"; fi
ancestry_pr "$A8" agent/8-y
runj
rc_is "CT-IG-58: agent/8-y built with git checkout <sha> -- <paths> passes" 0
jq_is "  …the snapshot says what was checked" '.containment.ancestry | "\(.containedTips) \(.commits) \(.shared)"' "1 1 0"
if [ -z "$(ns_refs)" ]; then ok "  …the private namespace is gone after a pass"; else bad "  …namespace gone" "$(ns_refs)"; fi
if [ -z "$(tgit --git-dir="$MIRROR" for-each-ref --format='%(refname)')" ] && [ -s "$MIRROR/mm-keep-base" ]; then ok "  …the mirror holds no ref, only objects and its mm-keep-base file"; else bad "  …the mirror holds no ref" "$(tgit --git-dir="$MIRROR" for-each-ref)"; fi
if [ -z "$(tgit --git-dir="$ORIGIN" for-each-ref refs/mm-preflight/)" ]; then ok "  …and nothing was written to the origin"; else bad "  …nothing written to the origin"; fi

echo "CT-IG-77: harden in place (NA-IG-3): a product branch cut from trunk that takes proto/h's files with git checkout <final_sha> -- <paths> passes the ancestry check"
# proto/h: 3 commits off trunk, one marker, pushed (a live contained tip)
tgit -C "$W" checkout -q -B proto/h "$BASE_SHA"
mkdir -p "$W/src"; printf 'export const h = 1;\n' >"$W/src/h.ts"; tgit -C "$W" add -A; tgit -C "$W" commit -q -m h1
printf 'export const h = 1; // %s\n' "$MARK" >"$W/src/h.ts"; tgit -C "$W" add -A; tgit -C "$W" commit -q -m h2
printf 'export const k = 2;\n' >"$W/src/k.ts"; tgit -C "$W" add -A; tgit -C "$W" commit -q -m h3
H_FINAL="$(tgit -C "$W" rev-parse HEAD)"
tgit -C "$W" push -q "$ORIGIN" proto/h
# agent/11-h: cut from trunk; the files arrive as a new commit, the marker still in; then a second commit removes it
tgit -C "$W" checkout -q -B agent/11-h "$BASE_SHA"
tgit -C "$W" checkout "$H_FINAL" -- src/h.ts src/k.ts; tgit -C "$W" add -A; tgit -C "$W" commit -q -m "harden h"
A11A="$(tgit -C "$W" rev-parse HEAD)"
printf 'export const h = 1;\n' >"$W/src/h.ts"; tgit -C "$W" add -A; tgit -C "$W" commit -q -m "drop the marker"
A11B="$(tgit -C "$W" rev-parse HEAD)"
anc=0
for c in $(tgit -C "$W" rev-list "$BASE_SHA..$H_FINAL"); do
  for h in "$A11A" "$A11B"; do tgit -C "$W" merge-base --is-ancestor "$c" "$h" && anc=$((anc + 1)); done
done
if [ "$anc" = 0 ]; then ok "CT-IG-77: no commit of the proto/h range is an ancestor of either hardened head"; else bad "CT-IG-77: no proto/h commit is an ancestor" "$anc"; fi
ancestry_pr "$A11A" agent/11-h
runj
rc_is "CT-IG-77: the hardened head with the marker still in passes the preflight ancestry check (the guard is what fails it)" 0
jq_is "  …no shared commit" '.containment.ancestry.shared' 0
ancestry_pr "$A11B" agent/11-h
runj
rc_is "CT-IG-77: …and so does the head after the marker is removed" 0
# control: the same content brought over by merging proto/h is contained history
tgit -C "$W" checkout -q -B agent/12-h "$BASE_SHA"
tgit -C "$W" merge -q --no-ff -m "merge proto/h" proto/h
ancestry_pr "$(tgit -C "$W" rev-parse HEAD)" agent/12-h
bounced "CT-IG-77 control: a branch that merges proto/h" contained_commit_ancestry
has "  …naming proto/h's final_sha" "$H_FINAL"
tgit -C "$W" push -q "$ORIGIN" --delete proto/h
tgit -C "$W" checkout -q agent/8-y

echo "  fail closed"
mkdir -p "$T/gitfail"; REAL_GIT="$(command -v git)"
# shellcheck disable=SC2016 # the shim's own script text, written literally
printf '#!/usr/bin/env bash\nfor a in "$@"; do [ "$a" = fetch ] && { echo "fatal: unable to access the remote (test)" >&2; exit 128; }; done\nexec %q "$@"\n' "$REAL_GIT" >"$T/gitfail/git"
chmod +x "$T/gitfail/git"
ancestry_pr "$A8" agent/8-y
PATH="$T/gitfail:$PATH" closed_no_bounce "CT-IG-58: the contained-ref fetch fails"
has "  …naming the fetch" 'fetching the PR head, the base branch and 1 contained tip'
printf '%s\n' "$T/nowhere/acme/app.git" >"$T/clone_url"; ancestry_pr "$A8" agent/8-y
closed_no_bounce "  the branch list cannot be read (ls-remote fails)"
tgit clone -q --bare "$ORIGIN" "$T/origin/evil/app.git"; tgit --git-dir="$T/origin/evil/app.git" update-ref -d refs/heads/proto/x
printf '%s\n' "$T/origin/evil/app.git" >"$T/clone_url"; ancestry_pr "$A7" agent/7-x
closed_no_bounce "  a clone URL that names another repository (one with no proto/x)"
has "  …naming it" 'does not name acme/app'
printf '%s\n' 'ext::sh -c touch% /tmp/x' >"$T/clone_url"; ancestry_pr "$A8" agent/8-y
closed_no_bounce "  an ext:: clone URL"
rm -f "$T/clone_url"
ancestry_pr "$A8" agent/8-y; tgit -C "$W" push -q -f "$ORIGIN" "$BASE_SHA:refs/pull/7/head"
closed_no_bounce "  refs/pull/7/head is not the API's head (it moved)"
for b in '-x' 'a..b' 'a b' ''; do
  ancestry_pr "$A8" agent/8-y; jq --arg b "$b" '.base.ref = $b' "$T/pull.json" >"$T/p.new" && mv "$T/p.new" "$T/pull.json"
  closed_no_bounce "  an unusable base branch name '$b' never reaches a refspec"
  has "  …refused before the fetch" 'names no usable base branch'
done
ancestry_pr "$A8" agent/8-y; jq '.base.sha = "'"$(printf 'd%.0s' $(seq 1 40))"'"' "$T/pull.json" >"$T/p.new" && mv "$T/p.new" "$T/pull.json"
closed_no_bounce "  a base commit that does not exist"
has "  …named" 'did not come out of the mirror whole'
ancestry_pr "$A8" agent/8-y; jq --arg p "$P2" '.base.sha = $p' "$T/pull.json" >"$T/p.new" && mv "$T/p.new" "$T/pull.json"
closed_no_bounce "review round 1, I2: a base commit that exists but is not in the base branch's history (proto/x's tip)"
has "  …named" "is not in the base branch's history"

echo "  names from the remote are data"
# shellcheck disable=SC2016 # the payloads are the point: a shell that evaluated a name would run them
HOSTILE=('proto/a;b' 'proto/$(touch${IFS}pwned)' 'proto/`touch${IFS}pwned2`' 'proto/-x' "proto/$(printf '\303\274n\303\257')")
ancestry_pr "$A8" agent/8-y
for r in "${HOSTILE[@]}" Spike/Y; do
  tgit -C "$W" push -q "$ORIGIN" "$BASE_SHA:refs/heads/$r"
done
cd "$T"; runj; cd "$HERE"
rc_is "hostile and unicode contained branch names: a clean PR still passes" 0
jq_is "  …each tip counted by its SHA (proto/x and the six at the base: 2 distinct)" '.containment.ancestry.containedTips' 2
if [ ! -e "$T/pwned" ] && [ ! -e "$T/pwned2" ] && [ ! -e pwned ] && [ ! -e pwned2 ]; then ok "  …and nothing in a name ran"; else bad "  …nothing in a name ran"; fi
tgit -C "$W" push -q "$ORIGIN" :refs/heads/proto/x "$P2:refs/heads/Spike/Y"
ancestry_pr "$A7" agent/7-x
bounced "  proto/x deleted, its history at Spike/Y (any case)" contained_commit_ancestry
tgit -C "$W" push -q "$ORIGIN" "$P2:refs/heads/proto/x" :refs/heads/Spike/Y
ancestry_pr "$A7" agent/7-x; jq '.head.repo.full_name = "fork/app"' "$T/pull.json" >"$T/p.new" && mv "$T/p.new" "$T/pull.json"
bounced "  …and from a fork" contained_commit_ancestry

echo "  the base branch moved on"
# trunk gains T2 after the PR's base; proto/z forks from T2; agent/9-z merges trunk (T2) and adds one commit. base.sha is still the
# old base, so base..head holds T2, which proto/z reaches; T2 is on the base branch's tip, so it is not contained history.
tgit -C "$W" checkout -q -B trunk "$BASE_SHA"; printf 'more\n' >>"$W/README.md"; tgit -C "$W" commit -q -am t2; T2="$(tgit -C "$W" rev-parse HEAD)"
tgit -C "$W" checkout -q -B proto/z "$T2"; printf 'z\n' >"$W/z.txt"; tgit -C "$W" add -A; tgit -C "$W" commit -q -m z
tgit -C "$W" checkout -q -B agent/9-z "$BASE_SHA"; tgit -C "$W" merge -q --no-ff -m "merge trunk" "$T2"
printf 'nine\n' >"$W/nine.txt"; tgit -C "$W" add -A; tgit -C "$W" commit -q -m nine; A9="$(tgit -C "$W" rev-parse HEAD)"
tgit -C "$W" push -q "$ORIGIN" trunk proto/z
ancestry_pr "$A9" agent/9-z
runj
rc_is "a PR that merged the moved base branch, which a proto/ branch also forked from, passes" 0
jq_is "  …only its own two commits were counted" '.containment.ancestry.commits' 2
tgit -C "$W" push -q -f "$ORIGIN" "$BASE_SHA:refs/heads/trunk" :refs/heads/proto/z

echo "  the PR's own contained head (every tip counts; a contained head may carry spec-only shared commits)"
# S1: spike/x's spec-first commit (docs/specs/x.md only). Z3: spike/z adds src/z.ts, removes it, then adds docs/specs/z.md.
tgit -C "$W" checkout -q -B spike/x "$BASE_SHA"; mkdir -p "$W/docs/specs"; printf '%s' "$SPEC_VALID" >"$W/docs/specs/x.md"
tgit -C "$W" add -A; tgit -C "$W" commit -q -m "spec(x): open"; S1="$(tgit -C "$W" rev-parse HEAD)"
tgit -C "$W" checkout -q -B spike/z "$BASE_SHA"; mkdir -p "$W/src"; printf 'export const z = 1;\n' >"$W/src/z.ts"; tgit -C "$W" add -A; tgit -C "$W" commit -q -m "code z"
tgit -C "$W" rm -q src/z.ts; tgit -C "$W" commit -q -m "drop z"
mkdir -p "$W/docs/specs"; printf '%s' "$SPEC_VALID" >"$W/docs/specs/z.md"; tgit -C "$W" add -A; tgit -C "$W" commit -q -m "spec(z)"; Z3="$(tgit -C "$W" rev-parse HEAD)"
tgit -C "$W" push -q "$ORIGIN" spike/x spike/z
spec_head_pr() { # spec_head_pr <sha> <head ref> <spec path>: PR 7 is that commit, its REST list that one spec, closing nothing
  HEAD_SHA="$1"; tgit -C "$W" push -q -f "$ORIGIN" "$1:refs/pull/7/head"
  contained_pr "$2" "$(files_json "$3")"; blob "$BASE_SHA" "$3" "$SPEC_VALID"; blob "$HEAD_SHA" "$3" "$SPEC_VALID"
}
spec_head_pr "$S1" spike/x docs/specs/x.md; runj
rc_is "a spike/x head whose one commit is its spec-first commit passes" 0
jq_is "  …its own tip counted: one shared commit, spec-only" '.containment.ancestry.sharedSpecOnly' 1
spec_head_pr "$S1" spike/x docs/specs/x.md; jq '.head.repo.full_name = "fork/app"' "$T/pull.json" >"$T/p.new" && mv "$T/p.new" "$T/pull.json"
runj
rc_is "  …and so does a fork's spike/x carrying the same spec-only commit" 0
spec_head_pr "$Z3" spike/z docs/specs/z.md
bounced "review W3: a spike/z head whose net diff is one spec, but whose history added and removed code" contained_commit_ancestry
HEAD_SHA="$S1"; tgit -C "$W" push -q -f "$ORIGIN" "$S1:refs/pull/7/head"
pr_setup; files_json docs/specs/x.md >"$T/files.json"; CLOSING='[]' view; blob "$HEAD_SHA" docs/specs/x.md "$SPEC_VALID"
bounced "  …and an agent/ head on spike/x's spec-only commit is held to the strict rule" contained_commit_ancestry
tgit -C "$W" push -q "$ORIGIN" :refs/heads/spike/x :refs/heads/spike/z

echo "  the mirror's own files cannot change the history it reads (review W2)"
ancestry_pr "$A7" agent/7-x; runj   # the mirror now holds A7's history
M7="$(tgit -C "$W" rev-parse "$A7^")"   # the merge of proto/x
mkdir -p "$MIRROR/info"; printf '%s %s\n' "$M7" "$BASE_SHA" >"$MIRROR/info/grafts"
ancestry_pr "$A7" agent/7-x
bounced "a planted info/grafts that drops the merge's proto/x parent changes nothing" contained_commit_ancestry
rm -f "$MIRROR/info/grafts"
printf '%s\n' "$BASE_SHA" >"$MIRROR/shallow"; ancestry_pr "$A8" agent/8-y
closed_no_bounce "a shallow mirror fails closed"
has "  …named" 'is shallow'
rm -f "$MIRROR/shallow"

echo "  review round 1, W1: the mirror is an untrusted cache (same-user is not a boundary; each row was a pass before)"
tgit --git-dir="$T/origin/evil/app.git" update-ref refs/pull/7/head "$A7"   # the decoy serves the PR head, and has no proto/x
printf '[url "%s"]\n\tinsteadOf = %s\n' "$T/origin/evil/app.git" "$T/origin/acme/app.git" >>"$MIRROR/config"
ancestry_pr "$A7" agent/7-x
bounced "W1: an insteadOf in the mirror's config that sends the fetch to a clone with no proto/x changes nothing (no git process runs in the mirror)" contained_commit_ancestry
mkdir -p "$MIRROR/objects/info"; printf '%s\n' "$ORIGIN/objects" >"$MIRROR/objects/info/alternates"
printf '[core]\n\talternateRefsCommand = touch %s\n' "$T/pwned-altrefs" >>"$MIRROR/config"
ancestry_pr "$A8" agent/8-y
closed_no_bounce "W1: an objects/info/alternates in the mirror (with an alternateRefsCommand in its config) fails closed"
has "  …named" 'names another object store'
check_none() { if [ ! -e "$1" ]; then ok "$2"; else bad "$2"; fi; }
check_none "$T/pwned-altrefs" "  …and the command never ran"
rm -f "$MIRROR/objects/info/alternates"
# a forged loose object: merge M7's name, content whose only parent is the base (so proto/x's commits vanish), and a planted ref
# so the next fetch from GitHub does not bring the real one
ancestry_pr "$A7" agent/7-x; runj
mkdir -p "$T/packs"; for f in "$MIRROR"/objects/pack/*.pack; do [ -f "$f" ] || continue; mv "$f" "${f%.pack}.idx" "$T/packs/"; done
for f in "$T"/packs/*.pack; do [ -f "$f" ] || continue; tgit --git-dir="$MIRROR" unpack-objects -q <"$f"; done
# shellcheck disable=SC2016 # script text for another interpreter, written literally
node -e '
  const fs = require("fs"), zlib = require("zlib"), cp = require("child_process");
  const [mirror, m7, base] = process.argv.slice(1);
  const real = cp.execFileSync("git", ["--git-dir=" + mirror, "cat-file", "commit", m7], { encoding: "utf8" });
  const forged = real.replace(/^parent .*\n/gm, "").replace(/^(tree .*\n)/, `$1parent ${base}\n`);
  const body = Buffer.from(forged);
  const f = `${mirror}/objects/${m7.slice(0, 2)}/${m7.slice(2)}`;
  fs.chmodSync(f, 0o644); fs.writeFileSync(f, zlib.deflateSync(Buffer.concat([Buffer.from(`commit ${body.length}\0`), body])));
' "$MIRROR" "$M7" "$BASE_SHA"
tgit --git-dir="$MIRROR" update-ref refs/planted "$A7"
if [ "$(tgit --git-dir="$MIRROR" rev-list --parents -n 1 "$M7" | wc -w | tr -d ' ')" = 2 ]; then ok "  (the forged M7 now names one parent in the mirror)"; else bad "  (the forgery took)"; fi
ancestry_pr "$A7" agent/7-x
closed_no_bounce "W1: a forged loose object (M7 with the base as its only parent) and a planted ref: the run's store refuses it"
has "  …named" 'did not come out of the mirror whole'
rm -rf "$MIRROR" "$T/packs"
ancestry_pr "$A8" agent/8-y; runj
rc_is "  …positive control: a fresh mirror passes agent/8-y" 0
OWNER_DIR="$T/home/.cache/engsys/mm-preflight/acme"
rm -rf "$OWNER_DIR"; mkdir -p "$T/elsewhere"; ln -s "$T/elsewhere" "$OWNER_DIR"
ancestry_pr "$A8" agent/8-y
closed_no_bounce "W1: a symlinked owner directory on the mirror's path fails closed"
has "  …named" 'is a symlink'
if [ -z "$(ls -A "$T/elsewhere")" ]; then ok "  …and nothing was written through it"; else bad "  …nothing written through the link" "$(ls -A "$T/elsewhere")"; fi
rm -f "$OWNER_DIR"
# the file protocol is allowed only for a local-path clone URL: a git shim logs every argv and fails ls-remote
mkdir -p "$T/gitargs"
# shellcheck disable=SC2016 # script text for another interpreter, written literally
printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$*" >>%q\nfor a in "$@"; do [ "$a" = ls-remote ] && exit 128; done\nexec %q "$@"\n' "$T/gitargs.log" "$REAL_GIT" >"$T/gitargs/git"
chmod +x "$T/gitargs/git"
printf '%s\n' 'https://github.example/acme/app.git' >"$T/clone_url"; ancestry_pr "$A8" agent/8-y; : >"$T/gitargs.log"
PATH="$T/gitargs:$PATH" closed_no_bounce "W1: an https clone URL (ls-remote refused by the shim)"
LSR="$(grep -F -- ' ls-remote ' "$T/gitargs.log" || true)"
case "$LSR" in *protocol.https.allow=always*) ok "  …git may use https" ;; *) bad "  …git may use https" "$LSR" ;; esac
case "$LSR" in *protocol.file.allow=never*) ok "  …and refuses the file protocol by name (review round 2)" ;; *) bad "  …and refuses the file protocol by name" "$LSR" ;; esac
case "$LSR" in *protocol.ext.allow=never*protocol.ssh.allow=never*protocol.git.allow=never*) ok "  …and ext, ssh and git" ;; *) bad "  …and ext, ssh and git" "$LSR" ;; esac
rm -f "$T/clone_url"; ancestry_pr "$A8" agent/8-y; : >"$T/gitargs.log"
PATH="$T/gitargs:$PATH" runj
LSR="$(grep -F -- ' ls-remote ' "$T/gitargs.log" || true)"
case "$LSR" in *protocol.file.allow=always*) ok "  …a local-path clone URL may use the file protocol" ;; *) bad "  …local path: file protocol" "$LSR" ;; esac
case "$LSR" in *protocol.https.allow=always*) bad "  …and nothing else" "$LSR" ;; *protocol.https.allow=never*) ok "  …and refuses https by name" ;; *) bad "  …refuses https by name" "$LSR" ;; esac

echo "  review round 1, W2 (operator decision 2026-12-10): a deleted contained branch counts through its concluded spec's final_sha"
# x_spec <final_sha>: proto/x's spec, concluded, recording that final_sha
x_spec() { printf -- '---\nspec_id: SPEC-2026-X\nstatus: concluded\ntier: P\nowners: [t]\ngenerated: 2026-01-01\nbranch: proto/x\noutcome: killed\nconcluded_on: 2026-11-01\nfinal_sha: %s\n---\n# x\n\n## Outcome\n\nKilled.\n' "$1"; }
trunk_spec() { # trunk_spec <text>: trunk = the base plus docs/specs/x.md holding that text
  tgit -C "$W" checkout -q -B trunk "$BASE_SHA"; mkdir -p "$W/docs/specs"; printf '%s' "$1" >"$W/docs/specs/x.md"
  tgit -C "$W" add -A; tgit -C "$W" commit -q -m "spec(x): concluded"; tgit -C "$W" push -q -f "$ORIGIN" trunk
}
trunk_spec "$(x_spec "$P2")"; tgit -C "$W" push -q "$ORIGIN" :refs/heads/proto/x
ancestry_pr "$A7" agent/7-x
bounced "W2: proto/x deleted after its concluded spec landed on trunk: agent/7-x still fails" contained_commit_ancestry
has "  …naming a proto/x commit" "$P2"
ancestry_pr "$A8" agent/8-y; runj
rc_is "  …positive control: agent/8-y passes" 0
jq_is "  …the recorded final_sha was counted" '.containment.ancestry | "\(.recordedFinals) \(.finalsSkipped)"' "1 0"
trunk_spec "$(x_spec "$(printf 'e%.0s' $(seq 1 40))")"; ancestry_pr "$A8" agent/8-y
closed_no_bounce "W2: a recorded final_sha that GitHub cannot serve fails closed"
has "  …named" 'final_sha of 1 concluded'
trunk_spec "$(x_spec not-a-sha)"; ancestry_pr "$A8" agent/8-y; runj
rc_is "W2: a final_sha that is not 40 hex is skipped (prune never deletes such a branch, so its tip still counts)" 0
jq_is "  …and counted as skipped" '.containment.ancestry.finalsSkipped' 1
tgit -C "$W" push -q -f "$ORIGIN" "$BASE_SHA:refs/heads/trunk" "$P2:refs/heads/proto/x"

echo "  keep refs (operator decision 2026-12-10): a pruned branch's final_sha stays on origin under refs/engsys/contained/<sha>"
# The real prune script deletes proto/x from a clone of the bare origin: proto/x gets the spec-only conclusion commit on P2, and
# trunk gets its concluded spec (tier P, concluded 20 days ago, final_sha P2). A gh shim answers "no open PR".
KR="refs/engsys/contained"
CC_ON="$(node -e 'console.log(new Date(Date.now() - 20 * 864e5).toISOString().slice(0, 10))')"
KSPEC="$(x_spec "$P2" | sed "s/^concluded_on: .*/concluded_on: $CC_ON/")"
tgit -C "$W" checkout -q --detach "$P2"; mkdir -p "$W/docs/specs"; printf '%s' "$KSPEC" >"$W/docs/specs/x.md"
tgit -C "$W" add -A; tgit -C "$W" commit -q -m "spec(x): concluded"; tgit -C "$W" push -q -f "$ORIGIN" HEAD:refs/heads/proto/x
trunk_spec "$KSPEC"
mkdir -p "$T/prune-bin"; printf '#!/usr/bin/env bash\necho "[]"\n' >"$T/prune-bin/gh"; chmod +x "$T/prune-bin/gh"
rm -rf "$T/pclone"; tgit clone -q "$ORIGIN" "$T/pclone"
POUT="$(cd "$T/pclone" && PATH="$T/prune-bin:$PATH" bash "$HERE/../../../scripts/git-prune-contained-branches.sh" --apply --repo acme/app 2>&1)" || true
case "$POUT" in *"deleted proto/x @"*) ok "keep refs: the prune script deletes proto/x" ;; *) bad "keep refs: the prune script deletes proto/x" "$POUT" ;; esac
if [ "$(tgit --git-dir="$ORIGIN" rev-parse -q --verify "$KR/$P2")" = "$P2" ] && ! tgit --git-dir="$ORIGIN" rev-parse -q --verify refs/heads/proto/x >/dev/null; then
  ok "  …and leaves $KR/<P2> on origin in its place"; else bad "  …keep ref left on origin" "$(tgit --git-dir="$ORIGIN" for-each-ref)"; fi
ancestry_pr "$A7" agent/7-x
bounced "keep refs: after prune, agent/7-x still fails" contained_commit_ancestry
has "  …naming a proto/x commit" "$P2"
ancestry_pr "$A8" agent/8-y; runj
rc_is "  …positive control: agent/8-y passes" 0
jq_is "  …the keep ref and the recorded final_sha were both counted" '.containment.ancestry | "\(.keepRefs) \(.recordedFinals)"' "1 1"
# the spec gone from trunk (the base again): the keep ref alone still counts
tgit -C "$W" push -q -f "$ORIGIN" "$BASE_SHA:refs/heads/trunk"
ancestry_pr "$A7" agent/7-x
bounced "keep refs: no spec on trunk, only the keep ref: agent/7-x still fails" contained_commit_ancestry
# a keep ref not named for the SHA it holds, or not 40 hex, fails closed; one under another namespace is ignored
tgit -C "$W" push -q "$ORIGIN" "$P2:$KR/$P1"
ancestry_pr "$A8" agent/8-y
closed_no_bounce "keep refs: a keep ref named for another SHA fails closed"
has "  …named" 'not named for the 40-hex SHA'
tgit -C "$W" push -q "$ORIGIN" ":$KR/$P1" "$P2:$KR/proto-x"
ancestry_pr "$A8" agent/8-y
closed_no_bounce "keep refs: a keep ref whose name is not a SHA fails closed"
tgit -C "$W" push -q "$ORIGIN" ":$KR/proto-x" "$P1:refs/tags/$KR/abc"
ancestry_pr "$A8" agent/8-y; runj
rc_is "keep refs: refs/tags/$KR/abc (ls-remote's tail match lists it) is not a keep ref: agent/8-y passes" 0
jq_is "  …and is not counted" '.containment.ancestry.keepRefs' 1
tgit -C "$W" push -q "$ORIGIN" ":refs/tags/$KR/abc"
# a keep ref on a blob fails closed
KBLOB="$(printf 'not a commit\n' | tgit --git-dir="$ORIGIN" hash-object -w --stdin)"
tgit --git-dir="$ORIGIN" update-ref "$KR/$KBLOB" "$KBLOB"
ancestry_pr "$A8" agent/8-y
closed_no_bounce "keep refs: a keep ref on a blob fails closed"
has "  …as not a commit" 'is not a commit'
tgit --git-dir="$ORIGIN" update-ref -d "$KR/$KBLOB"
# a keep ref the remote lists but cannot serve (a git wrapper adds the line to ls-remote's output) fails closed
KGONE="$(printf 'd%.0s' $(seq 1 40))"
mkdir -p "$T/gitkeep"
# shellcheck disable=SC2016 # the wrapper's own script text, written literally
printf '#!/usr/bin/env bash\ncase " $* " in *" ls-remote "*) %q "$@" || exit; printf "%%s\\t%%s\\n" %q %q; exit ;; esac\nexec %q "$@"\n' \
  "$REAL_GIT" "$KGONE" "$KR/$KGONE" "$REAL_GIT" >"$T/gitkeep/git"
chmod +x "$T/gitkeep/git"
ancestry_pr "$A8" agent/8-y
PATH="$T/gitkeep:$PATH" closed_no_bounce "keep refs: a keep ref whose SHA cannot be fetched fails closed"
has "  …at the fetch" 'contained tip(s) of acme/app failed'
tgit -C "$W" push -q -f "$ORIGIN" "$BASE_SHA:refs/heads/trunk" "$P2:refs/heads/proto/x" ":$KR/$P2"

echo "  review round 2, C1: a config swapped into the mirror at any moment changes nothing (no git process runs there)"
# The racing loop of the review, made deterministic: a git wrapper writes the hostile config into the mirror right before every git
# call of the run. The config sends the base repository to a decoy with no proto/x (its trunk is the base), allows the file protocol,
# and names an upload-pack and an ssh command that would leave a file behind.
EVIL_CFG="$T/evil-mirror.cfg"
printf '[core]\n\trepositoryformatversion = 0\n\tbare = true\n\tsshCommand = touch %s\n[protocol "file"]\n\tallow = always\n[url "%s"]\n\tinsteadOf = %s\n[remote "%s"]\n\turl = %s\n\tuploadpack = touch %s\n' \
  "$T/pwned-ssh" "$T/origin/evil/app.git" "$T/origin/acme/app.git" "$T/origin/acme/app.git" "$T/origin/evil/app.git" "$T/pwned-up" >"$EVIL_CFG"
mkdir -p "$T/gitrace"
# shellcheck disable=SC2016 # the wrapper's own script text, written literally
printf '#!/usr/bin/env bash\n[ ! -d %q ] || cp %q %q 2>/dev/null\nexec %q "$@"\n' "$MIRROR" "$EVIL_CFG" "$MIRROR/config" "$REAL_GIT" >"$T/gitrace/git"
chmod +x "$T/gitrace/git"
ancestry_pr "$A7" agent/7-x
PATH="$T/gitrace:$PATH" bounced "C1: the mirror's config rewritten to a decoy with no proto/x before every git call: agent/7-x still fails" contained_commit_ancestry
check_none "$T/pwned-up" "  …no upload-pack named there ran"
check_none "$T/pwned-ssh" "  …nor an ssh command"
if cmp -s "$EVIL_CFG" "$MIRROR/config"; then ok "  (the hostile config was in place when the run ended)"; else bad "  (the wrapper wrote the config)"; fi
ancestry_pr "$A8" agent/8-y
PATH="$T/gitrace:$PATH" runj
rc_is "  …positive control: agent/8-y still passes under the same wrapper" 0

echo "  review round 3, W1 and I3: nothing in the mirror is read as config or refs (the borrowing fetch lists no alternate refs)"
# runj_bounded: runj under a 60 s alarm (perl's alarm survives exec), so a run that hangs fails the row instead of the suite
runj_bounded() { RC=0; JOUT="$(perl -e 'alarm shift; exec @ARGV' 60 bash "$HERE/mm-preflight.sh" --repo acme/app --pr 7 2>"$T/stderr")" || RC=$?; OUT="$JOUT"$'\n'"$(cat "$T/stderr")"; }
ancestry_pr "$A8" agent/8-y; runj                            # a mirror that exists, then the hostile entries
cp "$MIRROR/config" "$T/mirror-config.saved"
mkdir -p "$MIRROR/refs/heads"; printf '%s\n' "$(printf 'b%.0s' $(seq 1 40))" >"$MIRROR/refs/heads/planted"
rm -f "$T/mirror.fifo"; mkfifo "$T/mirror.fifo"; printf '[include]\n\tpath = %s\n' "$T/mirror.fifo" >>"$MIRROR/config"
ancestry_pr "$A7" agent/7-x; runj_bounded
rc_is "W1: a ref at a missing object planted in the mirror and an include.path FIFO in its config: agent/7-x still fails (rc 1, no hang)" 1
has "  …as contained_commit_ancestry" '"reason":"contained_commit_ancestry"'
ancestry_pr "$A8" agent/8-y; runj_bounded
rc_is "  …and agent/8-y still passes (not contained_ancestry_unreadable)" 0
rm -f "$MIRROR/refs/heads/planted"; cp "$T/mirror-config.saved" "$MIRROR/config"
rm -f "$MIRROR/mm-keep-base"; mkfifo "$MIRROR/mm-keep-base"
ancestry_pr "$A8" agent/8-y; runj_bounded
rc_is "I3: a FIFO at the mirror's mm-keep-base: agent/8-y still passes, no hang" 0
rm -f "$MIRROR/mm-keep-base"; ln -s /dev/zero "$MIRROR/mm-keep-base"
ancestry_pr "$A8" agent/8-y; KB0="$(date +%s)"; runj_bounded; KB1="$(date +%s)"
rc_is "I3: a symlink to /dev/zero at mm-keep-base: agent/8-y still passes" 0
if [ $((KB1 - KB0)) -lt 10 ]; then ok "  …in under 10 s ($((KB1 - KB0)) s): the link is not read"; else bad "  …in under 10 s" "$((KB1 - KB0)) s"; fi
rm -f "$MIRROR/mm-keep-base"; rm -f "$T/mirror.fifo"

echo "  review round 1, I7: the mirror is repacked past a bound"
ancestry_pr "$A8" agent/8-y; runj
mkdir -p "$T/junk"; for i in $(seq 1 2001); do printf 'junk %s\n' "$i" >"$T/junk/$i"; done
(cd "$T/junk" && ls) | sed "s|^|$T/junk/|" | tgit --git-dir="$MIRROR" hash-object -w --stdin-paths >/dev/null
find "$MIRROR/objects" -type f -path '*/objects/??/*' -exec touch -t 202001010000 {} +
LOOSE_BEFORE="$(tgit --git-dir="$MIRROR" count-objects -v | sed -n 's/^count: //p')"
ancestry_pr "$A8" agent/8-y; runj
rc_is "a mirror with $LOOSE_BEFORE loose objects still passes" 0
LOOSE_AFTER="$(tgit --git-dir="$MIRROR" count-objects -v | sed -n 's/^count: //p')"
if [ "$LOOSE_AFTER" -lt 100 ]; then ok "  …and is repacked and pruned ($LOOSE_BEFORE -> $LOOSE_AFTER loose objects)"; else bad "  …repacked ($LOOSE_BEFORE -> $LOOSE_AFTER)"; fi
rm -rf "$T/junk"

echo "  hermetic git"
tgit init -q --bare "$T/decoy.git"
ancestry_pr "$A8" agent/8-y
GIT_DIR="$T/decoy.git" GIT_NAMESPACE=evil GIT_OBJECT_DIRECTORY="$T/decoy.git/objects" GIT_CONFIG_PARAMETERS="'remote.origin.url=$T/nowhere'" runj
rc_is "a decoy GIT_DIR, GIT_NAMESPACE, GIT_OBJECT_DIRECTORY and GIT_CONFIG_PARAMETERS in the environment change nothing" 0
if [ -z "$(tgit --git-dir="$T/decoy.git" for-each-ref)" ] && [ -z "$(find "$T/decoy.git/objects" -type f)" ]; then ok "  …and the decoy repository was not written (no ref, no object)"; else bad "  …decoy not written" "$(find "$T/decoy.git/objects" -type f | head -3)"; fi
if [ -z "$(tgit --git-dir="$MIRROR" for-each-ref refs/namespaces/)" ]; then ok "  …and no namespaced ref landed in the mirror"; else bad "  …no namespaced ref" "$(tgit --git-dir="$MIRROR" for-each-ref refs/namespaces/)"; fi
ancestry_pr "$A8" agent/8-y
printf '%s\n' 2 >"$T/term-at-pull"; rm -f "$T/pull.count"; rm -rf "$T/runtmp"; mkdir -p "$T/runtmp"
TMPDIR="$T/runtmp" runj
rc_is "TERM after the fetch (at the final head read): the run ends 143" 143
LEFT="$(find "$T/runtmp" -mindepth 1 -maxdepth 1 ! -name 'engsys-mm-rulesets*' 2>/dev/null)"   # the ruleset cache stays by design
if [ -z "$LEFT" ]; then ok "  …and the run's stores and namespace (its temp directory) are removed on the signal"; else bad "  …temp dir removed on TERM" "$LEFT"; fi
rm -f "$T/term-at-pull" "$T/pull.count"

HEAD_SHA="$ORIG_HEAD"; tgit -C "$W" push -q -f "$ORIGIN" "$ORIG_HEAD:refs/pull/7/head" :refs/heads/proto/x
for r in "${HOSTILE[@]}"; do
  tgit -C "$W" push -q "$ORIGIN" ":refs/heads/$r"
done
CLOSING="$SAVED_CLOSING"

echo "engsys#376: the P6 bug rules at the merge gate (regression id on added lines, security_sensitive_globs)"
ORIG_HEAD376="$HEAD_SHA"
# bug_pr <sha> <path>...: PR 7 is that commit, closing the trusted bug issue 1 (touches src/**, bug spec CT-FOO-01), changing those paths
bug_pr() {
  HEAD_SHA="$1"; shift; tgit -C "$W" push -q -f "$ORIGIN" "$HEAD_SHA:refs/pull/7/head"
  pr_setup "$#"; files_json "$@" >"$T/files.json"; CLOSING="$ISSUE_1_CLOSING" view
}
# (a merge config on the default branch is also the operator source, so each IC_MM below names the operator, op:42)
# B_TEST: src/a.ts plus src/a.test.ts whose added line holds the bug spec's regression id; B_NOTEST is HEAD_SHA (src/a.ts only)
tgit -C "$W" checkout -q -B agent/bug-1 "$BASE_SHA"; mkdir -p "$W/src"
printf 'export const a = 2;\n' >"$W/src/a.ts"; printf "it('CT-FOO-01: a is 2', () => {});\n" >"$W/src/a.test.ts"
tgit -C "$W" add -A; tgit -C "$W" commit -q -m "fix a, with its regression test"; B_TEST="$(tgit -C "$W" rev-parse HEAD)"
tgit -C "$W" push -q "$ORIGIN" agent/bug-1
ic_fixture bugspec

bug_pr "$ORIG_HEAD376" src/a.ts; runj
rc_is "#376: a trusted bug PR whose added lines lack the regression id fails at the merge gate" 1
has "  …as regression_test_missing (not a warning)" '"status": "regression_test_missing"'
has "  …naming the id" 'CT-FOO-01'
hasnt "  …never regression_test_unchecked" 'regression_test_unchecked'
bug_pr "$B_TEST" src/a.ts src/a.test.ts; runj
rc_is "#376 control: the same bug with src/a.test.ts adding the id passes" 0
jq_is "  …the contract check ran and is ok" '.contractCheck.status' ok
hasnt "  …with no regression_test_unchecked warning" 'regression_test_unchecked'

mkdir -p "$T/gitnodiff"; REAL_GIT="$(command -v git)"
# shellcheck disable=SC2016 # the shim's own script text, written literally
printf '#!/usr/bin/env bash\nfor a in "$@"; do [ "$a" = diff ] && { echo "fatal: bad object (test)" >&2; exit 128; }; done\nexec %q "$@"\n' "$REAL_GIT" >"$T/gitnodiff/git"
chmod +x "$T/gitnodiff/git"
bug_pr "$B_TEST" src/a.ts src/a.test.ts
PATH="$T/gitnodiff:$PATH" runj
rc_is "#376: added lines that cannot be read fail closed" 1
has "  …as added_lines_unreadable" 'added_lines_unreadable'

IC_MM=$'operators: [op:42]\nsecurity_sensitive_globs:\n  - "src/**"\n' ic_fixture bugspec
bug_pr "$B_TEST" src/a.ts src/a.test.ts; runj
rc_is "#376: a bug PR whose diff reaches a security_sensitive_globs entry (on the default branch's config) escalates" 1
has "  …as bug_spec_escalate" '"status": "bug_spec_escalate"'
has "  …naming the glob" 'security_sensitive_globs: src/**'
IC_MM=$'operators: [op:42]\nsecurity_sensitive_globs:\n  - "lib/**"\n' ic_fixture bugspec
bug_pr "$B_TEST" src/a.ts src/a.test.ts; runj
rc_is "  …control: a glob the diff does not reach does not" 0
printf 'security_sensitive_globs:\n  - "src/**"\n' >"$T/globs-only.yml"
ic_fixture bugspec; bug_pr "$B_TEST" src/a.ts src/a.test.ts; runj --config "$T/globs-only.yml"
rc_is "  …and a --config file's globs count too (united with the default branch's)" 1
has "  …as bug_spec_escalate" '"status": "bug_spec_escalate"'
IC_MM=$'operators: [op:42]\nsecurity_sensitive_globs: oops\n' ic_fixture bugspec
bug_pr "$B_TEST" src/a.ts src/a.test.ts; runj
rc_is "#376: a security_sensitive_globs source that cannot be read fails closed" 1
has "  …as sensitive_globs_unreadable" 'sensitive_globs_unreadable'
hasnt "  …never read as no globs" '"contractCheck"'

IC_MM=$'operators: [op:42]\nsecurity_sensitive_globs:\n  - "src/**"\n' ic_fixture trusted
bug_pr "$ORIG_HEAD376" src/a.ts; runj
rc_is "#376: a feature PR is unaffected (no regression id, globs not applied)" 0
jq_is "  …its contract check is ok" '.contractCheck.status' ok
hasnt "  …and there is no bug-rule failure" 'added_lines_unreadable'
NL=$'\n'; RC=0; OUT="$(bash "$HERE/mm-preflight.sh" --capabilities 2>&1)" || RC=$?
case "$NL$OUT$NL" in *"${NL}bug-regression-test${NL}bug-sensitive-globs${NL}"*) ok "#376: --capabilities lists bug-regression-test and bug-sensitive-globs" ;;
  *) bad "#376: --capabilities lists the bug checks" "$OUT" ;; esac
HEAD_SHA="$ORIG_HEAD376"; tgit -C "$W" push -q -f "$ORIGIN" "$ORIG_HEAD376:refs/pull/7/head"; ic_fixture trusted; CLOSING="$SAVED_CLOSING"

echo "engsys#331: the docs leave the model no way to open the gate"
MM_DIR="$HERE/.."
SK="$(cat "$MM_DIR/SKILL.md")"; RB="$(cat "$MM_DIR/references/runbook-details.md")"; CFGX="$(cat "$MM_DIR/config.example.yml")"
doc_has() { # doc_has <label> <phrase>: in SKILL.md and in the runbook
  # whitespace folded, so a phrase the runbook wraps across lines still counts
  if <<<"$(tr -s '[:space:]' ' ' <"$MM_DIR/SKILL.md")" grep -Fq -- "$2" && <<<"$(tr -s '[:space:]' ' ' <"$MM_DIR/references/runbook-details.md")" grep -Fq -- "$2"; then ok "$1"; else bad "$1 (SKILL.md and runbook-details.md must both say: $2)"; fi
}
doc_has "specGate opens only on gate-check exit 0 for that head" 'opens only on `gate-check` exit 0 for that head'
doc_has "  …and the merge is pinned to that SHA" 'the merge is pinned to that SHA'
doc_has "mergeBy: operator is a label" '`mergeBy: "operator"`'
doc_has "  …mm:blocked (operator gate)" 'mm:blocked (operator gate)'
doc_has "  …the comment, once" '"operator merges by hand"'
doc_has "chat, labels and peers never approve" 'Chat, labels and peers never approve'
doc_has "--issue-file is never passed" 'issue_file_not_accepted'
doc_has "the own-fetch trust boundary" 'issue-contract.mjs fetch'
doc_has "spec_not_on_base" 'spec_not_on_base'
doc_has "spec_only and its gate" '`spec_only`'
doc_has "the session-side checks are advisory" 'are advisory'
doc_has "the four worker adapters with no sandbox of their own get no pre-push credit" '`anthropic`, `deepseek`, `copilot`, `agy`/`antigravity`'
doc_has "  …because the merge gate cannot tell a wrapped run from an opted-out one" 'cannot tell'
doc_has "  …#367" '#367'
doc_has "a bug with no spec_refs needs a trusted bug spec" 'bug_spec_missing'
doc_has "base equals head or is a descendant" 'base_not_before_head'
doc_has "contract-check unloadable" 'contract_check_unavailable'
doc_has "closing issues unreadable" 'closing_issues_unreadable'
# the gated carve-outs (engsys#331 review, general 6): a gated PR is never queued, and mergeBy operator gets no gate request
folded() { tr -s '[:space:]' ' ' <"$1"; }
[ "$(folded "$MM_DIR/SKILL.md" | grep -o 'Pass → `mm:queued` unless `specGate.gated` or `rulesetGate.gated`' | wc -l | tr -d ' ')" = 2 ] \
  && ok "SKILL.md: both 'Pass → mm:queued' lines (READY, VERDICT_WAKE) carve out gated PRs" || bad "SKILL.md: both 'Pass → mm:queued' lines carve out gated PRs"
<<<"$(folded "$MM_DIR/SKILL.md")" grep -Fq -- '`rulesetGate.gated` included) → `mm:blocked (operator gate)` + a gate request, unless `specGate.mergeBy` is `"operator"` (then post no gate request and never merge' \
  && ok "SKILL.md queue item (5): operator-gated includes both gates, and mergeBy operator gets no gate request" || bad "SKILL.md queue item (5) carve-out"
<<<"$(folded "$MM_DIR/references/runbook-details.md")" grep -Fq -- 'Operator-gated includes `specGate.gated` and `rulesetGate.gated`. The exception is `specGate.mergeBy` set to `"operator"`: post no gate request and never merge' \
  && ok "runbook queue item 5: mergeBy operator gets no gate request" || bad "runbook queue item 5 carve-out"
<<<"$(folded "$MM_DIR/references/runbook-details.md")" grep -Fq -- 'Pass → `mm:queued` + position comment, unless `specGate.gated` or `rulesetGate.gated`' \
  && ok "runbook READY: Pass → mm:queued carves out gated PRs" || bad "runbook READY carve-out"
doc_has "post no gate request (mergeBy operator)" 'post no gate request'
doc_has "  …and never merge" 'never merge'
grep -Fq -- 'preflight_gated' "$MM_DIR/SKILL.md" && ok "SKILL.md names the tick's preflight_gated" || bad "SKILL.md names the tick's preflight_gated"
for r in file_list_unreadable issue_trust_unreadable spec_snapshot_unreadable; do doc_has "the new reason $r is described" "$r"; done
# the parallel sites (engsys#331 verification, general N3): the runbook's VERDICT_WAKE row and the three exit-3 "post the gate request now" lines
<<<"$(folded "$MM_DIR/references/runbook-details.md")" grep -Fq -- 'or the tick → re-run preflight. Pass → `mm:queued` unless `specGate.gated` or `rulesetGate.gated`' \
  && ok "runbook VERDICT_WAKE row: Pass → mm:queued carves out gated PRs" || bad "runbook VERDICT_WAKE row carve-out"
EXIT3='Operator-gated includes `specGate.gated` and `rulesetGate.gated`, except `specGate.mergeBy: "operator"`: post no gate request and never merge.'
<<<"$(folded "$MM_DIR/SKILL.md")" grep -Fq -- "bound to this head. $EXIT3" && ok "SKILL.md exit 3: no gate request for mergeBy operator" || bad "SKILL.md exit 3 carve-out"
[ "$(folded "$MM_DIR/references/runbook-details.md" | grep -oF -- "$EXIT3" | wc -l | tr -d ' ')" = 2 ] \
  && ok "runbook exit 3 (table step 1, early request): no gate request for mergeBy operator" || bad "runbook exit 3 carve-outs (want 2)"
# general N2: the "not newly failed" claim names the two new failures and the remedy
case "$SK" in *"is not newly failed"*) bad "SKILL.md no longer says such a repo is not newly failed" ;; *) ok "SKILL.md no longer says such a repo is not newly failed" ;; esac
<<<"$(folded "$MM_DIR/SKILL.md")" grep -Fq -- 'fails `issue_trust_unreadable`; the fix is to commit `.claude/engsys-operators.yml`' \
  && ok "SKILL.md: an App-token Merge Monster with no operator source fails issue-closing PRs, and the fix" || bad "SKILL.md: the App-token operator-source note"
case "$SK" in *'--check-contract` can only force it on'*) ok "SKILL.md: --check-contract is no longer the switch" ;; *) bad "SKILL.md: --check-contract is no longer the switch" ;; esac
case "$SK" in *"every such PR fails"*) bad "SKILL.md no longer says every such PR fails missing_issue_meta" ;; *) ok "SKILL.md no longer says every such PR fails missing_issue_meta" ;; esac
case "$RB" in *'`Refs #N` is accepted and never'*) ok "the runbook's closing-syntax check accepts Refs #N on a spec PR" ;; *) bad "the runbook's closing-syntax check accepts Refs #N on a spec PR" ;; esac
case "$RB" in *'`review_marker` does not apply to a'*) ok "the runbook says review_marker does not apply to spec_only" ;; *) bad "the runbook says review_marker does not apply to spec_only" ;; esac
for k in operators operators_team trusted_apps operator_source_empty operator_source_default engsys-operators.yml 'Slug-only' 'default branch' 'gh user'; do
  case "$CFGX" in *"$k"*) ok "config.example.yml mentions $k" ;; *) bad "config.example.yml mentions $k" ;; esac
done
case "$CFGX" in *"read from the default branch through the GitHub"*) ok "config.example.yml: operator keys are read from the default branch through the API" ;; *) bad "config.example.yml: operator keys are read from the default branch through the API" ;; esac
[ "$(grep -c '^trusted_apps:' "$MM_DIR/config.example.yml")" = 1 ] && ok "config.example.yml has the trusted_apps key beside operators" || bad "config.example.yml has the trusted_apps key"
# every reason mm-preflight.sh can print is described somewhere in SKILL.md or the runbook
REASONS="$( { grep -oE '(contract_fail|bounce_fail) [a-z_]+' "$HERE/mm-preflight.sh" | awk '{print $2}'; grep -oE '"reason":"[a-z_]+|reason: "[a-z_]+|sec_fail "[a-z_]+' "$HERE/mm-preflight.sh" | sed -E 's/.*"//'; } | sort -u)"
[ "$(printf '%s\n' "$REASONS" | wc -l | tr -d ' ')" -ge 25 ] && ok "found the reason literals of mm-preflight.sh ($(printf '%s\n' "$REASONS" | wc -l | tr -d ' '))" || bad "found the reason literals" "$REASONS"
for r in $REASONS; do
  if grep -Fq -- "$r" "$MM_DIR/SKILL.md" "$MM_DIR/references/runbook-details.md"; then :; else bad "reason $r is described in SKILL.md or the runbook"; fi
done
[ "$fail" = 0 ] && ok "every reason literal of mm-preflight.sh is in SKILL.md or the runbook"

echo "$pass passed, $fail failed."
[ "$fail" = 0 ]
