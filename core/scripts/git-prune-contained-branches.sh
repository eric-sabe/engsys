#!/usr/bin/env bash
# git-prune-contained-branches.sh: delete concluded spike/ and proto/ branches on origin, only by
# compare-and-swap, and only once their record is safe on the default branch.
#
# Concluded spike and prototype branches hold the code that Outcome evidence cites (<path>@<sha>).
# This deletes such a branch only when ALL of these hold, read fresh from origin:
#   - exactly one file under docs/specs/ on the DEFAULT branch (never the working tree, never the
#     branch's own copy) names it in `branch:`, whatever that file's mode or depth, and that file is
#     a regular docs/specs/<name>.md spec with `status: concluded`;
#   - its `concluded_on` is more than 14 days ago;
#   - its `outcome` is one of go, no-go, inconclusive, killed or promoted (any other value keeps it);
#     for `outcome: promoted`, a spec on the default branch names it in `promoted_from`, and every
#     such spec is `shipped`;
#   - the branch tip is a spec-only commit (it changes only docs/specs/<name>.md files) whose single
#     parent is the spec's `final_sha` (the conclusion commit);
#   - the branch is checked out in no worktree of THIS clone (worktrees of other clones are not
#     seen: run it from the clone that has them);
#   - no open pull request has it as its head (a failed lookup keeps it).
# Every decision reads a fresh bare store of this run, fetched from origin (the default branch and the spike/ and proto/
# branches), never this clone's object store: a forged loose object, an object in an alternates directory, a planted
# shallow file or commit-graph in the clone could make an uncontained tip's parent read as final_sha. index-pack hashes
# every object the store receives, and the store has no alternates, shallow file, commit-graph or replace refs.
# Before each delete, the spec's final_sha is kept on origin under a hidden ref,
# refs/engsys/contained/<final_sha>, pushed create-only (`--force-with-lease=<ref>:`, which refuses
# to overwrite). Merge Monster's preflight counts every such ref as a contained tip, and the ref keeps
# the commits reachable, so GitHub never garbage-collects them (operator decision 2026-12-10). A keep
# ref already on origin at the same SHA is fine; a failed push, or one already there at another
# SHA, keeps the branch (keep_ref_failed).
# Each delete is then its own `git push --force-with-lease=refs/heads/<branch>:<verified tip>`, so a
# branch that moved after it was checked is kept.
#
# DRY RUN BY DEFAULT: it prints what it would delete, and the keep ref it would push, and pushes
# nothing until you pass --apply.
# Never run it from a scheduled workflow. Both modes run `git fetch origin`, which updates this
# clone's remote-tracking refs; only --apply also prunes the ones whose branch is gone (--prune).
#
# A branch whose name is not a valid spike/ or proto/ name (spike|proto, then lowercase slug
# segments) is listed as invalid_name and kept; its name is never passed to a command.
#
# Usage:
#   git-prune-contained-branches.sh [--apply] [--repo OWNER/NAME]
#
# Options:
#   --apply            delete (default: a dry run).
#   --repo OWNER/NAME  the GitHub repository to ask about open pull requests. Default: origin's
#                      GitHub URL; required when origin is not a GitHub URL.
#   -h, --help         this text.
#
# Every run ends with a reminder, whatever its exit: deleting a branch does not remove the objects
# already pushed.
set -euo pipefail
ROTATE='deleting a branch does not remove pushed objects: rotate any secret that was pushed.'
STORE=""
trap 'if [ -n "$STORE" ]; then rm -rf "$STORE"; fi; echo "$ROTATE"' EXIT

usage() {
  sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

APPLY=0
REPO=""
while [ $# -gt 0 ]; do
  case "$1" in
    --apply) APPLY=1; shift ;;
    --repo) [ $# -ge 2 ] || { echo "--repo needs OWNER/NAME" >&2; exit 2; }; REPO="$2"; shift 2 ;;
    -h|--help) usage 0 ;;
    *) echo "Unknown option: $1" >&2; usage 2 >&2 ;;
  esac
