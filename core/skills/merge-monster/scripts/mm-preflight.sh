#!/usr/bin/env bash
# mm-preflight.sh — one JSON snapshot for the preflight gate on a single PR.
# `gh pr view --json` has no `reviewThreads` field (thread resolution is only
# available over GraphQL) — this stitches the `gh pr view` fields the model
# needs together with a GraphQL reviewThreads query into one JSON object.
#
# Comments are PROJECTED (engsys#126): a PR thread can hold tens of kilobytes of review dumps, and preflight
# needs only which evidence is there. `comments` becomes
#   { count, markers: {"<!-- name … -->": n, …}, findingAcks: n,
#     items: [ {author, createdAt, url, markers: [...], findingAcks: ["FINDING-ACK …", …], excerpt} ] }
# where a marker is an HTML comment at the very start of a comment body (every consecutive one, whitespace
# collapsed, ≤200 chars), a FINDING-ACK line is any body line that starts with FINDING-ACK (≤200 chars, ≤20
# per comment), and `excerpt` is the first 300 characters after the leading markers (a handoff block's
# fields fit). Only comments with a marker or a FINDING-ACK line are items; the rest are counted. No marker
# name is special-cased: the config's review_marker, a handoff block or any other marker reads the same.
# --full keeps the raw comments instead.
#
# Signed security verdicts (engsys#197, option B; OFF unless --security-verdict is passed): the model passes
# it only when the config sets ready_requirements.signed_security_verdict: true. Then the authentic `nyx-review`
# verdicts (valid HMAC) are ranked by SIGNED timestamp, never comment createdAt, and the latest decides
# (core/lib/security-verdict.mjs): FINDINGS for ANY head fails and is sticky (a push does not clear it; only a
# fresh signed verdict for the current head does), and a PASS counts only when signed for the current head.
# Unsigned, forged or tampered `<!-- nyx-review -->` comments are ignored once an authentic verdict decides;
# with none, such a claim fails the PR (it never passes silently), as does an unreadable key (exit 1, reason
# on stderr). --require-security-verdict also fails a
# PR that has no valid verdict (pass it for PRs that need a security review). Defence in depth, NOT a
# boundary: the key is readable by every process of the fleet's OS user.
#
# The requirement itself is decided HERE, not by the merge session (engsys#229): with the repo's merge-monster config
# (--config FILE, $ENGSYS_MM_CONFIG, .claude/merge-monster.yml in the cwd and the fleet-config-dir copy found by
# core/lib/mm-config.mjs: every one that exists counts, the strictest wins, so --config can add requirements but never
# replace the discoverable ones; a fleet-managed repo with no merge config anywhere fails closed) the script reads
# ready_requirements.signed_security_verdict (true turns --security-verdict on even when the flag is omitted),
# security_sensitive_globs and security_sensitive_label (default `security`), lists the PR's files over REST
# (pulls/N/files: filename and previous_filename, so both sides of a rename are matched, paginated) and requires a
# signed PASS whenever the PR carries the label or any changed file matches a glob (core/lib/security-sensitive.mjs).
# --require-security-verdict can still ask for more, never for less. Fail closed (exit 1, reason on stderr): an
# unreadable config (security_config_unreadable), a file list shorter than the PR's changed_files
# (security_file_list_unreadable), an unreadable key (key_unavailable). A PR with more than 3000 files, which GitHub
# cannot list in full, requires the verdict. Residual: a repo that is not fleet-managed, has no
# in-repo config and no exported ENGSYS_MM_CONFIG keeps the old opt-in behaviour (the launcher exports ENGSYS_MM_CONFIG
# for merge-role lines; --config is optional and only adds). The capability probe is --capabilities, not this text.
#
# Verdict required, none valid (engsys#231): a PR the gate requires a verdict for, with no authentic FINDINGS and no
# authentic PASS for its head (verify's `no_valid_verdict`; an unsigned or forged claim beside it is ignored once a signed
# verdict lands), is not a failure of the PR, it only needs a review. Neither is a signed FINDINGS on an EARLIER head with
# nothing signed for the current one (verdictReason signed_findings_on_earlier_head_unresolved, state findings): still
# blocking, but the author's fix needs a fresh review to clear it. FINDINGS signed for the current head stays exit 1. That case
# has its own exit code and reason so the merge session can request the review without parsing text: exit 3, the full
# snapshot on stdout as on success (securityVerdict carries reviewRequired: true, reviewLabel and requiredBy, so the
# rest of the preflight can still be judged: engsys#240's early gate request needs "clean apart from the verdict"), and
# one JSON line on stderr: {"ok":false,"state":"missing","reason":"security_review_required","verdictReason":
# "no_valid_verdict","reviewLabel":L,"head":SHA,"requiredBy":[...]}. reviewLabel is security_review_label from the
# config (default security-review-requested; set explicitly in two sources, the values must agree). Every other verdict
# failure stays exit 1.
#
# What this defends: a forgotten flag, a wrong --config, a model mistake, fully (every discoverable source counts and the
# strictest wins). A prompt injection only partially: a session runs as the same OS user, so it can still run this script with
# a different environment or reach the key file; the boundary is a separate GitHub identity for the security lane (#220).
#
# The security App (engsys#220, option A): ready_requirements.security_verdict_app (an App slug, without [bot]) and,
# optionally, security_verdict_app_id name the security lane's own GitHub App. Set, they turn the verdict check on as
# signed_security_verdict does, and the comments are read over REST (issues/N/comments, paginated) instead of the view:
# a `nyx-review` claim counts only when GitHub reports its author as `<slug>[bot]` (user.type Bot) and
# performed_via_github_app is that App, on top of the HMAC above. A verdict posted with the shared fleet App token is
# then rejected (verdictReason verdict_not_from_security_app, or no_valid_verdict when a verdict is required). A claim from the
# security App's bot that was ever edited (GraphQL lastEditedAt), or whose edit state can't be read, fails the gate outright
# (verdict_comment_edited, verdict_edit_state_unknown): GitHub keeps the original author on an edit. They are
# read from the sources that may name the key file (the cwd's .claude/merge-monster.yml only when it is --config), and every
# source that sets them must agree. Unset everywhere = the check above, unchanged. An unreadable comment list fails closed
# (security_verdict_comments_unreadable).
#
# Ruleset review gates (engsys#271): `rulesetGate` says whether a branch ruleset's path-based required_reviewers rule
# covers this PR's changed files (core/lib/ruleset-gates.mjs: the base branch's rules read once per tick, cached), as
# {gated: true, rules: [{rulesetId, reviewer: {type, id}, minimumApprovals, files}]} or {gated: false}. A gated PR is
# operator-gated at READY, handoff or not. Unreadable rules infer nothing ({gated: false, unreadable: why}) and never
# fail the preflight. The file list is the view's (gh caps it at 100; at the cap the full list is read over REST, with
# renames' old paths).
#
# The issue contract (engsys#330, Architecture § 8): preflight is the trust boundary, so it never takes the contract from the
# session. For each closing issue of the PR (`closingIssuesReferences` of the view) it runs `issue-contract.mjs fetch <n> --repo
# <the PR's base repository>` under the fleet identity, in a fresh directory the script owns (never the session's clone), and hands
# the resulting files to contract-check as --issue-json. A session-supplied --issue-file is refused (exit 1, reason
# issue_file_not_accepted): trust cannot be decided from a bare body. Nothing recorded before the push counts: no tmp/issue-*.json,
# work package or recorded base, and no git runs at all: both sides of the PR are read through the GitHub API, as SHAs the API
# itself names (pulls/N: base.sha, head.sha). The check turns itself on: when any closing issue's trusted meta is not schema 1, or
# any discovered merge config (the API copy on the default branch included) sets ready_requirements.sdd_contract: true;
# --check-contract only forces it on, and no flag turns it off.
#   - the changed-file list is the paginated REST list (pulls/N/files, renames' old paths included), never the
#     100-file-capped `gh pr view --json files`; with the contract on it must be as long as the PR's changed_files, else the
#     preflight fails;
#   - each cited spec is read at base.sha through the contents API into a --spec-snapshot (a 404 is absent, so
#     contract-check says spec_not_on_base; so does a spec the PR itself adds) and at head.sha into a --head-snapshot
#     (what the PR makes of it, for spec_not_shipped), and so is every changed docs/specs file no issue cites, at the base
#     (contract-check lists those, and any cited spec edited beyond its closeout, as `specEdits`); the working tree is never read;
#   - the head must be the view's head, a base equal to the head or with the head as an ancestor (compare status
#     `identical` or `behind`: an empty diff) is refused;
#   - an issue whose trust could not be decided (the operator source, the body, a text, the comment list, the team or a membership
#     unreadable) is issue_trust_unreadable, never "no meta";
#   - fail closed: no node, no contract-check, issue-contract or spec-slice, an unreadable fetch, snapshot or file list, a result
#     that is not a JSON verdict: exit 1 with the reason on stderr. A recorded base in a fetched file is dropped, so
#     contract-check's fall-back to one is unreachable from here.
# The CT-* test-id check stays OFF (--no-test-id-check): it reads the head's test files from a working tree, and preflight
# reads none. The bug rules (Architecture § 6, engsys#376) run here in full, since the merge gate is their authority. For a
# closing issue whose trusted meta is track: bug, contract-check gets --base <base.sha> and, as --repo-root, the ancestry check's
# own store of this run (below: every object hashed on arrival) with HEAD at head.sha, so it reads the PR's added lines
# itself (`git diff base...HEAD`): a bug spec's regression id that no added line holds is regression_test_missing (exit 1),
# and added lines it cannot read fail the preflight (added_lines_unreadable), never the regression_test_unchecked warning. It
# also gets the repository's security_sensitive_globs (--sensitive-globs-file, a JSON array, every entry as written): those of
# the merge configs start-gate.mjs reads (its own sensitiveGlobsOf: the copy on the default branch through the API,
# $ENGSYS_MM_CONFIG and the fleet-config-dir copy) united with the --config and in-repo files preflight discovers; a source
# that cannot be read fails the preflight (sensitive_globs_unreadable). A trusted schema 2 bug with no spec_refs needs a trusted
# bug spec (bug_spec_missing) and escalates (bug_spec_escalate, exit 8) when its touches or the diff reach a tripwire path or
# one of those globs.
#
# The spec gate (engsys#331, Architecture § 8, NA-IG-9): `specGate` says whether the PR needs an operator's approval because of
# what it does to specs, as {gated: false} or {gated: true, kind: "spec_only"|"spec_edit", files, warnings, head, mergeBy:
# "gate"|"operator"}. It runs on every preflight, whatever the flags and the config say. A PR is spec_only when the API lists at
# least one changed file, the list is the whole PR (changed_files, at most 3000), every path (both of a rename) matches
# ^docs/specs/[^/]+\.md$ with no control character, and the closing list was read and is empty; the contract is then skipped and
# each changed spec is validated (validateSpecFrontmatter) at head.sha, an error the same path's blob at base.sha also gives being
# only a warning. Any other PR that changes a spec is spec_edit, whatever the contract says: with the contract on, contract-check's
# specEdits (an edit beyond a cited spec's closeout, any uncited spec, any added spec); with it off, every changed docs/specs path; a file list that
# is not the whole PR fails closed (file_list_unreadable). Every changed spec is validated at the head the same way. mergeBy is "operator" when the PR's author (id and type from the API) is an operator under issue-contract's operator
# source (never the working directory's config, never a flag): Merge Monster holds it and never merges it. Preflight classifies
# and never reads reviews: the gate opens on gate-check exit 0 for the head, decided by the merge session, and mm-act.sh merge
# refuses a gated PR without it (engsys#369). pulls/N is read once at the start and once at the end: a head that moved is head_moved,
# a base that moved is base_moved, and an updated_at that moved since the view or the first read is pr_changed (a head pushed
# away and back). A spec/ head of this repository that closes an issue is
# spec_pr_closes_issue.
#
# Containment (Architecture § 5, the "Merge Monster" row; NA-IG-2). Merge Monster runs from the plugin, so a PR cannot edit
# this rule. A head whose name starts spike/, proto/ or spec/ (the prefix folded in ASCII only, as the guard folds it) may change
# only paths matching DOCS_ONLY_RE below, both sides of a rename counted, on the full paginated REST file list. It fails
# contained_branch_non_spec_paths for any other path, contained_branch_unreadable when the view's headRefName is empty (on any
# PR: whether the head is contained cannot be decided), and contained_file_list_unreadable when the list is not the whole PR
# (fewer entries than changed_files, more than 3000 files, or the head moved while it was read). A read of pulls/N or of the
# list that fails is pull_unreadable or file_list_unreadable, without a bounce (a retry can pass). These failures print, on
# stderr, the usual {ok: false, reason, detail} object plus a `bounce` field carrying catalog message M1 verbatim (Product § 9):
# the PR can never merge from that head, so the merge session relays M1 and does not retry. Not opt-in: no flag or config turns
# it off. Modes are not in the REST list; a changed spec that is a symlink or a submodule at the head fails the spec validation
# below (spec_only_not_regular).
#
# Contained history (Architecture § 5, NA-IG-3, Security § 7): on EVERY PR, contained_commit_ancestry (with the same M1 bounce)
# when a commit of base..head is reachable from any spike/ or proto/ branch tip of the base repository (the prefix folded in ASCII
# only), from any keep ref refs/engsys/contained/<sha> (the prune script pushes one, create-only, before each delete, so a pruned
# branch's commits stay reachable on origin), or from the final_sha a concluded (or archived) spike/ or proto/ spec on the base
# branch records (so a pruned branch still counts; operator decisions 2026-12-10): code reaches the default branch from a prototype only through /promote, never by merging
# its history. The objects are cached in a bare mirror ($XDG_CACHE_HOME or ~/.cache, engsys/mm-preflight/<owner>/<name>.git), never a
# session's clone or worktree. The mirror is only a cache: any process of this OS user can write it at any moment (same-user is not a
# boundary in this project), so no git process ever runs in it (its config and refs are never read), a symlink below the cache directory, an
# object alternate or a shallow file in it fails closed, and no decision reads its objects. Every git call has every GIT_* variable
# removed, no system or global config, and names each transport it allows (https, or the file protocol for a local-path clone URL)
# and refuses the rest. `git ls-remote` of the branches and keep refs runs in a store of this run against the clone URL the API gives for the base
# repository (it must end in <owner>/<name>); one `git fetch --no-tags` brings the PR head (refs/pull/N/head), the base branch and
# each contained tip and keep ref, by its SHA, into a network store of this run that borrows the mirror's objects for negotiation only (its new
# packs are then copied into the mirror as files); a second fetch copies head.sha, base.sha, the base tip and the tips, by those
# SHAs, into a fresh verified store of this run, where index-pack hashes every object. Both stores live in the run's 0700 temp
# directory and are removed on exit, on error and on HUP, INT or TERM. The rules below read only the verified store; base.sha must
# be in the base branch's history.
# No branch name from the remote reaches a refspec or an argument (tips are fetched by validated SHA); the base branch name must pass
# a strict pattern and check-ref-format. Then base..head (commits on the
# base branch's current tip excluded: they are already on the default branch) less what any tip reaches. On a contained head that
# passed the docs-only rule, a shared commit that has one parent and changes only docs/specs/<name>.md files is let through (a
# spike/ branch's own spec-first commit); every other shared commit bounces. History is read with no graft file and no
# commit-graph, and a shallow mirror fails. Any failure to list, fetch or verify (the fetched head is not head.sha, the base commit is missing) is
# contained_ancestry_unreadable: fail closed, without a bounce, since the next run can succeed. The mirror keeps its objects and
# a mm-keep-base file between runs, so a fetch from GitHub after the first is incremental; past 2000 loose objects or 20 packs its
# objects are replaced by the verified store's repacked pack. Accepted (Security § 7): a human who merges such a PR by hand bypasses this check, and a contained
# branch deleted by hand without a concluded spec on the base branch or a keep ref is no longer seen.
#
# Usage: mm-preflight.sh --capabilities     (prints security-verdict, security-sensitive-globs, security-review-request,
#                                           ruleset-review-gates, contained-branch, bug-regression-test and
#                                           bug-sensitive-globs, exit 0; unknown flag = old kit)
#        mm-preflight.sh --repo owner/name --pr N [--full] [--config FILE]
#                        [--check-contract (forces the contract check on; nothing turns it off)] [--security-verdict [--require-security-verdict] [--security-key-file PATH]]
#        (--issue-file is refused: the contract is fetched here, never read from the session)
set -euo pipefail
# --capabilities (engsys#229): one token per line, no GitHub, no config. An older kit has no such flag and exits 2
# ("unknown arg"), which is how a caller tells the two apart without grepping source text.
if [ "${1:-}" = --capabilities ] && [ $# -eq 1 ]; then printf 'security-verdict\nsecurity-sensitive-globs\nsecurity-review-request\nruleset-review-gates\ncontained-branch\nbug-regression-test\nbug-sensitive-globs\n'; exit 0; fi
# The docs-only rule and the bounce text, written once. The test suite checks DOCS_ONLY_RE against the guard and the spec, and
# M1_BOUNCE against the message catalog (Product § 9), so neither can drift.
DOCS_ONLY_RE='^docs/specs/[^/]+\.md$'
M1_BOUNCE='This PR can never merge (NA-IG-2): land the spec with land-spec, or /promote.'
# shellcheck source=../../../lib/fleet-gh.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../../../lib/fleet-gh.sh"
fleet_gh_resolve

REPO="" PR="" FULL=0 ISSUE_FILE_GIVEN=0 CHECK_CONTRACT=0 SEC_VERDICT=0 SEC_REQUIRE=0 SEC_KEY_FILE="" MM_CONFIG_FILE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) REPO="$2"; shift 2 ;;
    --pr) PR="$2"; shift 2 ;;
    --full) FULL=1; shift ;;
    --issue-file) [ $# -ge 2 ] || { echo "unknown arg: $1 needs a value" >&2; exit 2; }; ISSUE_FILE_GIVEN=1; shift 2 ;;
    --check-contract) CHECK_CONTRACT=1; shift ;;
    --security-verdict) SEC_VERDICT=1; shift ;;
    --require-security-verdict) SEC_VERDICT=1; SEC_REQUIRE=1; shift ;;
    --security-key-file) SEC_KEY_FILE="$2"; shift 2 ;;
    --config) MM_CONFIG_FILE="$2"; shift 2 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done
