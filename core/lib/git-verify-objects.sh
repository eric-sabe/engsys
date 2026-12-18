#!/usr/bin/env bash
# git-verify-objects.sh: re-hash the git objects a local diff check reads, and refuse on a mismatch (engsys#447).
#
# git does not re-hash a loose object it reads from the local store. A forged loose object at a commit's root tree,
# holding another tree's content, makes `git diff <merge-base> <tip>` list the other tree's files, and a forged
# ancestor commit that names an extra parent moves `git merge-base`. A check that diffs a pushed tip against its merge
# base with the default branch (the pre-push control-path guard, contract-check's undeclared-touch detection, the Nyx
# and /promote reviewer commands) then judges a diff git did not compute from the real history.
#
# Usage, from inside the repository:
#   git-verify-objects.sh diff [--blobs] <base> <tip>
#       every object `git merge-base --all <base> <tip>` and `git diff <merge-base> <tip>` (name-only or name-status,
#       no rename detection) read: both commits, each merge base, every commit on the walk from <base> and from <tip>
#       down to the merge bases, the root trees of each merge base and of <tip>, and every subtree on the paths that
#       differ. --blobs adds the changed files' blobs, for a reader that reads their content (git show <tip>:<path>).
#   git-verify-objects.sh ancestor <ancestor> <descendant>
#       proves <ancestor> is an ancestor of <descendant>: every commit on the walk between them re-hashes, and one of
#       them names <ancestor> as a parent. Use it where `git merge-base --is-ancestor` decides a check.
# Exit 0: every object re-hashes to its id. 1: an object does not, or the history it gives does not hold up. 2: the
# objects could not be read or checked. Exits 1 and 2 print the reason on stderr.
#
# How an object is re-hashed. The objects are written to a temporary pack with `git pack-objects` (no delta search)
# and `git index-pack` reads the pack back: index-pack computes each object's id from its content (the header and the
# raw bytes, as `git cat-file <type> <oid> | git hash-object -t <type> --stdin` does), and the ids it lists must be
# exactly the ids asked for. A forged object lists under the id of its real content, so its own id is missing. Three
# git processes re-hash any number of objects; nothing is written to the repository's own store, and `git fsck` is not
# needed. Every git call runs with replace refs, grafts, the shallow file and the commit-graph off (historyLockedEnv
# in git-env.mjs), so the walk reads parents from the commit objects this checks. The git commands it runs read objects
# only: none runs a hook or reads the work tree, so core.hooksPath and core.fsmonitor play no part.
#
# The pre-push template (core/templates/repo-gates/husky/pre-push) carries a copy of the block between the BEGIN and
# END lines, because that hook is copied into a repository alone; repo-gates.test.sh fails when the two differ.