done

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
LIB="$HERE/../lib"
[ -f "$LIB/spec-slice.mjs" ] || { echo "spec-slice.mjs not found beside this script ($LIB): nothing is deleted." >&2; exit 1; }
command -v node >/dev/null 2>&1 || { echo "node not found: nothing is deleted." >&2; exit 1; }
command -v jq >/dev/null 2>&1 || { echo "jq not found: nothing is deleted." >&2; exit 1; }

# git on this clone only: no inherited GIT_DIR (a hook exports it) or any other variable that points git at
# another repository, work tree, index, object store or ref namespace. The operator's own git settings (an SSH
# command, credential helpers) stay: the deletes are pushed as the operator.
# History as the commits hold it: no replace refs, no grafts file, no shallow file and no commit-graph, any of which
# could make an uncontained tip's parent read as final_sha. `-c core.commitGraph=false` comes last in git's -c list, so
# it outranks any inherited setting; GIT_TEST_COMMIT_GRAPH is unset. G runs in this clone (listing, fetching, pushing);
# S runs in the run's own bare store, where every decision about history is made.
LOCATION_VARS='GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_COMMON_DIR GIT_PREFIX GIT_NAMESPACE GIT_QUARANTINE_PATH'
GENV=(env)
for v in $LOCATION_VARS GIT_TEST_COMMIT_GRAPH; do GENV+=(-u "$v"); done
GENV+=(GIT_TERMINAL_PROMPT=0 GIT_NO_REPLACE_OBJECTS=1 GIT_GRAFT_FILE=/dev/null/no-grafts)
G=("${GENV[@]}" git -c core.commitGraph=false)

TOP="$("${G[@]}" rev-parse --show-toplevel 2>/dev/null)" || { echo "Not inside a git work tree." >&2; exit 1; }
cd "$TOP"

if [ -z "$REPO" ]; then
  url="$("${G[@]}" remote get-url origin 2>/dev/null)" || url=""
  case "$url" in
    https://github.com/*|git@github.com:*|ssh://git@github.com/*)
      REPO="${url#https://github.com/}"; REPO="${REPO#git@github.com:}"; REPO="${REPO#ssh://git@github.com/}"; REPO="${REPO%.git}" ;;
  esac
fi
[[ $REPO =~ ^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}$ ]] \
  || { echo "Pass --repo OWNER/NAME (origin is not a GitHub URL this script can read)." >&2; exit 2; }

# The default branch, as origin says it is (never an assumed name), then a fresh copy of origin's branches.
DEFAULT="$("${G[@]}" ls-remote --symref origin HEAD 2>/dev/null | sed -n 's|^ref: refs/heads/\([^[:space:]]*\)[[:space:]]*HEAD$|\1|p')" || DEFAULT=""
if ! [[ $DEFAULT =~ ^[A-Za-z0-9_][A-Za-z0-9._/-]*$ ]] || ! "${G[@]}" check-ref-format "refs/heads/$DEFAULT"; then
  echo "Could not read origin's default branch: nothing is deleted." >&2; exit 1
fi
PRUNE_REFS=(); [ "$APPLY" -eq 0 ] || PRUNE_REFS=(--prune)   # the dry run leaves stale remote-tracking refs as they are
"${G[@]}" fetch --quiet --no-tags ${PRUNE_REFS[@]+"${PRUNE_REFS[@]}"} origin || { echo "git fetch origin failed: nothing is deleted." >&2; exit 1; }
# The run's own bare store: origin's default branch and its spike/ and proto/ branches, fetched by URL, so every object
# passes index-pack and is named by its own hash. Nothing in it comes from this clone's object store.
URL="$("${G[@]}" remote get-url origin 2>/dev/null)" || { echo "origin has no URL: nothing is deleted." >&2; exit 1; }
STORE="$(mktemp -d "${TMPDIR:-/tmp}/prune-contained.XXXXXX")" || { echo "no temporary store: nothing is deleted." >&2; exit 1; }
S=("${GENV[@]}" GIT_SHALLOW_FILE=/dev/null/no-shallow git -c core.commitGraph=false -c fetch.writeCommitGraph=false --git-dir="$STORE")
"${S[@]}" init --quiet --bare >/dev/null || { echo "could not create the store: nothing is deleted." >&2; exit 1; }
"${S[@]}" fetch --quiet --no-tags -- "$URL" "+refs/heads/$DEFAULT:refs/prune/default" \
  '+refs/heads/spike/*:refs/prune/heads/spike/*' '+refs/heads/proto/*:refs/prune/heads/proto/*' \
  || { echo "could not fetch origin into the run's store: nothing is deleted." >&2; exit 1; }