[ -n "$REPO" ] && [ -n "$PR" ] || { echo "usage: mm-preflight.sh --repo owner/name --pr N [--full] [--check-contract]" >&2; exit 2; }

# git for the ancestry check (NA-IG-3): every GIT_* variable that could point git at another repository, config, object store,
# namespace or helper removed, no system or global config, no prompt, no replace objects, and the mirror named explicitly.
GIT_SCRUB=(env)
for v in $(compgen -e); do case "$v" in GIT_*) GIT_SCRUB+=(-u "$v") ;; esac; done
# History is read as the objects state it: no graft file, no commit-graph (a planted one could hide a parent; review W2).
GIT_SCRUB+=(GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 GIT_NO_REPLACE_OBJECTS=1 GIT_GRAFT_FILE=/dev/null
  GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.commitGraph GIT_CONFIG_VALUE_0=false LC_ALL=C)
# No git process ever runs in the persistent mirror (review round 2, C1): its config, which any process of this OS user can rewrite at
# any moment, would be read by that process. The mirror is a directory of objects that this run's own stores borrow or copy:
# ngit is the network side (a store of this run that borrows the mirror's objects through an alternate, for negotiation only), vgit
# the store every decision reads, which receives each object through index-pack, so every object it holds hashes to its name.
# Every git call names each transport it allows and refuses the rest, whatever any config says.
ANC_MIRROR="" ANC_NS="refs/mm" ANC_CRED=() ANC_NET="" ANC_VERIFIED=""
ANC_PROTO=(-c protocol.allow=never -c protocol.https.allow=always -c protocol.http.allow=never -c protocol.file.allow=never
  -c protocol.ext.allow=never -c protocol.ssh.allow=never -c protocol.git.allow=never)
LOCAL_PROTO=(-c protocol.allow=never -c protocol.file.allow=always -c protocol.https.allow=never -c protocol.http.allow=never
  -c protocol.ext.allow=never -c protocol.ssh.allow=never -c protocol.git.allow=never)
# ngit empties core.alternateRefsCommand: a fetch from a store with an alternate otherwise spawns `git --git-dir=<mirror>
# for-each-ref` for the alternate's refs, which reads the mirror's config and refs (review round 3, W1). The run supplies its own
# negotiation haves as refs/have/* instead.
ngit() {
  "${GIT_SCRUB[@]}" git --git-dir="$ANC_NET" -c core.alternateRefsCommand=true -c core.hooksPath=/dev/null -c gc.auto=0 -c maintenance.auto=false \
    -c fetch.recurseSubmodules=false -c transfer.unpackLimit=1 "${ANC_PROTO[@]}" -c credential.helper= -c core.askPass= \
    ${ANC_CRED[@]+"${ANC_CRED[@]}"} "$@"
}
vgit() {
  "${GIT_SCRUB[@]}" git --git-dir="$ANC_VERIFIED" -c core.hooksPath=/dev/null -c gc.auto=0 -c maintenance.auto=false "$@"
}

# Everything this script creates is removed on exit; CC_WORK is the contract check's own directory (below), ANC_NS the ancestry
# check's private ref namespace in the mirror.
CC_WORK="" SS_FILES_TMP="" PR_BODY_TMP="" PR_HTML_TMP=""
cleanup() {
  rm -rf "${CC_WORK:-}"; rm -f "${SS_FILES_TMP:-}" "${PR_BODY_TMP:-}" "${PR_HTML_TMP:-}"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
# contract_fail <reason> <detail>: the contract check cannot be trusted or run, so the PR does not pass (exit 1).
contract_fail() {
  jq -n -c --arg r "$1" --arg d "${2:-}" '{ok: false, state: "error", reason: $r, detail: $d}' >&2
  exit 1
}
# A session-supplied issue file is never the contract, whatever else is passed (engsys#330, NA-IG-7).
[ "$ISSUE_FILE_GIVEN" -eq 0 ] || contract_fail issue_file_not_accepted "mm-preflight fetches each closing issue itself; --issue-file is not accepted"
# bounce_fail <reason> <detail>: a containment failure (NA-IG-2): this head can never merge, so the object carries M1 (exit 1).
bounce_fail() {
  jq -n -c --arg r "$1" --arg d "${2:-}" --arg b "$M1_BOUNCE" '{ok: false, state: "error", reason: $r, detail: $d, bounce: $b}' >&2
  exit 1
}
CC_WORK="$(mktemp -d)"
mkdir "$CC_WORK/run"   # where fetch writes tmp/issue-<n>.json and contract-check runs: a directory only this script wrote to

# The PR's changed files, read once per run over the paginated REST endpoint (pulls/N/files: renames' old paths included, never
# the 100-file-capped view) into $CC_WORK/files.json as [{filename, previous_filename, status}]. A failed read is remembered, so
# each caller fails with its own reason and nothing reads the list twice.
FILES_STATE=""
list_pr_files() {
  if [ -z "$FILES_STATE" ]; then
    if "$FLEET_GH" api "repos/$REPO/pulls/$PR/files?per_page=100" --paginate 2>"$CC_WORK/files.err" \
      | jq -s -c 'add // [] | map({filename, previous_filename, status})' >"$CC_WORK/files.json" 2>>"$CC_WORK/files.err"; then
      FILES_STATE=ok
    else
      FILES_STATE=fail
    fi
  fi
  [ "$FILES_STATE" = ok ]
}

# contained_head <name>: is it a spike/, proto/ or spec/ head? The prefix is folded in ASCII only, as the guard folds it.
contained_head() {
  local lc
  lc="$(printf '%s' "$1" | LC_ALL=C tr '[:upper:]' '[:lower:]')"
  case "$lc" in spike/*|proto/*|spec/*) return 0 ;; esac
  return 1
}
# contained_check: the docs-only rule (NA-IG-2) on the whole PR, as the API states it. Every failure is a bounce.
CONTAINED_CHECKED=0
contained_check() {
  local n head head2 listed bad
  CONTAINED_CHECKED=1
  # a read that fails is not a fact about the PR: it fails closed without a bounce, so the next run can retry (review W1)
  "$FLEET_GH" api "repos/$REPO/pulls/$PR" >"$CC_WORK/cpull.json" 2>"$CC_WORK/err" \
    || contract_fail pull_unreadable "reading pulls/$PR failed: $(head -c 300 "$CC_WORK/err")"
  head="$(jq -r '.head.sha // ""' "$CC_WORK/cpull.json" 2>/dev/null)" || head=""
  n="$(jq -r '.changed_files // ""' "$CC_WORK/cpull.json" 2>/dev/null)" || n=""
  case "$n" in ""|*[!0-9]*) bounce_fail contained_file_list_unreadable "pulls/$PR has no changed_files count" ;; esac
  { [ -n "$head" ] && [ "$head" = "$(jq -r '.headRefOid // ""' <<<"$VIEW")" ]; } \
    || bounce_fail contained_file_list_unreadable "the PR head moved while it was read"
  [ "$n" -le 3000 ] || bounce_fail contained_file_list_unreadable "the PR changes $n files; GitHub lists at most 3000, so the docs-only rule cannot see them all"
  list_pr_files || contract_fail file_list_unreadable "listing the PR files failed: $(head -c 300 "$CC_WORK/files.err")"
  listed="$(jq 'length' "$CC_WORK/files.json")"
  [ "$listed" = "$n" ] || bounce_fail contained_file_list_unreadable "the file list has $listed entries, the PR changes $n"
  # the list describes the head it was read at: read the head again, after the list
  "$FLEET_GH" api "repos/$REPO/pulls/$PR" >"$CC_WORK/cpull2.json" 2>"$CC_WORK/err" \
    || contract_fail pull_unreadable "re-reading pulls/$PR failed: $(head -c 300 "$CC_WORK/err")"
  head2="$(jq -r '.head.sha // ""' "$CC_WORK/cpull2.json" 2>/dev/null)" || head2=""
  [ "$head2" = "$head" ] || bounce_fail contained_file_list_unreadable "the PR head moved while its files were listed; it was $head"
  # one path per line below, so a path that is not text or holds a control character fails here (no spec name has one)
  jq -e 'all(.[]; [.filename, (.previous_filename // empty)] | all(.[]; type == "string" and (test("[\u0001-\u001f\u007f]") or contains("\u0000") | not)))' \
    "$CC_WORK/files.json" >/dev/null 2>&1 \
    || bounce_fail contained_branch_non_spec_paths "a changed path is not text or holds a control character"
  # every path, both sides of a rename, against the guard's literal, bytewise (LC_ALL=C, as the guard)
  bad="$(export LC_ALL=C; c=0
    while IFS= read -r p; do
      [[ $p =~ $DOCS_ONLY_RE ]] && continue
      c=$((c + 1)); [ "$c" -gt 20 ] || printf '%s\n' "$p"
    done < <(jq -r '.[] | .filename, (.previous_filename // empty)' "$CC_WORK/files.json"))"
  [ -z "$bad" ] || bounce_fail contained_branch_non_spec_paths \
    "a spike/, proto/ or spec/ head may change only $DOCS_ONLY_RE (deletions and both sides of a rename count): $(printf '%s\n' "$bad" | jq -R . | jq -r -s 'join(", ")')"
}

OWNER="${REPO%%/*}"
NAME="${REPO##*/}"

VIEW=$("$FLEET_GH" pr view "$PR" -R "$REPO" \
  --json isDraft,mergeable,mergeStateStatus,baseRefName,headRefName,headRefOid,body,comments,files,commits,labels,closingIssuesReferences,updatedAt)

THREADS=$("$FLEET_GH" api graphql -f owner="$OWNER" -f name="$NAME" -F number="$PR" -f query='
  query($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        reviewThreads(first: 100) {
          nodes { id isResolved }
        }
      }
    }
  }' --jq '.data.repository.pullRequest.reviewThreads')

# Containment first (NA-IG-2): a contained head that can never merge bounces before anything is asked of anyone (a security
# review, an operator gate). An empty head name cannot be classified, on any PR.
HEAD_REF_NAME="$(jq -r '.headRefName | if type == "string" then . else "" end' <<<"$VIEW" 2>/dev/null)" || HEAD_REF_NAME=""
[ -n "$HEAD_REF_NAME" ] || bounce_fail contained_branch_unreadable "the PR's headRefName is empty: whether it is a spike/, proto/ or spec/ head cannot be decided"
if contained_head "$HEAD_REF_NAME"; then contained_check; fi