# BEGIN git-verify-objects
gvo_git() {
  (
    unset GIT_TEST_COMMIT_GRAPH
    export GIT_NO_REPLACE_OBJECTS=1 GIT_GRAFT_FILE=/dev/null/no-grafts GIT_SHALLOW_FILE=/dev/null/no-shallow
    exec git -c core.commitGraph=false "$@"
  )
}
gvo_is_oid() { case "$1" in '' | *[!0-9a-f]*) return 1 ;; esac; [ "${#1}" -eq 40 ] || [ "${#1}" -eq 64 ]; }
# gvo_commit <rev>: the full id of the commit <rev> names, or exit 2 with the reason. rev-parse parses the commit.
gvo_commit() {
  local c
  c="$(gvo_git rev-parse -q --verify --end-of-options "$1^{commit}" 2>/dev/null)"
  if ! gvo_is_oid "$c"; then
    printf 'cannot read the commit %q (missing, or its object does not hash to its id)\n' "$1"
    return 2
  fi
  printf '%s\n' "$c"
}
# gvo_walk <dir> <from> <to>...: append to <dir>/objects every commit on the walk from <from> down to the commits <to>,
# and fail (1) unless each <to> other than <from> is a parent of a commit on that walk. When those commits re-hash,
# each <to> is then a real ancestor of <from>: the walk reaches a commit only through parents that the re-hashed
# commits name.
gvo_walk() {
  local d="$1" from="$2" to
  shift 2
  gvo_git rev-list --boundary "$from" --not "$@" >"$d/walk" 2>/dev/null || {
    printf 'cannot list the commits between %s and %s\n' "$from" "$*"
    return 2
  }
  grep -v '^-' "$d/walk" >>"$d/objects"
  for to in "$@"; do
    [ "$to" = "$from" ] && continue
    grep -qx -- "-$to" "$d/walk" || {
      printf 'the history from %s does not reach %s through the commits it lists\n' "$from" "$to"
      return 1
    }
  done
  return 0
}
# gvo_rehash <dir>: re-hash every object listed in <dir>/objects (see the header).
gvo_rehash() {
  local d="$1" bad
  LC_ALL=C sort -u "$d/objects" >"$d/want" || { echo 'cannot sort the object list'; return 2; }
  gvo_git -c pack.compression=0 pack-objects -q --stdout --window=0 <"$d/want" >"$d/check.pack" 2>"$d/err" || {
    printf 'cannot read the objects to re-hash them: %s\n' "$(head -n 1 "$d/err")"
    return 2
  }
  gvo_git index-pack -o "$d/check.idx" "$d/check.pack" >/dev/null 2>"$d/err" || {
    printf 'cannot re-hash the objects: %s\n' "$(head -n 1 "$d/err")"
    return 2
  }
  gvo_git show-index <"$d/check.idx" 2>/dev/null | awk '{ print $2 }' | LC_ALL=C sort -u >"$d/got"
  bad="$(LC_ALL=C comm -23 "$d/want" "$d/got" | head -n 1)"
  if [ -n "$bad" ]; then
    printf 'the object %s does not hash to its id (a forged or corrupt object in the local store)\n' "$bad"
    return 1
  fi
  [ -s "$d/got" ] || { echo 'the re-hash listed no objects'; return 2; }
  return 0
}
gvo_diff_in() { # <dir> <blobs 0|1> <base> <tip>
  local d="$1" blobs="$2" base tip mbs mb root rc
  base="$(gvo_commit "$3")" || { printf '%s\n' "$base"; return 2; }
  tip="$(gvo_commit "$4")" || { printf '%s\n' "$tip"; return 2; }
  mbs="$(gvo_git merge-base --all "$base" "$tip" 2>/dev/null)"
  [ -n "$mbs" ] || { printf 'cannot compute the merge base of %s and %s\n' "$base" "$tip"; return 2; }
  for mb in $mbs; do gvo_is_oid "$mb" || { echo 'git merge-base printed something other than a commit id'; return 2; }; done
  printf '%s\n' "$base" "$tip" $mbs >"$d/objects"
  # shellcheck disable=SC2086 # one argument per merge base
  gvo_walk "$d" "$base" $mbs || return $?
  # shellcheck disable=SC2086
  gvo_walk "$d" "$tip" $mbs || return $?
  for mb in $mbs "$tip"; do
    root="$(gvo_git cat-file commit "$mb" 2>/dev/null | sed -n '1s/^tree //p')"
    gvo_is_oid "$root" || { printf 'cannot read the root tree of %s\n' "$mb"; return 2; }
    printf '%s\n' "$root" >>"$d/objects"
  done
  for mb in $mbs; do
    gvo_git diff-tree -r -t --no-renames "$mb" "$tip" >"$d/diff" 2>/dev/null || {
      printf 'cannot diff %s against %s\n' "$mb" "$tip"
      return 2
    }
    # :<old mode> <new mode> <old id> <new id> <status>TAB<path>; trees, and with --blobs the files' blobs, either side.
    awk -v blobs="$blobs" -F '\t' '{
      split($1, f, " "); sub(/^:/, "", f[1])
      if (f[1] == "040000" || (blobs == 1 && f[1] ~ /^1(00644|00755|20000)$/)) if (f[3] !~ /^0+$/) print f[3]
      if (f[2] == "040000" || (blobs == 1 && f[2] ~ /^1(00644|00755|20000)$/)) if (f[4] !~ /^0+$/) print f[4]
    }' "$d/diff" >>"$d/objects" || { echo 'cannot read the diff'; return 2; }
  done
  gvo_rehash "$d"; rc=$?
  return $rc
}
gvo_ancestor_in() { # <dir> <ancestor> <descendant>
  local d="$1" anc desc
  anc="$(gvo_commit "$2")" || { printf '%s\n' "$anc"; return 2; }
  desc="$(gvo_commit "$3")" || { printf '%s\n' "$desc"; return 2; }
  printf '%s\n' "$anc" "$desc" >"$d/objects"
  gvo_walk "$d" "$desc" "$anc" || return $?
  gvo_rehash "$d"
}
# verify_diff_objects [--blobs] <base> <tip>, verify_ancestor_objects <ancestor> <descendant>: see the header. Exit 0,
# 1 or 2; on 1 or 2 the reason is printed on stdout (one line), for a caller that captures it.
verify_diff_objects() {
  local blobs=0 d rc
  if [ "${1:-}" = --blobs ]; then blobs=1; shift; fi
  d="$(mktemp -d "${TMPDIR:-/tmp}/git-verify-objects.XXXXXX")" || { echo 'cannot create a temporary directory'; return 2; }
  gvo_diff_in "$d" "$blobs" "$1" "$2"; rc=$?
  rm -rf "$d"
  return $rc
}
verify_ancestor_objects() {
  local d rc
  d="$(mktemp -d "${TMPDIR:-/tmp}/git-verify-objects.XXXXXX")" || { echo 'cannot create a temporary directory'; return 2; }
  gvo_ancestor_in "$d" "$1" "$2"; rc=$?
  rm -rf "$d"
  return $rc
}
# END git-verify-objects

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  set -u
  # No inherited variable may point git at another repository, index or object store.
  unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_COMMON_DIR GIT_PREFIX
  usage='usage: git-verify-objects.sh diff [--blobs] <base> <tip> | ancestor <ancestor> <descendant>'
  mode="${1:-}"
  [ $# -gt 0 ] && shift
  case "$mode" in
    diff)
      if [ "${1:-}" = --blobs ]; then [ $# -eq 3 ] || { echo "$usage" >&2; exit 2; }; else [ $# -eq 2 ] || { echo "$usage" >&2; exit 2; }; fi
      why="$(verify_diff_objects "$@")"; rc=$?
      ;;
    ancestor)
      [ $# -eq 2 ] || { echo "$usage" >&2; exit 2; }
      why="$(verify_ancestor_objects "$@")"; rc=$?
      ;;
    *) echo "$usage" >&2; exit 2 ;;
  esac
  [ "$rc" = 0 ] || printf 'git-verify-objects: %s\n' "$why" >&2
  exit "$rc"
fi