DEFAULT_SHA="$("${S[@]}" rev-parse --verify --quiet "refs/prune/default^{commit}")" \
  || { echo "origin's $DEFAULT is missing from the run's store: nothing is deleted." >&2; exit 1; }

# Every spec on the default branch: the frontmatter parsed by spec-slice.mjs itself, never by this script.
# shellcheck disable=SC2016 # JavaScript: the ${...} are template literals
SPECS_JS='
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
const [lib, sha, store] = process.argv.slice(1);
const { parseSpecFrontmatter, inspectSpecLifecycle } = await import(pathToFileURL(`${lib}/spec-slice.mjs`).href);
const env = { ...process.env };
for (const k of process.env.LOCATION_VARS.split(" ")) delete env[k];
env.GIT_GRAFT_FILE = "/dev/null/no-grafts";
env.GIT_SHALLOW_FILE = "/dev/null/no-shallow";
delete env.GIT_TEST_COMMIT_GRAPH;
env.GIT_NO_REPLACE_OBJECTS = "1";
const git = (args) => execFileSync("git", ["-c", "core.commitGraph=false", `--git-dir=${store}`, ...args], { env, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
const str = (v) => (typeof v === "string" ? v : v === undefined || v === null ? null : String(v));
const specs = [];
// Every blob under docs/specs/, at any depth and any mode: a file that names a branch in `branch:` counts as a candidate even when
// it is not a regular top-level spec (a second, executable or nested spec must keep the branch, never be skipped).
for (const e of git(["ls-tree", "-r", "-z", "--full-tree", sha, "--", "docs/specs/"]).split("\0").filter(Boolean)) {
  const m = /^(\d{6}) (\w+) ([0-9a-f]{40,64})\t([\s\S]*)$/.exec(e);
  if (!m || m[2] !== "blob") continue;
  let fm = {};
  try { fm = parseSpecFrontmatter(git(["cat-file", "blob", m[3]])).frontmatter || {}; } catch { fm = {}; }
  const names = Array.isArray(fm.branch) ? fm.branch.map(String) : fm.branch === undefined || fm.branch === null ? [] : [String(fm.branch)];
  const regular = m[1] === "100644" && /^docs\/specs\/[^/]+\.md$/.test(m[4]) && typeof fm.branch === "string" && !!fm.spec_id;
  specs.push({ file: m[4], regular, names, spec_id: str(fm.spec_id), tier: str(fm.tier), status: str(fm.status), outcome: str(fm.outcome),
    concluded_on: str(fm.concluded_on),
    // exactly what mm-preflight counts (review round 2, W1): a string of 40 lowercase hex; anything else is kept, never String()-ed
    final_sha: typeof fm.final_sha === "string" && /^[0-9a-f]{40}$/.test(fm.final_sha) ? fm.final_sha : null, promoted_from: str(fm.promoted_from),
    deletable_after: inspectSpecLifecycle(fm, Date.now()).branchDeletableAfter });
}
process.stdout.write(`${JSON.stringify({ today: new Date().toISOString().slice(0, 10), specs })}\n`);
'
SPECS="$(LOCATION_VARS="$LOCATION_VARS" node --input-type=module -e "$SPECS_JS" -- "$LIB" "$DEFAULT_SHA" "$STORE")" \
  || { echo "Could not read the specs on $DEFAULT: nothing is deleted." >&2; exit 1; }

# The branches checked out in any worktree of this clone.
WORKTREES="$("${G[@]}" worktree list --porcelain | sed -n 's|^branch refs/heads/||p')"

BRANCH_RE='^(spike|proto)/([a-z0-9][a-z0-9-]*/)?[a-z0-9][a-z0-9-]*$'
SPEC_PATH_RE='^docs/specs/[^/]+\.md$'
show() { if [[ $1 =~ ^[A-Za-z0-9._/@+-]+$ ]]; then printf '%s' "$1"; else printf '%q' "$1"; fi; }
keep() { printf 'keep    %s: %s\n' "$(show "$1")" "$2"; }

# keep_reason <branch> <tip>: the first rule that keeps the branch, empty when none does. Only a valid name gets here.
keep_reason() {
  local b="$1" tip="$2" n spec status deletable final outcome sid parents meta path entries bad
  n="$(jq --arg b "$b" '[.specs[] | select(.names | index($b))] | length' <<<"$SPECS")"
  [ "$n" -gt 0 ] || { echo "no_spec (no spec on $DEFAULT names it in branch:)"; return; }
  [ "$n" -eq 1 ] || { echo "two_specs ($n files under docs/specs/ on $DEFAULT name it in branch:)"; return; }
  spec="$(jq -c --arg b "$b" '.specs[] | select(.names | index($b))' <<<"$SPECS")"
  [ "$(jq -r '.regular' <<<"$spec")" = true ] \
    || { echo "ambiguous_spec ($(jq -r .file <<<"$spec") is not a regular docs/specs/<name>.md spec naming only this branch)"; return; }
  status="$(jq -r '.status // ""' <<<"$spec")"
  case "$(jq -r '.tier // ""' <<<"$spec")" in X|P) ;; *) echo "not_exploration ($(jq -r .file <<<"$spec") is not tier X or P)"; return ;; esac
  [ "$status" = concluded ] || { echo "not_concluded ($(jq -r .file <<<"$spec") is ${status:-without a status} on $DEFAULT)"; return; }
  deletable="$(jq -r '.deletable_after // ""' <<<"$spec")"
  [[ $deletable =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || { echo "no_concluded_on ($(jq -r .file <<<"$spec") has no valid concluded_on)"; return; }
  [[ "$(jq -r .today <<<"$SPECS")" > "$deletable" ]] || { echo "too_recent (concluded $(jq -r .concluded_on <<<"$spec"); deletable after $deletable)"; return; }
  final="$(jq -r '.final_sha // ""' <<<"$spec")"
  [[ $final =~ ^[0-9a-f]{40}$ ]] || { echo "no_final_sha ($(jq -r .file <<<"$spec") has no final_sha of 40 hex, which preflight could count)"; return; }
  outcome="$(jq -r '.outcome // ""' <<<"$spec")"
  case "$outcome" in go|no-go|inconclusive|killed|promoted) ;; *) echo "unknown_outcome ($(jq -r .file <<<"$spec") has outcome '$outcome')"; return ;; esac
  if [ "$outcome" = promoted ]; then
    sid="$(jq -r .spec_id <<<"$spec")"
    jq -e --arg s "$sid" '[.specs[] | select(.promoted_from == $s)] | length > 0 and all(.status == "shipped")' <<<"$SPECS" >/dev/null \
      || { echo "promoted_not_shipped (no spec on $DEFAULT that names $sid in promoted_from is shipped yet)"; return; }
  fi
  # The tip: one parent, final_sha; and it changes only docs/specs/<name>.md files, each a regular file.
  parents="$("${S[@]}" rev-list --parents -n 1 "$tip")" || { echo "tip_unreadable"; return; }
  [ "$parents" = "$tip $final" ] || { echo "tip_not_conclusion (the tip is not one commit on final_sha $final)"; return; }
  # NUL-separated and read in (meta, path) pairs, since a path may hold a newline. A read that fails yields no entry: kept.
  entries=0 bad=0
  while IFS= read -r -d '' meta && IFS= read -r -d '' path; do
    entries=$((entries + 1))
    if ! [[ $path =~ $SPEC_PATH_RE ]] || [ "${meta:8:6}" != 100644 ]; then bad=1; fi
  done < <("${S[@]}" diff-tree --no-commit-id --no-renames -r -z --raw "$tip" 2>/dev/null)
  [ "$entries" -gt 0 ] || { echo "tip_not_conclusion (the tip changes nothing)"; return; }
  [ "$bad" -eq 0 ] || { echo "tip_not_conclusion (the tip changes more than specs)"; return; }
  if [ -n "$WORKTREES" ] && grep -Fxq -- "$b" <<<"$WORKTREES"; then echo "in_worktree"; return; fi
  local prs
  prs="$(gh pr list --repo "$REPO" --head "$b" --state open --json number --limit 1 2>/dev/null)" || { echo "pr_list_unreadable (gh pr list failed)"; return; }
  jq -e 'type == "array"' <<<"$prs" >/dev/null 2>&1 || { echo "pr_list_unreadable (gh pr list gave no list)"; return; }
  [ "$(jq 'length' <<<"$prs")" -eq 0 ] || { echo "open_pr (#$(jq -r '.[0].number' <<<"$prs") has it as its head)"; return; }
}