# Which ruleset review rules this PR's files hit (engsys#271). Never fails the preflight.
RG_SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../../../lib/ruleset-gates.mjs"
RULESET_JSON='{"gated":false,"unreadable":"node or ruleset-gates.mjs not found"}'
if command -v node >/dev/null && [ -f "$RG_SCRIPT" ]; then
  RG_FILES="$(jq -c '[.files[]?.path // empty]' <<<"$VIEW")"
  if [ "$(jq 'length' <<<"$RG_FILES")" -ge 100 ]; then
    if list_pr_files; then RG_FILES="$(jq -c '[.[] | .filename, (.previous_filename // empty)]' "$CC_WORK/files.json" 2>/dev/null)" || RG_FILES=""; else RG_FILES=""; fi
  fi
  if [ -n "$RG_FILES" ]; then
    RULESET_JSON="$(printf '%s' "$RG_FILES" | node "$RG_SCRIPT" gate --repo "$REPO" --base "$(jq -r '.baseRefName // "main"' <<<"$VIEW")" 2>/dev/null)" \
      && jq -e 'type == "object"' <<<"$RULESET_JSON" >/dev/null 2>&1 || RULESET_JSON='{"gated":false,"unreadable":"ruleset-gates failed"}'
  else
    RULESET_JSON='{"gated":false,"unreadable":"the full file list could not be read"}'
  fi
fi

# Whether this PR needs a signed security verdict, decided from the config (engsys#229), never from the session's flags.
SS_SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../../../lib/security-sensitive.mjs"
sec_fail() { printf '{"ok":false,"state":"error","reason":%s}\n' "$(jq -Rn --arg r "$1" '$r')" >&2; exit 1; }
# Every config source that exists counts and the strictest wins, so a session-supplied --config can add requirements
# but never replace the discoverable ones (a file with only `repo: x` cannot lower them): $ENGSYS_MM_CONFIG (for the
# fleet's launch context to export), .claude/merge-monster.yml in the cwd, and --config. Each must be readable.
# The fleet-config-dir copy (the instance plugin's repos/<owner>/<repo>/merge-monster.yml, found through the session's
# Claude config dir by core/lib/mm-config.mjs) counts too. A fleet-managed repo (that directory exists) with no readable
# merge config anywhere, in-repo or fleet, fails closed rather than silently staying opt-in.
MC_SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../../../lib/mm-config.mjs"
FLEET_MM_CONFIGS=()
if command -v node >/dev/null && [ -f "$MC_SCRIPT" ]; then
  MC_JSON=$(node "$MC_SCRIPT" resolve --repo "$REPO" 2>/dev/null) || sec_fail "security_config_unreadable: could not look for the fleet config of $REPO"
  while IFS= read -r c; do [ -z "$c" ] || FLEET_MM_CONFIGS+=("$c"); done < <(jq -r '.configs[]?' <<<"$MC_JSON")
  if [ "$(jq -r '.missing' <<<"$MC_JSON")" = true ] && [ ! -f .claude/merge-monster.yml ]; then
    sec_fail "security_config_unreadable: $REPO is fleet-managed ($(jq -r '.fleetDirs[0]' <<<"$MC_JSON")) but no readable merge-monster.yml was found there or in the repo"
  fi
fi
# ENGSYS_MM_CONFIG is a versioned cache path the launcher resolved at session start; if that version directory was
# pruned since, a readable discovered copy stands in for it (with a warning) instead of failing every PR. With no
# readable strict source left it is still kept, so the unreadable path fails closed below.
MM_ENV_CONFIG="${ENGSYS_MM_CONFIG:-}"
if [ -n "$MM_ENV_CONFIG" ] && [ ! -r "$MM_ENV_CONFIG" ] && { [ "${#FLEET_MM_CONFIGS[@]}" -gt 0 ] || [ -f .claude/merge-monster.yml ]; }; then
  echo "mm-preflight: warning: ENGSYS_MM_CONFIG ($MM_ENV_CONFIG) is not readable; using the discovered merge config instead" >&2
  MM_ENV_CONFIG=""
fi
SS_CONFIGS=()
for c in "$MM_ENV_CONFIG" "$([ ! -f .claude/merge-monster.yml ] || echo .claude/merge-monster.yml)" ${FLEET_MM_CONFIGS[@]+"${FLEET_MM_CONFIGS[@]}"} "$MM_CONFIG_FILE"; do
  [ -n "$c" ] || continue
  SS_CONFIGS+=("$c")   # no de-duplication: a repeat is harmless, and a substring match could drop a config
done
SEC_REASONS="[]"
REVIEW_LABEL="security-review-requested"   # security_review_label (engsys#231); the first source that sets it, all must agree
REVIEW_LABEL_FROM=""
SENS_LABELS=()
# ready_requirements.security_verdict_key_file (engsys#369 review): the first source that sets it names the key, every source that
# sets it must name the same absolute path, and --security-key-file still wins. Without either, $FLEET_STATE's key (below). The
# working directory's .claude/merge-monster.yml never names the key unless it is the --config file: a key is where a verdict is
# trusted from, and the clone is the session's to write.
CFG_KEY_FILE="" CFG_KEY_FROM=""
YAML_JS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../../../lib/yaml.cjs"
# KF_JS <yaml parser> <config>: prints the key file ('' when unset). Exit 3: the key is not a string. Exit 1: the parser or the file
# could not be read, with the error's own first line on stderr (never node's stack location). mm-preflight.test.sh runs it directly.
KF_JS='
let v;
try {
  const fs = require("fs");
  const { parseYaml } = require(process.argv[1]);
  const cfg = parseYaml(fs.readFileSync(process.argv[2], "utf8")) || {};
  const rr = cfg.ready_requirements;
  v = rr && typeof rr === "object" ? rr.security_verdict_key_file : undefined;
} catch (e) {
  process.stderr.write(String(e?.message ?? e).split("\n")[0] + "\n");
  process.exit(1);
}
if (v === undefined || v === null || v === "") process.exit(0);
if (typeof v !== "string") process.exit(3);
process.stdout.write(v);
'
# APP_JS <yaml parser> <config> (engsys#220): prints "<slug> <id>" (id empty when unset) for ready_requirements.security_verdict_app
# and security_verdict_app_id, or nothing when the slug is unset. Exit 3: a value of the wrong shape (the reason on stderr). Exit 1:
# the parser or the file could not be read.
APP_JS='
let slug, id;
try {
  const fs = require("fs");
  const { parseYaml } = require(process.argv[1]);
  const cfg = parseYaml(fs.readFileSync(process.argv[2], "utf8")) || {};
  const rr = cfg.ready_requirements;
  slug = rr && typeof rr === "object" ? rr.security_verdict_app : undefined;
  id = rr && typeof rr === "object" ? rr.security_verdict_app_id : undefined;
} catch (e) {
  process.stderr.write(String(e?.message ?? e).split("\n")[0] + "\n");
  process.exit(1);
}
const unset = (x) => x === undefined || x === null || x === "";
if (unset(slug)) {
  if (!unset(id)) { process.stderr.write("security_verdict_app_id is set without security_verdict_app\n"); process.exit(3); }
  process.exit(0);
}
if (typeof slug !== "string" || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,98}[A-Za-z0-9])?$/.test(slug)) {
  process.stderr.write("security_verdict_app is not an App slug (give it without [bot])\n"); process.exit(3);
}
if (!unset(id) && !/^[1-9][0-9]{0,15}$/.test(String(id))) { process.stderr.write("security_verdict_app_id is not a positive integer\n"); process.exit(3); }
process.stdout.write(`${slug.toLowerCase()} ${unset(id) ? "" : String(id)}`);
'
CFG_APP="" CFG_APP_ID="" CFG_APP_FROM=""
if [ "${#SS_CONFIGS[@]}" -gt 0 ] || [ "$SEC_VERDICT" -eq 1 ]; then
  command -v node >/dev/null && [ -f "$SS_SCRIPT" ] || sec_fail "security_config_unreadable: node or security-sensitive.mjs not found"
  SS_LIST=("${SS_CONFIGS[@]+"${SS_CONFIGS[@]}"}"); [ "${#SS_LIST[@]}" -gt 0 ] || SS_LIST=("")
  SS_GLOBS=0
  for c in "${SS_LIST[@]}"; do
    SS_CFG=(); [ -z "$c" ] || SS_CFG=(--config "$c")
    SS_POLICY=$(node "$SS_SCRIPT" policy ${SS_CFG[@]+"${SS_CFG[@]}"}) || sec_fail "$(jq -r '.reason // "security_config_unreadable"' <<<"$SS_POLICY" 2>/dev/null || echo security_config_unreadable)"
    if [ "$(jq -r '.signedVerdict' <<<"$SS_POLICY")" = true ]; then SEC_VERDICT=1; fi
    SENS_LABELS+=("$(jq -r '.label' <<<"$SS_POLICY")")
    if [ -n "$c" ] && { [ "$c" != .claude/merge-monster.yml ] || [ "$c" = "$MM_CONFIG_FILE" ]; }; then
      KF="$(node -e "$KF_JS" "$YAML_JS" "$c" 2>"$CC_WORK/kf.err")" || {
        # exit 3: the key is there and is not a string; anything else (the parser missing, an unreadable file) says why
        if [ "$?" -eq 3 ]; then sec_fail "security_config_unreadable: ready_requirements.security_verdict_key_file in $c is not a path"; fi
        sec_fail "security_config_unreadable: ready_requirements.security_verdict_key_file in $c could not be read: $(head -n 1 "$CC_WORK/kf.err" | head -c 300)"
      }
      if [ -n "$KF" ]; then
        case "$KF" in /*) ;; *) sec_fail "security_config_unreadable: ready_requirements.security_verdict_key_file in $c must be an absolute path, got '$KF'" ;; esac
        if [ -z "$CFG_KEY_FROM" ]; then CFG_KEY_FILE="$KF" CFG_KEY_FROM="$c"
        elif [ "$KF" != "$CFG_KEY_FILE" ]; then
          sec_fail "security_config_unreadable: security_verdict_key_file is '$CFG_KEY_FILE' in $CFG_KEY_FROM but '$KF' in $c"
        fi
      fi
      # engsys#220: the security App a verdict must come from, from the same sources as the key, all of which must agree
      AP="$(node -e "$APP_JS" "$YAML_JS" "$c" 2>"$CC_WORK/app.err")" \
        || sec_fail "security_config_unreadable: ready_requirements.security_verdict_app in $c: $(head -n 1 "$CC_WORK/app.err" | head -c 300)"
      if [ -n "$AP" ]; then
        SEC_VERDICT=1
        if [ -z "$CFG_APP_FROM" ]; then CFG_APP="${AP%% *}" CFG_APP_ID="${AP#* }" CFG_APP_FROM="$c"
        elif [ "$AP" != "$CFG_APP $CFG_APP_ID" ]; then
          sec_fail "security_config_unreadable: the security App is '$CFG_APP $CFG_APP_ID' in $CFG_APP_FROM but '$AP' in $c (security_verdict_app, security_verdict_app_id)"
        fi
      fi
    fi
    if [ "$(jq -r '.reviewLabelSet // false' <<<"$SS_POLICY")" = true ]; then
      RL="$(jq -r '.reviewLabel' <<<"$SS_POLICY")"
      if [ -z "$REVIEW_LABEL_FROM" ]; then REVIEW_LABEL="$RL" REVIEW_LABEL_FROM="$c"
      elif [ "$(printf '%s' "$RL" | tr '[:upper:]' '[:lower:]')" != "$(printf '%s' "$REVIEW_LABEL" | tr '[:upper:]' '[:lower:]')" ]; then
        sec_fail "security_config_unreadable: security_review_label is '$REVIEW_LABEL' in $REVIEW_LABEL_FROM but '$RL' in $c"
      fi
    fi
    SS_GLOBS=$((SS_GLOBS + $(jq -r '.globs' <<<"$SS_POLICY")))
  done
  # across sources too (each file checks only itself): removing the request must never remove the requirement
  for l in ${SENS_LABELS[@]+"${SENS_LABELS[@]}"}; do
    [ "$(printf '%s' "$l" | tr '[:upper:]' '[:lower:]')" != "$(printf '%s' "$REVIEW_LABEL" | tr '[:upper:]' '[:lower:]')" ] \
      || sec_fail "security_config_unreadable: the review label '$REVIEW_LABEL' is also a security_sensitive_label"
  done
  if [ "$SEC_VERDICT" -eq 1 ]; then
    # the list is projected to the two path fields (the API also returns each file's patch text) and handed to jq as a
    # file, never as an argument: a large PR would otherwise exceed the argument size limit (E2BIG)
    SS_FILES_TMP="$(mktemp)"
    echo "[]" >"$SS_FILES_TMP"; SS_COUNT="null"
    if [ "$SS_GLOBS" -gt 0 ]; then
      list_pr_files || sec_fail "security_file_list_unreadable: listing the PR files failed"
      jq -c 'map({filename, previous_filename})' "$CC_WORK/files.json" >"$SS_FILES_TMP" || sec_fail "security_file_list_unreadable: the file list is unreadable"
      [ -s "$SS_FILES_TMP" ] || sec_fail "security_file_list_unreadable: the file list is empty"
      # read after the file list, with the head it describes: if the head moved since `pr view`, the verdict check below
      # would be judging another commit than the file list, so fail closed (the next tick sees the new head)
      SS_META=$("$FLEET_GH" api "repos/$REPO/pulls/$PR" --jq '"\(.changed_files) \(.head.sha)"') || sec_fail "security_file_list_unreadable: reading changed_files failed"
      SS_COUNT="${SS_META%% *}"
      [ "${SS_META#* }" = "$(jq -r '.headRefOid // ""' <<<"$VIEW")" ] || sec_fail "security_file_list_unreadable: the PR head moved while it was read"
      [[ "$SS_COUNT" =~ ^[0-9]+$ ]] || sec_fail "security_file_list_unreadable: changed_files is not a number"
    fi
    for c in "${SS_LIST[@]}"; do
      SS_CFG=(); [ -z "$c" ] || SS_CFG=(--config "$c")
      SS_OUT=$(jq -n -c --slurpfile f "$SS_FILES_TMP" --argjson n "$SS_COUNT" --argjson l "$(jq -c '.labels // []' <<<"$VIEW")" '{files:$f[0], changedFiles:$n, labels:$l}' \
        | node "$SS_SCRIPT" decide ${SS_CFG[@]+"${SS_CFG[@]}"}) || sec_fail "$(jq -r '.reason // "security_file_list_unreadable"' <<<"$SS_OUT" 2>/dev/null || echo security_file_list_unreadable)"
      if [ "$(jq -r '.required' <<<"$SS_OUT")" = true ]; then SEC_REQUIRE=1; SEC_REASONS="$(jq -c -n --argjson a "$SEC_REASONS" --argjson b "$(jq -c '.reasons' <<<"$SS_OUT")" '$a + $b | unique')"; fi
    done
  fi
fi

SECURITY_JSON="null"
REVIEW_NEEDED=0
if [ "$SEC_VERDICT" -eq 1 ]; then
  # Fail closed on every path below: no key, no head SHA, no node, or any non-zero verdict exit.
  [ -n "$SEC_KEY_FILE" ] || SEC_KEY_FILE="$CFG_KEY_FILE"
  [ -n "$SEC_KEY_FILE" ] || SEC_KEY_FILE="${FLEET_STATE:+$FLEET_STATE/security-verdict.key}"
  SV_SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../../../lib/security-verdict.mjs"
  HEAD_SHA=$(jq -r '.headRefOid // ""' <<<"$VIEW")
  if [ -z "$SEC_KEY_FILE" ] || [ -z "$HEAD_SHA" ] || ! command -v node >/dev/null || [ ! -f "$SV_SCRIPT" ]; then
    echo '{"ok":false,"state":"error","reason":"security_verdict_unconfigured: need a key file (--security-key-file, ready_requirements.security_verdict_key_file or FLEET_STATE), the PR head SHA, node and security-verdict.mjs"}' >&2
    exit 1
  fi
  SV_ARGS=(verify --repo "$REPO" --pr "$PR" --sha "$HEAD_SHA" --key-file "$SEC_KEY_FILE")
  [ "$SEC_REQUIRE" -eq 1 ] && SV_ARGS+=(--require)
  # engsys#220: with a security App configured, the comments come from REST, where GitHub states each author and the App it
  # posted through (the view's GraphQL comments carry neither), projected to what verify reads
  if [ -n "$CFG_APP" ]; then
    SV_ARGS+=(--app-slug "$CFG_APP")
    [ -z "$CFG_APP_ID" ] || SV_ARGS+=(--app-id "$CFG_APP_ID")
    "$FLEET_GH" api "repos/$REPO/issues/$PR/comments?per_page=100" --paginate 2>"$CC_WORK/comments.err" \
      | jq -s -c 'add // [] | map({id, body, createdAt: .created_at, user: (.user | if . then {login, type} else null end),
          performed_via_github_app: (.performed_via_github_app | if . then {id, slug} else null end)})' >"$CC_WORK/rest-comments.json" 2>>"$CC_WORK/comments.err" \
      || sec_fail "security_verdict_comments_unreadable: $(head -n 1 "$CC_WORK/comments.err" | head -c 300)"
    # engsys#220 review: GitHub keeps the original author and App on an edited comment, and anyone with write access can edit
    # one, so whether each comment was ever edited comes from GraphQL (lastEditedAt, includesCreatedEdit), read AFTER the REST
    # list so every comment in it is in this one too. REST updated_at is not used: it may move for other reasons than a body
    # edit. Joined by id; a comment GraphQL does not list gets edited: null, which verify treats as unknown (fails closed).
    "$FLEET_GH" api graphql --paginate -f owner="$OWNER" -f name="$NAME" -F number="$PR" -f query='
      query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
        repository(owner: $owner, name: $name) { pullRequest(number: $number) {
          comments(first: 100, after: $endCursor) { pageInfo { hasNextPage endCursor } nodes { databaseId lastEditedAt includesCreatedEdit } }
        } }
      }' 2>"$CC_WORK/edits.err" \
      | jq -s -c '[.[] | .data.repository.pullRequest.comments.nodes[]
          | {key: (.databaseId | tostring), value: ((.lastEditedAt != null) or (.includesCreatedEdit == true))}] | from_entries' \
        >"$CC_WORK/edits.json" 2>>"$CC_WORK/edits.err" \
      || sec_fail "security_verdict_comments_unreadable: the comments' edit state: $(head -n 1 "$CC_WORK/edits.err" | head -c 300)"
    jq -c --slurpfile e "$CC_WORK/edits.json" '$e[0] as $m | map((.id | tostring) as $k | . + {edited: (if ($m | has($k)) then $m[$k] else null end)} | del(.id))' \
      "$CC_WORK/rest-comments.json" >"$CC_WORK/comments.json" 2>>"$CC_WORK/edits.err" \
      || sec_fail "security_verdict_comments_unreadable: joining the edit state failed"
    SV_RC=0
    SECURITY_JSON=$(node "$SV_SCRIPT" "${SV_ARGS[@]}" <"$CC_WORK/comments.json") || SV_RC=$?
  else
    SV_RC=0
    SECURITY_JSON=$(jq -c '.comments // []' <<<"$VIEW" | node "$SV_SCRIPT" "${SV_ARGS[@]}") || SV_RC=$?
  fi
  # verdict required, none valid: its own outcome (exit 3 below), never a plain failure (engsys#231). So is a signed
  # FINDINGS on an EARLIER head with nothing signed for this one (signed_findings_on_earlier_head_unresolved): it stays
  # sticky, but only a fresh signed verdict for this head clears it, and asking for that review is the only way to get
  # one (a fix push would otherwise loop bounce -> re-ready forever). FINDINGS for THIS head stays exit 1.
  SV_STATE="$(jq -r '.state // ""' <<<"$SECURITY_JSON" 2>/dev/null || true)"
  SV_REASON="$(jq -r '.reason // ""' <<<"$SECURITY_JSON" 2>/dev/null || true)"
  if { [ "$SV_RC" -eq 1 ] && [ "$SEC_REQUIRE" -eq 1 ] && [ "$SV_STATE" = missing ]; } \
    || { [ "$SV_RC" -eq 4 ] && [ "$SV_STATE" = findings ] && [ "$SV_REASON" = signed_findings_on_earlier_head_unresolved ]; }; then
    REVIEW_NEEDED=1; SV_RC=0
  fi
  [ "$SV_RC" -ne 0 ] || [ -z "$SECURITY_JSON" ] || SECURITY_JSON=$(jq -c --argjson r "$SEC_REQUIRE" --argjson why "$SEC_REASONS" --arg l "$REVIEW_LABEL" --argjson need "$REVIEW_NEEDED" \
    '. + {requiredBy: (if $r == 1 then $why else [] end), reviewLabel: $l} + (if $need == 1 then {reviewRequired: true} else {} end)' <<<"$SECURITY_JSON" 2>/dev/null || printf '%s' "$SECURITY_JSON")
  if [ "$SV_RC" -ne 0 ]; then
    if [ -n "$SECURITY_JSON" ]; then echo "$SECURITY_JSON" >&2
    else echo '{"ok":false,"state":"error","reason":"security_verdict_check_failed"}' >&2; fi
    exit 1
  fi
fi

# The spec gate and the issue contract (engsys#330, engsys#331; Architecture § 8). This runs on every preflight: whether the PR
# is a spec PR is decided here, from the API's facts, never by a flag, so no flag turns it off. The contract check turns itself on
# (a closing issue whose trusted meta is schema 2, or a discovered merge config with ready_requirements.sdd_contract: true);
# --check-contract only forces it on. It is placed after the security block so a security failure keeps its own reason.
# Fail closed: no node, no contract-check, issue-contract or spec-slice, an unreadable fetch, snapshot, file list or closing list,
# a result that is not a JSON verdict: exit 1 with the reason on stderr.
LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../../../lib"
CC_SCRIPT="$LIB_DIR/contract-check.mjs" IC_SCRIPT="$LIB_DIR/issue-contract.mjs" SL_SCRIPT="$LIB_DIR/spec-slice.mjs"
command -v node >/dev/null && [ -f "$CC_SCRIPT" ] && [ -f "$IC_SCRIPT" ] \
  || contract_fail contract_check_unavailable "node, contract-check.mjs or issue-contract.mjs not found"
[ -f "$SL_SCRIPT" ] || contract_fail spec_validator_unavailable "spec-slice.mjs not found: spec PRs cannot be validated, so none is passed"

# The node helper for what needs the GitHub API or the spec validator (argv only; nothing from the PR reaches a shell parser).
MM_HELPER_JS='
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
const lib = process.env.MM_LIB;
const load = (f) => import(pathToFileURL(`${lib}/${f}`).href);
const [cmd, ...args] = process.argv.slice(1);
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const die = (reason, detail) => { process.stderr.write(`${JSON.stringify({ ok: false, state: "error", reason, detail: String(detail ?? "").split("\n")[0].slice(0, 400) })}\n`); process.exit(1); };
const api = async () => {
  const ic = await load("issue-contract.mjs");
  const gc = await load("gate-check.mjs");
  return { ic, gc, client: gc.ghApiClient({ gh: ic.ghRunner({ bin: ic.resolveGh(process.env), env: process.env }) }) };
};
if (cmd === "validate") {
  // the spec validator on one file: every error string it gives
  const { parseSpecFrontmatter, validateSpecFrontmatter } = await load("spec-slice.mjs");
  const { frontmatter } = parseSpecFrontmatter(fs.readFileSync(args[0], "utf8"));
  out({ errors: validateSpecFrontmatter(frontmatter).errors });
} else if (cmd === "sdd") {
  // does any discovered merge config (the API copy on the default branch, and the files named) set ready_requirements.sdd_contract: true?
  const [repo, ...files] = args;
  const { ic, client } = await api();
  const { parseYaml } = createRequire(import.meta.url)(`${lib}/yaml.cjs`);
  const texts = [];
  try {
    for (const f of files) texts.push({ source: f, text: fs.readFileSync(f, "utf8") });
    const committed = await ic.readCommittedConfig({ repo, api: client });
    if (committed.files.mergeMonster) texts.push(committed.files.mergeMonster);
  } catch (e) { die("merge_config_unreadable", e?.message ?? e); }
  let sdd = false;
  for (const t of texts) {
    let cfg;
    try { cfg = parseYaml(t.text); } catch (e) { die("merge_config_unreadable", `${t.source}: ${e?.message ?? e}`); }
    if (cfg && typeof cfg === "object" && cfg.ready_requirements && typeof cfg.ready_requirements === "object" && cfg.ready_requirements.sdd_contract === true) sdd = true;
  }
  out({ sdd });
} else if (cmd === "operator") {
  // is the PR author an operator? The operator source of the issue contract (the API copy on the default branch and the host files,
  // never the working directory), by numeric id or live team membership. A fleet App or trusted_apps bot is not an operator here.
  const [repo, login, id, type] = args;
  const { ic, client } = await api();
  const config = await ic.loadOperatorConfig({ repo, env: process.env, api: client });
  if (config.status !== "ok") die("operator_source_unreadable", config.detail);
  const warnings = config.warnings ?? [];
  if (type !== "User") { out({ operator: false, source: config.source, warnings }); process.exit(0); }
  const membership = Object.create(null);
  if (config.operatorsTeam) {
    const [org, slug] = config.operatorsTeam.split("/");
    let state = "unreadable";
    try {
      const { status, json } = await client.request("GET", `/orgs/${org}/teams/${slug}/memberships/${encodeURIComponent(login)}`);
      state = status === 404 ? "none" : status !== 200 ? "unreadable" : json?.state === "active" ? "active" : json?.state === "pending" ? "pending" : "none";
    } catch { state = "unreadable"; }
    membership[login.toLowerCase()] = state;
  }
  const t = ic.authorTrust({ type: "User", login, id: Number(id) }, config, membership);
  if (!t.trusted && t.reason === "unreadable") die("operator_source_unreadable", t.detail);
  out({ operator: t.trusted === true, source: config.source, warnings });
} else if (cmd === "finals") {
  // The final_sha of every concluded (or archived) spike/ or proto/ spec in a commit of a git store (review round 1, W2): a contained
  // branch that was pruned or deleted after concluding still counts through the code commit its spec records. Every blob under
  // docs/specs/, at any depth, is read with the frontmatter reader of spec-slice.mjs; a final_sha that is not 40 hex is skipped and counted.
  const [gitDir, ref] = args;
  const { parseSpecFrontmatter } = await load("spec-slice.mjs");
  const git = (a) => execFileSync("git", [`--git-dir=${gitDir}`, ...a], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const finals = new Set();
  let skipped = 0;
  try {
    for (const e of git(["ls-tree", "-r", "-z", "--full-tree", ref, "--", "docs/specs/"]).split("\0").filter(Boolean)) {
      const m = /^(\d{6}) (\w+) ([0-9a-f]{40,64})\t/.exec(e);
      if (!m || m[2] !== "blob") continue;
      let fm;
      try { fm = parseSpecFrontmatter(git(["cat-file", "blob", m[3]])).frontmatter || {}; } catch { continue; }
      if (!["concluded", "archived"].includes(fm.status)) continue;
      const names = (Array.isArray(fm.branch) ? fm.branch : [fm.branch]).filter((b) => typeof b === "string");
      if (!names.some((b) => /^(spike|proto)\//.test(b.replace(/[A-Z]/g, (c) => c.toLowerCase())))) continue;
      if (typeof fm.final_sha === "string" && /^[0-9a-f]{40}$/.test(fm.final_sha)) finals.add(fm.final_sha); else skipped += 1;
    }
  } catch (e) { die("finals_unreadable", e?.message ?? e); }
  out({ finals: [...finals].sort(), skipped });
} else if (cmd === "globs") {
  // security_sensitive_globs for bug escalation: the reader start-gate.mjs uses (the same sources), united with the files
  // named (--config and the in-repo copy). Every entry is kept as written; a source that cannot be read is an error, never [].
  const [repo, ...files] = args;
  const { parseYaml } = createRequire(import.meta.url)(`${lib}/yaml.cjs`);
  let sg;
  try { sg = await (await load("../scripts/start-gate.mjs")).sensitiveGlobsOf({ repo, env: process.env }); } catch (e) { die("sensitive_globs_unreadable", e?.message ?? e); }
  if (!sg || sg.error) die("sensitive_globs_unreadable", sg?.error ?? "no answer");
  const globs = new Set(sg.globs);
  for (const f of files) {
    let cfg;
    try { cfg = parseYaml(fs.readFileSync(f, "utf8")); } catch (e) { die("sensitive_globs_unreadable", `${f}: ${e?.message ?? e}`); }
    const g = cfg && typeof cfg === "object" && Object.prototype.hasOwnProperty.call(cfg, "security_sensitive_globs") ? cfg.security_sensitive_globs : [];
    if (g === null || g === undefined) continue;
    if (!Array.isArray(g) || g.some((x) => typeof x !== "string" || !x.trim() || /[\r\n]/.test(x))) die("sensitive_globs_unreadable", `${f}: security_sensitive_globs must be a list of non-empty strings`);
    for (const x of g) globs.add(x.trim());
  }
  out([...globs]);
} else die("helper_usage", cmd);
'
mm_helper() { MM_LIB="$LIB_DIR" FLEET_GH="$FLEET_GH" node --input-type=module -e "$MM_HELPER_JS" -- "$@"; }

# The PR as the API states it (never the session's word for it): the two commits, the base repository, the file count, the author,
# and GitHub's rendering of the body (body_html, the full+json media type), the only text a co-commit justification is read from
# (#422): it comes from the same read that pins head.sha, and the updated_at check below catches a body edited since.
"$FLEET_GH" api "repos/$REPO/pulls/$PR" -H "Accept: application/vnd.github.full+json" >"$CC_WORK/pull.json" 2>"$CC_WORK/err" \
  || contract_fail pull_unreadable "reading pulls/$PR failed: $(head -c 300 "$CC_WORK/err")"
BASE_SHA="$(jq -r '.base.sha // ""' "$CC_WORK/pull.json" 2>/dev/null)" || contract_fail pull_unreadable "pulls/$PR is not JSON"
PR_HEAD_SHA="$(jq -r '.head.sha // ""' "$CC_WORK/pull.json")"
BASE_REPO="$(jq -r '.base.repo.full_name // ""' "$CC_WORK/pull.json")"
CHANGED_N="$(jq -r '.changed_files // ""' "$CC_WORK/pull.json")"
for sha in "$BASE_SHA" "$PR_HEAD_SHA"; do
  case "${#sha}" in 40|64) ;; *) contract_fail pull_unreadable "pulls/$PR has no usable base or head commit" ;; esac
  case "$sha" in *[!0-9a-f]*) contract_fail pull_unreadable "pulls/$PR has no usable base or head commit" ;; esac
done
case "$BASE_REPO" in */*/*|/*|*/|"") contract_fail pull_unreadable "pulls/$PR names no base repository" ;; esac
case "$BASE_REPO" in *[!A-Za-z0-9._/-]*) contract_fail pull_unreadable "pulls/$PR names an unusable base repository" ;; esac
case "$CHANGED_N" in ""|*[!0-9]*) contract_fail file_list_unreadable "pulls/$PR has no changed_files count" ;; esac
# The head the view (and so any signed verdict) describes is the head this check reads; if it moved, the next tick sees the new one.
[ "$PR_HEAD_SHA" = "$(jq -r '.headRefOid // ""' <<<"$VIEW")" ] || contract_fail pr_head_moved "the PR head moved while it was read"
# The API's own name for the head counts too: either name being contained makes the head contained (fail closed).
PULL_HEAD_REF="$(jq -r '.head.ref | if type == "string" then . else "" end' "$CC_WORK/pull.json" 2>/dev/null)" || PULL_HEAD_REF=""
if [ "$CONTAINED_CHECKED" -eq 0 ] && [ -n "$PULL_HEAD_REF" ] && contained_head "$PULL_HEAD_REF"; then contained_check; fi