echo "Default branch: $DEFAULT ($DEFAULT_SHA)"
[ "$APPLY" -eq 1 ] || echo "Dry run: nothing is deleted. Re-run with --apply to delete."
found=0 deleted=0 would=0
while IFS=' ' read -r tip ref; do
  b="${ref#refs/remotes/origin/}"
  case "$(printf '%s' "$b" | LC_ALL=C tr '[:upper:]' '[:lower:]')" in spike/*|proto/*) ;; *) continue ;; esac
  found=$((found + 1))
  if ! [[ $b =~ $BRANCH_RE ]] || ! "${G[@]}" check-ref-format "refs/heads/$b" 2>/dev/null; then keep "$b" "invalid_name"; continue; fi
  # The tip as origin holds it, from the run's store; this clone's remote-tracking ref only names the branch.
  tip="$("${S[@]}" rev-parse --verify --quiet "refs/prune/heads/$b^{commit}")" || { keep "$b" "not_on_origin (origin has no such branch now)"; continue; }
  why="$(keep_reason "$b" "$tip")"
  if [ -n "$why" ]; then keep "$b" "$why"; continue; fi
  # the final_sha keep_reason validated (40 hex, as preflight counts it), read again and checked again
  final="$(jq -r --arg b "$b" '.specs[] | select(.names | index($b)) | .final_sha // ""' <<<"$SPECS")"
  [[ $final =~ ^[0-9a-f]{40}$ ]] || { keep "$b" "no_final_sha"; continue; }
  keepref="refs/engsys/contained/$final"
  if [ "$APPLY" -eq 0 ]; then
    printf 'would push %s, then delete %s @ %s\n' "$keepref" "$b" "$tip"; would=$((would + 1)); continue
  fi
  # The keep ref, create-only: a new ref (*) or one already at this SHA (=) is success; anything else keeps the branch. The
  # source is <sha>^{commit}, which no local ref name can match: a bare 40-hex source is matched against ref names first, so a
  # local tag named for the SHA would be pushed instead (review round 3, I1).
  pushed="$("${G[@]}" push --porcelain --force-with-lease="$keepref:" origin "$final^{commit}:$keepref" 2>/dev/null)" || pushed=""
  if ! printf '%s\n' "$pushed" | awk -F '\t' -v want="$final^{commit}:$keepref" '($1 == "*" || $1 == "=") && $2 == want { ok = 1 } END { exit !ok }'; then
    keep "$b" "keep_ref_failed (origin did not take $keepref create-only, or holds it at another SHA)"; continue
  fi
  # Compare-and-swap: one ref per push, deleted only while origin still holds the tip verified above.
  if "${G[@]}" push --quiet --force-with-lease="refs/heads/$b:$tip" origin ":refs/heads/$b" 2>/dev/null; then
    printf 'deleted %s @ %s\n' "$b" "$tip"; deleted=$((deleted + 1))
  else
    keep "$b" "tip_moved (origin no longer holds $tip, or the push failed)"
  fi
done < <("${G[@]}" for-each-ref --format='%(objectname) %(refname)' refs/remotes/origin/)
echo "$found contained branch(es): $deleted deleted, $would would be deleted, $((found - deleted - would)) kept."