# Contained history (NA-IG-3), on every PR: see the header. anc_fail: the check could not be made, so the PR does not pass.
anc_fail() { contract_fail contained_ancestry_unreadable "$1"; }
CONTAINMENT_JSON="null"
ancestry_check() {
  local owner name lc_owner lc_name url lc_url lc_repo cache base_ref base_tip fetched n_tips n_pr shared n_spec=0 n_finals=0 n_keeps=0 rc=0
  owner="${BASE_REPO%%/*}" name="${BASE_REPO#*/}"
  { [[ $owner =~ ^[A-Za-z0-9][A-Za-z0-9-]{0,38}$ ]] && [[ $name =~ ^[A-Za-z0-9._-]{1,100}$ ]] && [ "$name" != . ] && [ "$name" != .. ]; } \
    || anc_fail "the base repository name cannot name a mirror"
  [[ $PR =~ ^[1-9][0-9]{0,9}$ ]] || anc_fail "the PR number is not a number"
  # The base branch, as pulls/N names it: a strict pattern, then git's own rule, before it reaches a refspec.
  base_ref="$(jq -r '.base.ref | if type == "string" then . else "" end' "$CC_WORK/pull.json" 2>/dev/null)" || base_ref=""
  { [[ $base_ref =~ ^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$ ]] && "${GIT_SCRUB[@]}" git check-ref-format "refs/heads/$base_ref" >/dev/null 2>&1; } \
    || anc_fail "pulls/$PR names no usable base branch"
  # The clone URL the API gives for the base repository, which must name it: https://<host>/<owner>/<name>[.git], or an absolute
  # local path ending the same way (only a test's gh serves one).
  url="$("$FLEET_GH" api "repos/$BASE_REPO" --jq '.clone_url' 2>"$CC_WORK/err")" || anc_fail "reading repos/$BASE_REPO failed: $(head -c 300 "$CC_WORK/err")"
  { [[ $url =~ ^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?/[A-Za-z0-9._/-]+$ ]] || [[ $url =~ ^/[A-Za-z0-9._/+-]+$ ]]; } \
    || anc_fail "repos/$BASE_REPO gives an unusable clone URL"
  lc_url="$(printf '%s' "$url" | LC_ALL=C tr '[:upper:]' '[:lower:]')"; lc_repo="$(printf '%s' "$BASE_REPO" | LC_ALL=C tr '[:upper:]' '[:lower:]')"
  case "$lc_url" in */"$lc_repo"|*/"$lc_repo".git) ;; *) anc_fail "the clone URL does not name $BASE_REPO" ;; esac
  # The mirror: preflight's own object cache, never a session's clone or worktree. Any process of this OS user can write to it, so a
  # symlink below the cache directory, an object alternate or a shallow file in it fails closed, no git process runs in it (its config
  # is never read), and nothing is decided from its objects: they reach this run's verified store through index-pack (review rounds
  # 1 and 2, W1 and C1).
  cache="${XDG_CACHE_HOME:-${HOME:-}/.cache}"
  case "$cache" in /*) ;; *) anc_fail "no cache directory for the mirror (HOME is not set)" ;; esac
  lc_owner="${lc_repo%%/*}" lc_name="${lc_repo#*/}"
  ANC_MIRROR="$cache/engsys/mm-preflight/$lc_owner/$lc_name.git"
  mirror_unsound "$cache" && anc_fail "the mirror $ANC_MIRROR is unsound: $MIRROR_WHY"
  if [ ! -d "$ANC_MIRROR" ]; then
    (umask 077 && mkdir -p "$(dirname "$ANC_MIRROR")" && "${GIT_SCRUB[@]}" git init -q --bare --template= "$ANC_MIRROR") >/dev/null 2>"$CC_WORK/err" \
      || anc_fail "creating the mirror failed: $(head -c 300 "$CC_WORK/err")"
  fi
  mirror_unsound "$cache" && anc_fail "the mirror $ANC_MIRROR is unsound: $MIRROR_WHY"
  [ -d "$ANC_MIRROR/objects/pack" ] || anc_fail "the mirror $ANC_MIRROR is not a bare repository"
  # a shallow mirror cuts history at its boundary (review W2); checked as a file, since no git runs there
  [ ! -e "$ANC_MIRROR/shallow" ] || anc_fail "the mirror $ANC_MIRROR is shallow"
  # Over https, git asks the same gh identity this script uses for a token; any other path is left with no helper. The file protocol is
  # allowed only when the clone URL is itself a local path (only a test's gh gives one); every other transport is refused by name.
  if [[ $FLEET_GH =~ ^[A-Za-z0-9_./+-]+$ ]]; then ANC_CRED=(-c "credential.helper=!'$FLEET_GH' auth git-credential"); fi
  case "$url" in /*) ANC_PROTO=("${LOCAL_PROTO[@]}") ;; esac
  # This run's two stores, in its own 0700 temp directory: net borrows the mirror's objects for negotiation, verified holds what
  # every rule below reads.
  ANC_NET="$CC_WORK/net.git" ANC_VERIFIED="$CC_WORK/verified.git"
  { "${GIT_SCRUB[@]}" git init -q --bare --template= "$ANC_NET" && "${GIT_SCRUB[@]}" git init -q --bare --template= "$ANC_VERIFIED" \
      && mkdir -p "$ANC_NET/objects/info" && printf '%s\n' "$ANC_MIRROR/objects" >"$ANC_NET/objects/info/alternates"; } >/dev/null 2>"$CC_WORK/err" \
    || anc_fail "creating the run's stores failed: $(head -c 300 "$CC_WORK/err")"
  # Every branch and every keep ref of the base repository, listed in one call from this run's own store. A branch tip is contained
  # when its name, folded in ASCII, starts spike/ or proto/; every contained tip counts, the PR's own head branch included (review
  # W3). A keep ref, refs/engsys/contained/<sha>, is the final_sha the prune script kept on origin before deleting a concluded
  # branch (operator decision 2026-12-10): each counts as a contained tip, and its name must be exactly the 40-hex SHA it points
  # to, or the run fails closed. Names are only compared, never passed on. Every line must be <sha><TAB><name>; ls-remote matches
  # its patterns at the tail, so names outside the two namespaces (refs/tags/refs/heads/x) are skipped by exact prefix.
  ngit ls-remote --refs "$url" 'refs/heads/*' 'refs/engsys/contained/*' >"$CC_WORK/heads.txt" 2>"$CC_WORK/err" \
    || anc_fail "listing the branches of $BASE_REPO failed: $(head -c 300 "$CC_WORK/err")"
  KEEPS="$CC_WORK/keeps.raw" LC_ALL=C awk -F '\t' '
    { if (NF != 2 || (length($1) != 40 && length($1) != 64) || $1 ~ /[^0-9a-f]/) { bad = 1; exit } }
    index($2, "refs/engsys/contained/") == 1 {
      if (length($1) != 40 || $2 != "refs/engsys/contained/" $1) { bad = 2; exit }
      print $1 > ENVIRON["KEEPS"]; next
    }
    index($2, "refs/heads/") != 1 { next }
    length($2) < 12 { bad = 1; exit }
    { l = tolower($2) }
    index(l, "refs/heads/spike/") == 1 || index(l, "refs/heads/proto/") == 1 { print $1 }
    END { exit bad }' "$CC_WORK/heads.txt" >"$CC_WORK/tips.raw" || rc=$?
  case $rc in 0) ;; 2) anc_fail "a keep ref under refs/engsys/contained/ of $BASE_REPO is not named for the 40-hex SHA it holds" ;;
    *) anc_fail "the branch list of $BASE_REPO is unreadable" ;; esac
  touch "$CC_WORK/keeps.raw"
  n_keeps="$(sort -u "$CC_WORK/keeps.raw" | wc -l | tr -d ' ')"
  sort -u "$CC_WORK/tips.raw" "$CC_WORK/keeps.raw" >"$CC_WORK/tips.txt"
  n_tips="$(wc -l <"$CC_WORK/tips.txt" | tr -d ' ')"
  # the base branch's tip, as the remote lists it (the line was validated above)
  base_tip="$(BR="refs/heads/$base_ref" LC_ALL=C awk -F '\t' '$2 == ENVIRON["BR"] { print $1 }' "$CC_WORK/heads.txt")"
  [ -n "$base_tip" ] || anc_fail "$BASE_REPO has no branch $base_ref"
  # Negotiation: the SHAs this run knows (the remote's, and the base tip the mirror last recorded, as a plain file) that the mirror
  # holds become refs of the net store, so the fetch from GitHub is incremental. They only steer what GitHub sends.
  { cat "$CC_WORK/tips.txt"; printf '%s\n%s\n' "$base_tip" "$PR_HEAD_SHA"; keep_base; } \
    | LC_ALL=C grep -E '^([0-9a-f]{40}|[0-9a-f]{64})$' | sort -u | ngit cat-file --batch-check 2>/dev/null \
    | awk '$2 == "commit" { printf "create refs/have/%d %s\n", NR, $1 }' >"$CC_WORK/haves.txt" || true
  ngit update-ref --stdin <"$CC_WORK/haves.txt" >/dev/null 2>&1 || true
  # One fetch from GitHub into the net store's namespace: the PR head, the base branch, each contained tip by its SHA.
  {
    printf '+refs/pull/%s/head:%s/head\n' "$PR" "$ANC_NS"
    printf '+refs/heads/%s:%s/base\n' "$base_ref" "$ANC_NS"
    awk -v ns="$ANC_NS" '{ printf "+%s:%s/tip/%d\n", $1, ns, NR }' "$CC_WORK/tips.txt"
  } >"$CC_WORK/refspecs.txt"
  ngit fetch --no-tags --no-write-fetch-head --quiet --stdin "$url" <"$CC_WORK/refspecs.txt" >/dev/null 2>"$CC_WORK/err" \
    || anc_fail "fetching the PR head, the base branch and $n_tips contained tip(s) of $BASE_REPO failed: $(head -c 300 "$CC_WORK/err")"
  # what GitHub's refs/pull/N/head names must be the API's head
  fetched="$(ngit rev-parse --verify --quiet "$ANC_NS/head^{commit}" 2>/dev/null)" || fetched=""
  [ "$fetched" = "$PR_HEAD_SHA" ] || anc_fail "refs/pull/$PR/head is not the head pulls/$PR names (it moved?)"
  cache_packs
  # This run's verified store, filled from the net store by the SHAs GitHub gave: head.sha, base.sha, the base tip and every
  # contained tip. index-pack hashes what arrives, so a forged or missing object (in the mirror or anywhere) fails this fetch.
  {
    printf '%s:refs/v/head\n%s:refs/v/base\n%s:refs/v/basetip\n' "$PR_HEAD_SHA" "$BASE_SHA" "$base_tip"
    awk '{ printf "%s:refs/v/tip/%d\n", $1, NR }' "$CC_WORK/tips.txt"
  } >"$CC_WORK/vrefspecs.txt"
  verify_fetch <"$CC_WORK/vrefspecs.txt" \
    || anc_fail "the PR head, the base or a contained tip did not come out of the mirror whole (a missing, moved or forged object): $(head -c 300 "$CC_WORK/err")"
  [ "$(vgit rev-parse --is-shallow-repository 2>/dev/null)" = false ] || anc_fail "the run's store is shallow"
  # Contained branches that were pruned or deleted after concluding (review round 1, W2, operator decision 2026-12-10): the final_sha
  # every concluded (or archived) spike/ or proto/ spec on the base branch records counts as a contained tip. The specs are read from
  # the base tip in the verified store; each final_sha is fetched from GitHub by its SHA and then into that store, and one that cannot
  # be is contained_ancestry_unreadable (fail closed). A branch deleted by hand without a concluded spec is not seen (Security § 7).
  FINALS_JSON="$("${GIT_SCRUB[@]}" MM_LIB="$LIB_DIR" node --input-type=module -e "$MM_HELPER_JS" -- finals "$ANC_VERIFIED" refs/v/basetip 2>"$CC_WORK/err")" \
    || anc_fail "the concluded specs on $base_ref could not be read: $(head -c 300 "$CC_WORK/err")"
  jq -r '.finals[]' <<<"$FINALS_JSON" >"$CC_WORK/finals.txt" || anc_fail "the concluded specs on $base_ref gave no list"
  n_finals="$(wc -l <"$CC_WORK/finals.txt" | tr -d ' ')"
  if [ "$n_finals" -gt 0 ]; then
    awk -v ns="$ANC_NS" '{ printf "+%s:%s/final/%d\n", $1, ns, NR }' "$CC_WORK/finals.txt" \
      | ngit fetch --no-tags --no-write-fetch-head --quiet --stdin "$url" >/dev/null 2>"$CC_WORK/err" \
      || anc_fail "fetching the final_sha of $n_finals concluded spike/ or proto/ spec(s) from $BASE_REPO failed: $(head -c 300 "$CC_WORK/err")"
    cache_packs
    awk '{ printf "%s:refs/v/final/%d\n", $1, NR }' "$CC_WORK/finals.txt" | verify_fetch \
      || anc_fail "a recorded final_sha did not come out of the mirror whole: $(head -c 300 "$CC_WORK/err")"
    sort -u "$CC_WORK/tips.txt" "$CC_WORK/finals.txt" -o "$CC_WORK/tips.txt"
  fi
  # the base tip, for the next run's negotiation (a plain file: a forged one only makes a fetch less incremental)
  { printf '%s\n' "$base_tip" >"$ANC_MIRROR/mm-keep-base.$$" && mv -f "$ANC_MIRROR/mm-keep-base.$$" "$ANC_MIRROR/mm-keep-base"; } 2>/dev/null || true
  mirror_maintenance
  fetched="$(vgit rev-parse --verify --quiet "refs/v/head^{commit}" 2>/dev/null)" || fetched=""
  [ "$fetched" = "$PR_HEAD_SHA" ] || anc_fail "the run's store does not hold head.sha"
  # every contained tip (a branch, a keep ref, a recorded final_sha) must be a commit: anything else fails closed
  if [ -s "$CC_WORK/tips.txt" ]; then
    vgit cat-file --batch-check='%(objecttype)' <"$CC_WORK/tips.txt" >"$CC_WORK/tiptypes.txt" 2>/dev/null || : >"$CC_WORK/tiptypes.txt"
    if [ "$(LC_ALL=C grep -cx commit "$CC_WORK/tiptypes.txt")" != "$(wc -l <"$CC_WORK/tips.txt" | tr -d ' ')" ]; then
      anc_fail "a contained tip, keep ref or recorded final_sha of $BASE_REPO is not a commit"
    fi
  fi
  # base.sha must be the base branch's tip or in its history (review round 1, I2)
  vgit merge-base --is-ancestor "$BASE_SHA" refs/v/basetip 2>/dev/null || anc_fail "the base commit $BASE_SHA is not in the base branch's history"
  # base..head, without what the base branch already holds; then the same less what any contained tip reaches.
  printf '%s\n' "$PR_HEAD_SHA" "^$BASE_SHA" "^refs/v/basetip" | vgit rev-list --stdin 2>"$CC_WORK/err" | sort >"$CC_WORK/pr-commits.txt" \
    || anc_fail "listing base..head failed: $(head -c 300 "$CC_WORK/err")"
  { printf '%s\n' "$PR_HEAD_SHA" "^$BASE_SHA" "^refs/v/basetip"; sed 's/^/^/' "$CC_WORK/tips.txt"; } | vgit rev-list --stdin 2>"$CC_WORK/err" | sort >"$CC_WORK/pr-own.txt" \
    || anc_fail "listing base..head less the contained tips failed: $(head -c 300 "$CC_WORK/err")"
  shared="$(comm -23 "$CC_WORK/pr-commits.txt" "$CC_WORK/pr-own.txt")"
  n_pr="$(wc -l <"$CC_WORK/pr-commits.txt" | tr -d ' ')"
  # A contained head that passed the docs-only rule may carry spec-only commits a contained branch also holds (its own spec-first
  # commit, a land-spec conclusion): each such shared commit is let through only when it has one parent and changes only
  # docs/specs/<name>.md regular files. Any other shared commit, code that was added and later removed included, still bounces.
  if [ -n "$shared" ] && [ "$CONTAINED_CHECKED" -eq 1 ]; then
    n_spec="$(printf '%s\n' "$shared" | wc -l | tr -d ' ')"
    shared="$(export LC_ALL=C; while IFS= read -r c; do spec_only_commit "$c" || printf '%s\n' "$c"; done <<<"$shared")"
    n_spec=$((n_spec - $(printf '%s' "$shared" | grep -c . || true)))
  fi
  if [ -n "$shared" ]; then
    bounce_fail contained_commit_ancestry "$(printf '%s\n' "$shared" | wc -l | tr -d ' ') of the $n_pr commit(s) in base..head are reachable from a spike/ or proto/ branch tip (NA-IG-3: contained history reaches the default branch only through /promote): $(printf '%s\n' "$shared" | head -n 5 | tr '\n' ' ')"
  fi
  CONTAINMENT_JSON="$(jq -n -c --arg h "$PULL_HEAD_REF" --argjson c "$CONTAINED_CHECKED" --argjson t "$n_tips" --argjson n "$n_pr" \
    --argjson s "$n_spec" --argjson f "$n_finals" --argjson k "$(jq '.skipped' <<<"$FINALS_JSON")" --argjson r "$n_keeps" \
    '{head: $h, docsOnlyChecked: ($c == 1), ancestry: {containedTips: $t, keepRefs: $r, recordedFinals: $f, finalsSkipped: $k, commits: $n, shared: 0, sharedSpecOnly: $s}}')"
}
# spec_only_commit <sha>: one parent, and every path it changes is docs/specs/<name>.md, a regular file on both sides.
spec_only_commit() {
  local parents meta path n=0
  parents="$(vgit rev-list --parents -n 1 "$1" 2>/dev/null)" || return 1
  [ "$(printf '%s' "$parents" | wc -w | tr -d ' ')" = 2 ] || return 1
  while IFS= read -r -d '' meta && IFS= read -r -d '' path; do
    n=$((n + 1))
    [[ $path =~ $DOCS_ONLY_RE ]] || return 1
    case "${meta:1:6} ${meta:8:6}" in
      000000\ 100644|000000\ 100755|100644\ 000000|100755\ 000000|100644\ 100644|100644\ 100755|100755\ 100644|100755\ 100755) ;;
      *) return 1 ;;
    esac
  done < <(vgit diff-tree --no-commit-id --no-renames -r -z --raw "$1" 2>/dev/null)
  [ "$n" -gt 0 ]
}
# mirror_unsound <cache dir>: true (with MIRROR_WHY) when a path from <cache>/engsys down to the mirror's own files is a symlink, the
# mirror is not this user's, or it names another object store (objects/info/alternates or http-alternates).
MIRROR_WHY=""
mirror_unsound() {
  local d="$1/engsys" p
  for p in "$d" "$d/mm-preflight" "$(dirname "$ANC_MIRROR")" "$ANC_MIRROR" "$ANC_MIRROR/config" "$ANC_MIRROR/HEAD" "$ANC_MIRROR/objects" \
    "$ANC_MIRROR/objects/info" "$ANC_MIRROR/objects/pack" "$ANC_MIRROR/refs" "$ANC_MIRROR/packed-refs" "$ANC_MIRROR/info" "$ANC_MIRROR/hooks"; do
    if [ -L "$p" ]; then MIRROR_WHY="$p is a symlink"; return 0; fi
  done
  if [ -e "$ANC_MIRROR" ] && [ ! -O "$ANC_MIRROR" ]; then MIRROR_WHY="it is not owned by this user"; return 0; fi
  for p in alternates http-alternates; do
    if [ -e "$ANC_MIRROR/objects/info/$p" ]; then MIRROR_WHY="it names another object store (objects/info/$p)"; return 0; fi
  done
  return 1
}
# keep_base: the base tip the mirror last recorded, read only from a regular file and at most 65 bytes (a FIFO or a symlink to a
# device there must not hang or slow the run; review round 3, I3).
keep_base() {
  local k="$ANC_MIRROR/mm-keep-base"
  if [ -f "$k" ] && [ ! -L "$k" ]; then head -c 65 "$k" 2>/dev/null | head -n 1; fi
  return 0
}
# verify_fetch < refspecs: fetch <sha>:<ref> lines from the net store into the verified store (local transport only).
verify_fetch() {
  vgit "${LOCAL_PROTO[@]}" -c uploadpack.allowAnySHA1InWant=true -c fetch.fsckObjects=false \
    fetch --no-tags --no-write-fetch-head --quiet --stdin "$ANC_NET" >/dev/null 2>"$CC_WORK/err"
}
# cache_packs: copy the net store's new packs into the mirror as plain files (pack, then index, each renamed into place), so the next
# run negotiates from them. Only a cache: a failure warns.
cache_packs() {
  local f b
  for f in "$ANC_NET"/objects/pack/pack-*.pack; do
    [ -f "$f" ] || continue
    b="$(basename "$f" .pack)"
    [ ! -f "$ANC_MIRROR/objects/pack/$b.idx" ] || continue
    { cp "$f" "$ANC_MIRROR/objects/pack/.$b.pack.$$" && cp "${f%.pack}.idx" "$ANC_MIRROR/objects/pack/.$b.idx.$$" \
        && mv -f "$ANC_MIRROR/objects/pack/.$b.pack.$$" "$ANC_MIRROR/objects/pack/$b.pack" \
        && mv -f "$ANC_MIRROR/objects/pack/.$b.idx.$$" "$ANC_MIRROR/objects/pack/$b.idx"; } 2>/dev/null \
      || echo "mm-preflight: warning: caching a pack in the mirror $ANC_MIRROR failed" >&2
  done
}
# mirror_maintenance: past 2000 loose objects or 20 packs (counted as files: no git runs in the mirror), the verified store is repacked
# and its one pack replaces the mirror's objects, swapped in by rename. Bounded and best-effort: a failure only warns (round 1, I7).
mirror_maintenance() {
  local loose packs new="$ANC_MIRROR/objects.new.$$" old="$ANC_MIRROR/objects.old.$$"
  loose="$(find "$ANC_MIRROR/objects" -type f -path '*/objects/[0-9a-f][0-9a-f]/*' 2>/dev/null | wc -l | tr -d ' ')"
  packs="$(find "$ANC_MIRROR/objects/pack" -type f -name 'pack-*.pack' 2>/dev/null | wc -l | tr -d ' ')"
  if [ "$loose" -gt 2000 ] || [ "$packs" -gt 20 ]; then
    { vgit repack -adq && mkdir -p "$new/pack" "$new/info" && cp "$ANC_VERIFIED"/objects/pack/pack-*.pack "$ANC_VERIFIED"/objects/pack/pack-*.idx "$new/pack/" \
        && mv "$ANC_MIRROR/objects" "$old" && mv "$new" "$ANC_MIRROR/objects" && rm -rf "$old"; } >/dev/null 2>&1 \
      || echo "mm-preflight: warning: repacking the mirror $ANC_MIRROR failed; it keeps working, but grows" >&2
  fi
}
ancestry_check

# The file list: paginated REST, renames' old paths included (list_pr_files). A read that fails fails the preflight. A list that
# is not the whole PR (shorter than changed_files, or GitHub's cap of 3000) is kept as what it is: the contract check refuses it
# below, and a PR whose list is incomplete is never classified as a spec PR.
list_pr_files || contract_fail file_list_unreadable "listing the PR files failed: $(head -c 300 "$CC_WORK/files.err")"
FILES_N="$(jq 'length' "$CC_WORK/files.json")"

# The closing list: read from the view, as a list. Anything else is unreadable, which fails closed (a PR whose closing list is not
# known to be empty is never a spec PR). CLOSING_N counts every reference, this repository's or not.
CLOSING_N="$(jq -r '.closingIssuesReferences | if type == "array" then length else error("not a list") end' <<<"$VIEW" 2>/dev/null)" \
  || contract_fail closing_issues_unreadable "closingIssuesReferences is not a list"
# A spec head cannot close an issue: a same-repository head (head.ref from the API) starting `spec/` is a land-spec PR, and its body is
# not a place to attach an issue to (a closing keyword in an edited body would otherwise open the contract path for a spec PR).
if [ "$CLOSING_N" -gt 0 ] && jq -e --arg b "$BASE_REPO" '((.head.ref // "") | ascii_downcase | startswith("spec/")) and (((.head.repo.full_name // "") | ascii_downcase) == ($b | ascii_downcase))' "$CC_WORK/pull.json" >/dev/null 2>&1; then
  contract_fail spec_pr_closes_issue "a spec/ branch of this repository closes an issue; remove the closing keyword (use Refs #N)"
fi

# The closing issues of this repository, each fetched here under the fleet identity (jq has made them numbers).
ISSUE_NUMS="$(jq -r --arg repo "$BASE_REPO" '[.closingIssuesReferences[]?
  | select((.number | type) == "number" and .number > 0 and .number == (.number | floor))
  | select(.repository == null or ((((.repository.owner.login // "") + "/" + (.repository.name // "")) | ascii_downcase) == ($repo | ascii_downcase)))
  | .number] | unique | .[]' <<<"$VIEW")" || contract_fail issue_fetch_failed "closingIssuesReferences is unreadable"
CC_ARGS=()
SCHEMA2=0
BUG=0
for n in $ISSUE_NUMS; do
  # cwd is the script's own directory, not a clone; the ceiling stops git looking above it for one
  ( cd "$CC_WORK/run" && GIT_CEILING_DIRECTORIES="$CC_WORK" node "$IC_SCRIPT" fetch "$n" --repo "$BASE_REPO" ) >"$CC_WORK/fetch.out" 2>"$CC_WORK/fetch.err" \
    || contract_fail issue_fetch_failed "issue #$n of $BASE_REPO could not be read: $(head -c 400 "$CC_WORK/fetch.err")"
  cat "$CC_WORK/fetch.err" >&2   # its warnings (operator_source_default, unreadable parts) stay visible
  # drop any recorded base: contract-check's fall-back to one must not be reachable from the merge gate
  jq -e 'type == "object"' "$CC_WORK/run/tmp/issue-$n.json" >/dev/null 2>&1 \
    && jq 'del(.base)' "$CC_WORK/run/tmp/issue-$n.json" >"$CC_WORK/issue-$n.json" \
    || contract_fail issue_fetch_failed "issue #$n: the fetched record is unreadable"
  # Trust that could not be decided is not "no meta" (engsys#331 review, general 3): an operator source that was not read, an issue
  # body that was not returned, a text set aside as unreadable, or any part of the read that failed (the comment list, the team, a
  # membership, an App id) fails the preflight, for every closing issue, marker or not.
  jq -e '.status == "ok" and ((.issue.body | type) == "string") and ([.contract.ignored[]? | select(.reason == "unreadable")] | length == 0)
    and (((.unreadable // []) | length) == 0)' "$CC_WORK/issue-$n.json" >/dev/null 2>&1 \
    || contract_fail issue_trust_unreadable "issue #$n of $BASE_REPO: trust could not be decided ($(jq -r '[(if .status != "ok" then "status \(.status)" else empty end), (.unreadable[]?.where // empty), (.contract.ignored[]? | select(.reason == "unreadable") | .where // "a text")] | unique | join(", ")' "$CC_WORK/issue-$n.json" 2>/dev/null | head -c 300))"
  CC_ARGS+=(--issue-json "$CC_WORK/issue-$n.json")
  # a trusted meta (never a forged one: `contract.meta` is null then) that is not schema 1 turns the contract check on
  if jq -e '.contract.meta != null and (((.contract.meta.schema // "1") | tostring) != "1")' "$CC_WORK/issue-$n.json" >/dev/null 2>&1; then SCHEMA2=1; fi
  # a trusted bug turns on the bug rules' inputs below (engsys#376): the added lines and security_sensitive_globs
  if jq -e '.contract.meta != null and .contract.meta.track == "bug"' "$CC_WORK/issue-$n.json" >/dev/null 2>&1; then BUG=1; fi
done

# Is this a spec-only PR (NA-IG-9)? Every one of these, from the API's own facts: at least one file, the list is the whole PR (as long as
# changed_files, which GitHub lists up to 3000), every path (both of a rename) is docs/specs/<name>.md without a control character
# (jq's `$` accepts a trailing newline, `\z` does not), and the closing list was read and is empty.
SPEC_ONLY=0
if jq -e --argjson n "$CHANGED_N" --argjson c "$CLOSING_N" '
  $c == 0 and $n >= 1 and $n <= 3000 and length == $n
  and all(.[]; [.filename, (.previous_filename // empty)] | all(.[];
    type == "string" and (test("[\u0001-\u001f\u007f]") or contains("\u0000") | not) and test("^docs/specs/[^/]+\\.md\\z")))' "$CC_WORK/files.json" >/dev/null 2>&1; then
  SPEC_ONLY=1
fi

# Whether the contract check runs: never for a spec-only PR, else when forced, when a closing issue is schema 2, or when a discovered
# merge config (the API copy on the default branch included) sets ready_requirements.sdd_contract: true. Nothing turns it off.
CONTRACT_ON="$CHECK_CONTRACT"
[ "$SCHEMA2" -eq 0 ] || CONTRACT_ON=1
if [ "$SPEC_ONLY" -eq 0 ] && [ "$CONTRACT_ON" -eq 0 ]; then
  SDD_JSON="$(mm_helper sdd "$BASE_REPO" ${SS_CONFIGS[@]+"${SS_CONFIGS[@]}"} 2>"$CC_WORK/err")" \
    || { if jq -e 'type == "object" and .ok == false' "$CC_WORK/err" >/dev/null 2>&1; then cat "$CC_WORK/err" >&2; exit 1; fi; contract_fail merge_config_unreadable "$(head -c 300 "$CC_WORK/err")"; }
  [ "$(jq -r '.sdd' <<<"$SDD_JSON" 2>/dev/null)" != true ] || CONTRACT_ON=1
fi
[ "$SPEC_ONLY" -eq 0 ] || CONTRACT_ON=0

# fetch_blob <sha> <path> <outfile>: a file of the base repository through the contents API at a commit SHA.
# 0 written, 3 absent (404), 4 not a regular file (a directory, a symlink, a submodule, a path the API resolved elsewhere),
# 1 anything else (a failed read, a file over the contents API's 1 MiB).
# Each path segment is percent-encoded, so a name with a space, `+`, `?`, `#`, `%` or any other character reaches the API as
# that one path at that one ref (engsys#331 review, Nyx F3); the answer must still name exactly that path.
fetch_blob() {
  local enc
  enc="$(jq -rn --arg p "$2" '$p | split("/") | map(@uri) | join("/")')" || return 1
  "$FLEET_GH" api "repos/$BASE_REPO/contents/$enc?ref=$1" >"$CC_WORK/spec.json" 2>"$CC_WORK/spec.err" </dev/null || {
    grep -q 'HTTP 404' "$CC_WORK/spec.err" && return 3
    return 1
  }
  if jq -e 'type == "array"' "$CC_WORK/spec.json" >/dev/null 2>&1; then return 4; fi
  jq -e 'type == "object"' "$CC_WORK/spec.json" >/dev/null 2>&1 || return 1
  jq -e --arg p "$2" '.type == "file" and .path == $p' "$CC_WORK/spec.json" >/dev/null 2>&1 || return 4
  jq -e '.encoding == "base64" and (.content | type) == "string" and (.size | type) == "number"' "$CC_WORK/spec.json" >/dev/null 2>&1 || return 1
  jq -e '.size <= 1048576' "$CC_WORK/spec.json" >/dev/null 2>&1 || { echo "the file is over the contents API's 1 MiB" >"$CC_WORK/spec.err"; return 1; }
  jq -j '.content | gsub("\\s"; "") | @base64d' "$CC_WORK/spec.json" >"$3" 2>/dev/null || return 1
  [ "$(wc -c <"$3" | tr -d ' ')" = "$(jq -r '.size' "$CC_WORK/spec.json")" ] || return 1
}

CONTRACT_JSON="null"
if [ "$CONTRACT_ON" -eq 1 ]; then
  [ "$FILES_N" = "$CHANGED_N" ] && [ "$CHANGED_N" -le 3000 ] \
    || contract_fail file_list_unreadable "the file list has $FILES_N entries, the PR changes $CHANGED_N (GitHub lists at most 3000)"
  jq -e '[.[] | .filename, (.previous_filename // empty) | (type == "string") and ((contains("\n") or contains("\r") or contains("\u0000")) | not)] | all' "$CC_WORK/files.json" >/dev/null \
    || contract_fail file_list_unreadable "a changed path has a line break or is not text"
  jq -r '.[] | .filename, (.previous_filename // empty)' "$CC_WORK/files.json" >"$CC_WORK/changed.txt"
  # An empty diff would pass anything: refuse a base that is the head or has the head in its history.
  [ "$BASE_SHA" != "$PR_HEAD_SHA" ] || contract_fail base_not_before_head "the PR's base is its head"
  CMP="$("$FLEET_GH" api "repos/$REPO/compare/$BASE_SHA...$PR_HEAD_SHA?per_page=1" --jq '.status' 2>"$CC_WORK/err")" \
    || contract_fail base_unreadable "comparing the base with the head failed: $(head -c 300 "$CC_WORK/err")"
  case "$CMP" in
    ahead|diverged) ;;
    identical|behind) contract_fail base_not_before_head "the PR's head is already in its base's history ($CMP): the diff is empty" ;;
    *) contract_fail base_unreadable "comparing the base with the head gave '$CMP'" ;;
  esac

  # Each spec the contract needs, at the base and at the head: the cited ones both sides, and every changed docs/specs file no
  # issue cites at the base only (contract-check lists an existing one as a spec edit, whatever `touches` says).
  echo '{}' >"$CC_WORK/base-snap.json"; echo '{}' >"$CC_WORK/head-snap.json"
  CITED=""
  for n in $ISSUE_NUMS; do
    CITED="$CITED
$(jq -r '.contract.meta.spec_refs[]? | select(type == "string") | split("#")[0] | gsub("^\\s+|\\s+$"; "")' "$CC_WORK/issue-$n.json")"
  done
  CITED="$(printf '%s\n' "$CITED" | tr -s '/' | sort -u)"   # contract-check collapses repeated slashes the same way
  CHANGED_SPECS="$(tr -s '/' <"$CC_WORK/changed.txt" | grep -E '^docs/specs/.*\.md$' | sort -u || true)"
  ALL_SPECS="$(printf '%s\n%s\n' "$CITED" "$CHANGED_SPECS" | sort -u)"
  while IFS= read -r p; do
    [ -n "$p" ] || continue
    # every path contract-check's lexicalSpecPath accepts is fetched, whatever its characters or length (fetch_blob percent-encodes
    # it); any other is left out, and contract-check reports it (invalid_spec_path). A read that fails is spec_snapshot_unreadable.
    case "$p" in docs/specs/*.md) ;; *) continue ;; esac
    case "/$p/" in */../*|*/./*) continue ;; esac
    # a file the PR adds is not "on the base", whatever the base's answer
    ADDED="$(jq -r --arg p "$p" 'any(.[]; .filename == $p and (.status == "added" or .status == "renamed" or .status == "copied"))' "$CC_WORK/files.json")"
    # a here-string, not a pipe: grep -q at the end of a pipe under pipefail can fail on the writer's SIGPIPE (SC2337)
    if grep -Fxq -- "$p" <<<"$CITED"; then CITED_HERE=1; else CITED_HERE=0; fi
    for side in base head; do
      # an uncited changed spec is only asked whether it exists at the base
      [ "$side" = base ] || [ "$CITED_HERE" = 1 ] || continue
      if [ "$side" = base ]; then ref="$BASE_SHA"; else ref="$PR_HEAD_SHA"; fi
      rc=0; fetch_blob "$ref" "$p" "$CC_WORK/spec.txt" || rc=$?
      case "$rc" in
        0) if [ "$side" = head ] || [ "$ADDED" != true ]; then
             jq --arg p "$p" --rawfile c "$CC_WORK/spec.txt" '. + {($p): $c}' "$CC_WORK/$side-snap.json" >"$CC_WORK/snap.new" && mv "$CC_WORK/snap.new" "$CC_WORK/$side-snap.json" \
               || contract_fail spec_snapshot_unreadable "could not record $p at the $side"
           fi ;;
        3) ;;   # absent there
        *) contract_fail spec_snapshot_unreadable "$p at the $side ($ref) could not be read as a regular file: $(head -c 300 "$CC_WORK/spec.err")" ;;
      esac
    done
  done <<<"$ALL_SPECS"

  # The bug rules' inputs (engsys#376). The added lines: the ancestry check's own store of this run (every object in it was hashed on
  # arrival; it holds head.sha and the base's history), its HEAD set to head.sha, so contract-check diffs base.sha...HEAD.
  # security_sensitive_globs: start-gate's sources and preflight's own, united. Either failing fails the preflight.
  # engsys#515: a co-commit justification never clears a sensitive path, so any PR body needs the globs too. No phrase test:
  # the section is found in body_html, where `Co-commit  justification` or `Co-*commit*` still render as the heading (#528).
  CC_ROOT="$CC_WORK/run" BUG_ARGS=() NEED_GLOBS="$BUG"
  if [ "$NEED_GLOBS" -ne 1 ] && jq -e '(.body // "") | test("\\S")' <<<"$VIEW" >/dev/null 2>&1; then NEED_GLOBS=1; fi
  if [ "$BUG" -eq 1 ]; then
    CC_ROOT="$ANC_VERIFIED"
    { [ -n "$CC_ROOT" ] && vgit update-ref --no-deref HEAD "$PR_HEAD_SHA"; } >/dev/null 2>"$CC_WORK/err" \
      || contract_fail added_lines_unreadable "the head commit could not be set up for the diff: $(head -c 300 "$CC_WORK/err")"
    BUG_ARGS=(--base "$BASE_SHA")
  fi
  if [ "$NEED_GLOBS" -eq 1 ]; then
    GLOBS_JSON="$(mm_helper globs "$BASE_REPO" ${SS_CONFIGS[@]+"${SS_CONFIGS[@]}"} 2>"$CC_WORK/err")" \
      || { if jq -e 'type == "object" and .ok == false' "$CC_WORK/err" >/dev/null 2>&1; then cat "$CC_WORK/err" >&2; exit 1; fi
           contract_fail sensitive_globs_unreadable "$(head -c 300 "$CC_WORK/err")"; }
    jq -e 'type == "array" and all(.[]; type == "string")' <<<"$GLOBS_JSON" >/dev/null 2>&1 \
      || contract_fail sensitive_globs_unreadable "security_sensitive_globs did not come back as a list"
    printf '%s\n' "$GLOBS_JSON" >"$CC_WORK/globs.json"
    BUG_ARGS+=(--sensitive-globs-file "$CC_WORK/globs.json")
  fi
  PR_BODY_TMP="$(mktemp)"
  jq -r '.body // ""' <<<"$VIEW" >"$PR_BODY_TMP"
  # body_html from the pulls/N read above (#422). Without it the justification clears nothing, and contract-check says why.
  HTML_ARGS=()
  if jq -e '(.body_html | type) == "string"' "$CC_WORK/pull.json" >/dev/null 2>&1; then
    PR_HTML_TMP="$(mktemp)"
    jq -j '.body_html' "$CC_WORK/pull.json" >"$PR_HTML_TMP"
    HTML_ARGS=(--pr-body-html-file "$PR_HTML_TMP")
  fi
  CC_RC=0
  CONTRACT_JSON="$(cd "$CC_WORK/run" && "${GIT_SCRUB[@]}" node "$CC_SCRIPT" --repo-root "$CC_ROOT" --phase pr --pr-body-file "$PR_BODY_TMP" ${HTML_ARGS[@]+"${HTML_ARGS[@]}"} \
    --changed-files-file "$CC_WORK/changed.txt" --spec-snapshot "$CC_WORK/base-snap.json" --head-snapshot "$CC_WORK/head-snap.json" --no-test-id-check \
    ${BUG_ARGS[@]+"${BUG_ARGS[@]}"} ${CC_ARGS[@]+"${CC_ARGS[@]}"} 2>"$CC_WORK/cc.err")" || CC_RC=$?
  rm -f "$PR_BODY_TMP" "${PR_HTML_TMP:-}"; PR_BODY_TMP="" PR_HTML_TMP=""
  if [ "$CC_RC" -ne 0 ] || ! jq -e 'type == "object" and .ok == true' <<<"$CONTRACT_JSON" >/dev/null 2>&1; then
    # a verdict is printed as is; anything else (a usage error, a crash) is its own failure
    if jq -e 'type == "object" and .ok == false' <<<"$CONTRACT_JSON" >/dev/null 2>&1; then echo "$CONTRACT_JSON" >&2; exit 1; fi
    contract_fail contract_check_failed "contract-check exited $CC_RC: $(head -c 400 "$CC_WORK/cc.err")"
  fi
  # The merge gate is the authority for the regression-id rule: a diff contract-check could not read is a failure here, never
  # the regression_test_unchecked warning (engsys#376).
  if jq -e '(.warnings // []) | index("regression_test_unchecked") != null' <<<"$CONTRACT_JSON" >/dev/null 2>&1; then
    contract_fail added_lines_unreadable "the PR's added lines could not be read, so a bug spec's regression id cannot be checked: $(head -c 300 "$CC_WORK/cc.err")"
  fi
  cat "$CC_WORK/cc.err" >&2   # warnings (legacy_meta) stay visible
fi

# The spec gate. kind spec_only: the contract is skipped, each changed spec is validated at the head SHA, and a violation the same
# file's base blob (at the same path, at base.sha) already has is only a warning. kind spec_edit: any other PR that changes a spec,
# decided whatever CONTRACT_ON says (engsys#331 review): with the contract on, contract-check's specEdits (an edit of an existing spec
# that a closeout does not explain, or a spec the PR adds); with it off, every changed path (either side of a rename) under
# docs/specs/ ending .md (contract-check's lexicalSpecPath rule), with no closeout exemption (closeouts belong to schema 2 work, where the
# contract is on). Every changed spec on the PR is validated at the head the same way. Either kind is operator-gated at READY through
# the same path as rulesetGate.
# validate_specs <tsv of status, path>: the validator at head.sha on each, a violation the base blob already has only a warning.
validate_specs() {
  local st p rc HV HEAD_ERRS BASE_ERRS BV NEW_ERRS="[]"
  while IFS=$'\t' read -r st p; do
    [ -n "$p" ] || continue
    [ "$st" != removed ] || continue   # nothing at the head to read or validate
    rc=0; fetch_blob "$PR_HEAD_SHA" "$p" "$CC_WORK/head.md" || rc=$?
    case "$rc" in
      0) ;;
      4) contract_fail spec_only_not_regular "$p at the head ($PR_HEAD_SHA) is not a regular file (a symlink, a submodule or a directory)" ;;
      *) contract_fail spec_head_unreadable "$p at the head ($PR_HEAD_SHA) could not be read: $(head -c 300 "$CC_WORK/spec.err")" ;;
    esac
    HV="$(mm_helper validate "$CC_WORK/head.md" 2>"$CC_WORK/err")" || contract_fail spec_validator_failed "validating $p: $(head -c 300 "$CC_WORK/err")"
    HEAD_ERRS="$(jq -c '.errors' <<<"$HV")" || contract_fail spec_validator_failed "validating $p gave no result"
    [ "$HEAD_ERRS" != "[]" ] || continue
    BASE_ERRS="[]"
    case "$st" in
      added|renamed|copied) ;;   # a new file has no pre-existing violation
      *)
        rc=0; fetch_blob "$BASE_SHA" "$p" "$CC_WORK/base.md" || rc=$?
        case "$rc" in
          0) BV="$(mm_helper validate "$CC_WORK/base.md" 2>"$CC_WORK/err")" || contract_fail spec_validator_failed "validating $p at the base: $(head -c 300 "$CC_WORK/err")"
             BASE_ERRS="$(jq -c '.errors' <<<"$BV")" || contract_fail spec_validator_failed "validating $p at the base gave no result" ;;
          3) ;;   # a 404 on the base side: the file is new
          *) contract_fail spec_base_unreadable "$p at the base ($BASE_SHA) could not be read: $(head -c 300 "$CC_WORK/spec.err")" ;;
        esac ;;
    esac
    NEW_ERRS="$(jq -c --arg p "$p" --argjson h "$HEAD_ERRS" --argjson b "$BASE_ERRS" '. + [$h[] | select(. as $e | ($b | index($e)) == null) | "\($p): \(.)"]' <<<"$NEW_ERRS")"
    SPEC_WARNINGS="$(jq -c --arg p "$p" --argjson h "$HEAD_ERRS" --argjson b "$BASE_ERRS" '. + [$h[] | select(. as $e | ($b | index($e)) != null) | "\($p): \(.) (already in the base)"]' <<<"$SPEC_WARNINGS")"
  done
  [ "$NEW_ERRS" = "[]" ] || contract_fail spec_frontmatter_invalid "$(jq -r 'join("; ")' <<<"$NEW_ERRS")"
  jq -r '.[] | "mm-preflight: warning: spec_frontmatter_preexisting: \(.)"' <<<"$SPEC_WARNINGS" >&2
}
# contract-check's lexicalSpecPath, as a jq predicate on one path: trimmed, under docs/specs/, ending .md. `specfold` is the same rule
# with ASCII case folded, for gating only: `Docs/Specs/a.md` or `docs/specs/a.MD` is the same file as docs/specs/a.md on a
# case-insensitive checkout, where a pull writes it over the approved spec (engsys#331 verification, Nyx N1).
SPEC_PATH_JQ='def specpath: type == "string" and (gsub("^\\s+|\\s+$"; "") | startswith("docs/specs/") and endswith(".md"));
  def specfold: type == "string" and (ascii_downcase | specpath);'
SPEC_GATE_KIND="" SPEC_GATE_FILES="[]" SPEC_WARNINGS="[]"
if [ "$SPEC_ONLY" -eq 1 ]; then
  SPEC_GATE_KIND=spec_only
  SPEC_GATE_FILES="$(jq -c '[.[] | .filename, (.previous_filename // empty)] | unique' "$CC_WORK/files.json")"
  validate_specs < <(jq -r '.[] | [(.status // ""), .filename] | @tsv' "$CC_WORK/files.json")
else
  # whether a spec was touched cannot be known from a list that is not the whole PR: fail closed, never "no spec touched"
  [ "$FILES_N" = "$CHANGED_N" ] && [ "$CHANGED_N" -le 3000 ] \
    || contract_fail file_list_unreadable "the file list has $FILES_N entries, the PR changes $CHANGED_N (GitHub lists at most 3000): whether it changes a spec cannot be known"
  # every changed path that is a spec once its case is folded; contract-check judges the exact-case ones when it ran (a closeout is
  # not an edit), and every other one is gated as it is
  FOLDED="$(jq -c "$SPEC_PATH_JQ"' [.[] | .filename, (.previous_filename // empty) | select(specfold)] | unique' "$CC_WORK/files.json")"
  if [ "$CONTRACT_ON" -eq 1 ]; then
    SPEC_GATE_FILES="$(jq -c --argjson f "$FOLDED" "$SPEC_PATH_JQ"' (.specEdits // []) + [$f[] | select(specpath | not)] | unique' <<<"$CONTRACT_JSON")"
  else
    SPEC_GATE_FILES="$FOLDED"
  fi
  [ "$SPEC_GATE_FILES" = "[]" ] || SPEC_GATE_KIND=spec_edit
  validate_specs < <(jq -r "$SPEC_PATH_JQ"' .[] | select(.filename | specpath) | [(.status // ""), .filename] | @tsv' "$CC_WORK/files.json")
fi

# One PR state for the whole decision: every read above used head.sha and base.sha from the first read of pulls/N. If the head or
# the base moved since, the decision describes commits that are no longer the PR; the next tick sees the new ones (engsys#369).
# A head pushed away and back (A, then B, then A again) leaves head.sha as it was, but the reads in between (the file list, the
# view's comments) may describe B. Any push, comment, label or review sets the PR's updated_at, so the run also fails when
# updated_at changed after the view (the first read) or after the first read of pulls/N: pr_changed, which a retry can pass.
"$FLEET_GH" api "repos/$REPO/pulls/$PR" >"$CC_WORK/pull-end.json" 2>"$CC_WORK/err" \
  || contract_fail pull_unreadable "re-reading pulls/$PR failed: $(head -c 300 "$CC_WORK/err")"
[ "$(jq -r '.head.sha // ""' "$CC_WORK/pull-end.json" 2>/dev/null)" = "$PR_HEAD_SHA" ] \
  || contract_fail head_moved "the PR head moved while it was read; it was $PR_HEAD_SHA"
END_BASE_SHA="$(jq -r '.base.sha // ""' "$CC_WORK/pull-end.json" 2>/dev/null)" || END_BASE_SHA=""
[ "$END_BASE_SHA" = "$BASE_SHA" ] \
  || contract_fail base_moved "the PR base moved while it was read; it was $BASE_SHA, now ${END_BASE_SHA:-unreadable}"
[ "$(jq -c '.updated_at' "$CC_WORK/pull.json" 2>/dev/null)" = "$(jq -c '.updated_at' "$CC_WORK/pull-end.json" 2>/dev/null)" ] \
  || contract_fail pr_changed "the PR changed while it was read (updated_at moved since the first read of pulls/$PR): run preflight again"
VIEW_UPDATED="$(jq -r '.updatedAt // ""' <<<"$VIEW")"
if [ -n "$VIEW_UPDATED" ]; then
  # The view and the REST read state the same instant in ISO 8601, compared as whole seconds: a fraction is dropped and an offset
  # (Z, +00:00, -05:00) applied, since fromdateiso8601 itself takes neither. A time that is not ISO 8601 reads as a change.
  [ "$(jq -n -r --arg a "$VIEW_UPDATED" --arg b "$(jq -r '.updated_at // ""' "$CC_WORK/pull-end.json")" '
    def epoch: capture("^(?<d>[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(?:[.][0-9]+)?(?<z>Z|[+-][0-9]{2}:[0-9]{2})$") as $m
      | ($m.d + "Z" | fromdateiso8601)
        - (if $m.z == "Z" then 0 else ((($m.z[1:3] | tonumber) * 3600 + ($m.z[4:6] | tonumber) * 60) * (if $m.z[0:1] == "+" then 1 else -1 end)) end);
    ($a | epoch) == ($b | epoch)' 2>/dev/null)" = true ] \
    || contract_fail pr_changed "the PR changed while it was read (updated_at moved since the view was read): run preflight again"
fi

SPEC_GATE_JSON='{"gated":false}'
if [ -n "$SPEC_GATE_KIND" ]; then
  # Who merges: a PR whose author is an operator is held for the operator to merge by hand (Merge Monster has no second
  # operator to approve it). Anyone else, a fleet App included, is merged by Merge Monster after a qualifying approval.
  AUTH_LOGIN="$(jq -r '.user.login // ""' "$CC_WORK/pull.json")" AUTH_ID="$(jq -r '.user.id // ""' "$CC_WORK/pull.json")" AUTH_TYPE="$(jq -r '.user.type // ""' "$CC_WORK/pull.json")"
  OP_JSON="$(mm_helper operator "$BASE_REPO" "$AUTH_LOGIN" "$AUTH_ID" "$AUTH_TYPE" 2>"$CC_WORK/err")" \
    || { if jq -e 'type == "object" and .ok == false' "$CC_WORK/err" >/dev/null 2>&1; then cat "$CC_WORK/err" >&2; exit 1; fi; contract_fail operator_source_unreadable "$(head -c 300 "$CC_WORK/err")"; }
  if [ "$(jq -r '.operator' <<<"$OP_JSON" 2>/dev/null)" = true ]; then MERGE_BY=operator; else MERGE_BY=gate; fi
  SPEC_GATE_JSON="$(jq -n -c --arg k "$SPEC_GATE_KIND" --argjson f "$SPEC_GATE_FILES" --argjson w "$SPEC_WARNINGS" --arg h "$PR_HEAD_SHA" --arg m "$MERGE_BY" \
    '{gated: true, kind: $k, files: $f, warnings: $w, head: $h, mergeBy: $m}')"
fi

if [ "$REVIEW_NEEDED" -eq 1 ]; then
  jq -c -n --argjson s "$SECURITY_JSON" --arg h "$(jq -r '.headRefOid // ""' <<<"$VIEW")" \
    '{ok: false, state: ($s.state // "missing"), reason: "security_review_required", verdictReason: ($s.reason // "no_valid_verdict"), reviewLabel: $s.reviewLabel, head: $h, requiredBy: ($s.requiredBy // [])}' >&2
fi
jq -n --argjson view "$VIEW" --argjson security "$SECURITY_JSON" --argjson threads "$THREADS" --argjson full "$FULL" --argjson contract "$CONTRACT_JSON" --argjson rulesets "$RULESET_JSON" --argjson specgate "$SPEC_GATE_JSON" --argjson containment "$CONTAINMENT_JSON" '
  def leading_markers: (capture("^(?<lead>(\\s*<!--[\\s\\S]*?-->)+)")? // {lead: ""}).lead
    | [scan("<!--[\\s\\S]*?-->") | gsub("\\s+"; " ") | .[0:200]];
  def project:
    [ .[] | (.body // "") as $b
      | { author: (.author.login // null), createdAt, url,
          markers: ($b | leading_markers),
          findingAcks: ([$b | split("\n")[] | select(test("^\\s*FINDING-ACK\\b")) | sub("^\\s+"; "") | .[0:200]] | .[0:20]),
          excerpt: ($b | sub("^(\\s*<!--[\\s\\S]*?-->)+"; "") | sub("^\\s+"; "") | .[0:300]) } ] as $all
    | { count: ($all | length),
        markers: (reduce ($all[].markers[]) as $m ({}; .[$m] += 1)),
        findingAcks: ([$all[].findingAcks[]] | length),
        items: [ $all[] | select((.markers | length) > 0 or (.findingAcks | length) > 0) ] };
  $view + {reviewThreads: $threads, rulesetGate: $rulesets, specGate: $specgate, containment: $containment}
  | if $contract != null then . + {contractCheck: $contract} else . end
  | if $security != null then . + {securityVerdict: $security} else . end
  | if $full == 1 then . else .comments |= ((. // []) | project) end'
[ "$REVIEW_NEEDED" -eq 0 ] || exit 3
