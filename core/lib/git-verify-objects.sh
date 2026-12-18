#!/usr/bin/env bash
# git-verify-objects.sh: re-hash the git objects a local check reads, refuse on a mismatch, and answer the check from
# the re-hashed objects alone (engsys#447, #502).
#
# git does not re-hash a loose object it reads from the local store. A forged loose object at a commit's root tree,
# holding another tree's content, makes `git diff <merge-base> <tip>` list the other tree's files; a forged ancestor
# commit that names an extra parent moves `git merge-base`; a forged blob or tree on a file's path changes the text git
# shows for it. A check that diffs a pushed tip against its merge base with the default branch (the pre-push
# control-path guard, contract-check's undeclared-touch detection and regression-id rule, the Nyx and /promote reviewer
# commands), or reads a spec at a commit (contract-check), then judges content git did not read from the real history.
#
# Usage, from inside the repository:
#   git-verify-objects.sh diff [--blobs] <base> <tip> [-- <git diff option>...]...
#       every object `git merge-base --all <base> <tip>` and `git diff <merge-base> <tip>` (name-only or name-status,
#       no rename detection) read: both commits, each merge base, every commit on the walk from <base> and from <tip>
#       down to the merge bases, the root trees of each merge base and of <tip>, and every subtree on the paths that
#       differ. --blobs adds the changed files' blobs, for a reader of their content (-U0, git show <tip>:<path>).
#       With `--`, it then prints `git diff <option>... <merge-base> <tip> --` for each merge base, read from the
#       re-hashed objects alone. Each further `--` starts another diff of the same objects; with two or more, each
#       diff's output follows a line that gives its length in bytes. The options come from the caller's code, never
#       from its input.
#   git-verify-objects.sh ancestor <ancestor> <descendant>
#       proves <ancestor> is an ancestor of <descendant>: every commit on the walk between them re-hashes, and one of
#       them names <ancestor> as a parent. Use it where `git merge-base --is-ancestor` decides a check.
#   git-verify-objects.sh show <rev> <path>
#       the commit <rev> names, its root tree, each tree on <path> and the entry at <path>; then prints the entry's
#       `git ls-tree -z` record (with its NUL) and, for a regular file or symlink, the blob's bytes, read from the
#       re-hashed objects alone. Nothing is printed when <path> is not in the commit.
# Exit 0: every object re-hashes to its id. 1: an object does not, or the history or tree it gives does not hold up.
# 2: the objects could not be read or checked. Exits 1 and 2 print the reason on stderr.
#
# How an object is re-hashed. The objects are written to a temporary pack with `git pack-objects` (no delta search)
# and `git index-pack` reads the pack back: index-pack computes each object's id from its content (the header and the
# raw bytes, as `git cat-file <type> <oid> | git hash-object -t <type> --stdin` does), and the ids it lists must be
# exactly the ids asked for. A forged object lists under the id of its real content, so its own id is missing. Three
# git processes re-hash any number of objects; nothing is written to the repository's own store, and `git fsck` is not
# needed. Every git call runs with replace refs, grafts, the shallow file and the commit-graph off (historyLockedEnv
# in git-env.mjs), so the walk reads parents from the commit objects this checks. No git command it runs runs a hook,
# and only a content diff (-U0) reads the work tree's .gitattributes, as any git diff does.
#
# Where the answer is read. The objects to re-hash are listed from the clone's store, and the store can change after
# that listing (a process that swaps a loose object between two reads). So the temporary pack becomes an object
# directory of its own, holding only the re-hashed objects, and every answer is read there (gvo_store_git): the walk to
# each merge base, the diff and the spec's bytes. An object the clone's store changed after it was listed is then
# missing from that directory, and the read fails instead of reading the swapped object. There, each merge base must
# be a parent of a commit on the walk from each side, and the two walks must share no commit: a shared commit is a
# common ancestor below none of the merge bases, which the real merge bases cannot leave. Those walks stop at the
# commits the first listing found just below them (git reads them to end a walk, and nothing below them was
# listed), so that the merge bases are the newest common ancestors rests on that listing; that each is a common
# ancestor does not. The pre-push hook's `git for-each-ref --contains` walk is not re-hashed (see the hook's header).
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
# gvo_store_git <dir> <git argument>...: git reading only the re-hashed objects in <dir>/objects, with no alternate
# store and no lazy fetch from a promisor remote, so a missing object is an error.
gvo_store_git() {
  local d="$1"
  shift
  (
    unset GIT_ALTERNATE_OBJECT_DIRECTORIES
    export GIT_OBJECT_DIRECTORY="$d/objects" GIT_NO_LAZY_FETCH=1
    gvo_git "$@"
  )
}
gvo_is_oid() { case "$1" in '' | *[!0-9a-f]*) return 1 ;; esac; [ "${#1}" -eq 40 ] || [ "${#1}" -eq 64 ]; }
# gvo_tmpdir: a new temporary directory, as an absolute path (GIT_OBJECT_DIRECTORY must not depend on git's cwd).
gvo_tmpdir() {
  local d
  d="$(mktemp -d "${TMPDIR:-/tmp}/git-verify-objects.XXXXXX")" || return 1
  case "$d" in /*) printf '%s\n' "$d" ;; *) printf '%s/%s\n' "$(pwd -P)" "$d" ;; esac
}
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
# gvo_walk <dir> <clone|store> <name> <from> <to>...: the commits on the walk from <from> down to the commits <to>,
# read from the clone's store or from the re-hashed objects, in <dir>/walk.in; fail (1) unless each <to> other than
# <from> is a parent of a commit on that walk. When those commits re-hash, each <to> is then a real ancestor of
# <from>: the walk reaches a commit only through parents that the re-hashed commits name.
# From the clone, the walk's boundary (the parents below it, which git reads to end the walk) goes to <dir>/bnd.<name>,
# and the walk with its boundary to <dir>/walk.all, for the re-hash. From the re-hashed objects, that boundary is
# given to the walk as more commits to stop at, so git parses no commit below it (the uninteresting side of a walk
# reads commits past the boundary, which were never listed); the walk then holds only commits that re-hashed.
gvo_walk() {
  local d="$1" in="$2" name="$3" from="$4" to rc
  shift 4
  {
    printf '%s\n' "$from"
    printf '^%s\n' "$@"
    if [ "$in" = store ]; then sed 's/^/^/' "$d/bnd.$name"; fi
  } >"$d/revs"
  if [ "$in" = store ]; then
    gvo_store_git "$d" rev-list --boundary --stdin <"$d/revs" >"$d/walk" 2>/dev/null; rc=$?
  else
    gvo_git rev-list --boundary --stdin <"$d/revs" >"$d/walk" 2>/dev/null; rc=$?
  fi
  if [ "$rc" != 0 ] && [ "$in" = store ]; then
    printf 'the re-hashed objects do not hold the commits between %s and %s (the store changed while it was read)\n' "$from" "$*"
    return 1
  elif [ "$rc" != 0 ]; then
    printf 'cannot list the commits between %s and %s\n' "$from" "$*"
    return 2
  fi
  grep -v '^-' "$d/walk" >"$d/walk.in"
  if [ "$in" != store ]; then
    sed -n 's/^-//p' "$d/walk" >"$d/bnd.$name"
    sed 's/^-//' "$d/walk" >"$d/walk.all"
  fi
  for to in "$@"; do
    [ "$to" = "$from" ] && continue
    grep -qx -- "-$to" "$d/walk" || {
      printf 'the history from %s does not reach %s through the commits it lists\n' "$from" "$to"
      return 1
    }
  done
  return 0
}
# gvo_rehash <dir>: re-hash every object listed in <dir>/list (see the header), into the object directory
# <dir>/objects that gvo_store_git reads.
gvo_rehash() {
  local d="$1" bad pack="$1/objects/pack/pack-rehashed"
  LC_ALL=C sort -u "$d/list" >"$d/want" || { echo 'cannot sort the object list'; return 2; }
  mkdir -p "$d/objects/pack" || { echo 'cannot create the object directory for the re-hashed objects'; return 2; }
  gvo_git -c pack.compression=0 pack-objects -q --stdout --window=0 <"$d/want" >"$pack.pack" 2>"$d/err" || {
    printf 'cannot read the objects to re-hash them: %s\n' "$(head -n 1 "$d/err")"
    return 2
  }
  gvo_git index-pack -o "$pack.idx" "$pack.pack" >/dev/null 2>"$d/err" || {
    printf 'cannot re-hash the objects: %s\n' "$(head -n 1 "$d/err")"
    return 2
  }
  gvo_git show-index <"$pack.idx" 2>/dev/null | awk '{ print $2 }' | LC_ALL=C sort -u >"$d/got"
  bad="$(LC_ALL=C comm -23 "$d/want" "$d/got" | head -n 1)"
  if [ -n "$bad" ]; then
    printf 'the object %s does not hash to its id (a forged or corrupt object in the local store)\n' "$bad"
    return 1
  fi
  [ -s "$d/got" ] || { echo 'the re-hash listed no objects'; return 2; }
  return 0
}
# gvo_diff_in <dir> <blobs 0|1> <base> <tip>: re-hash the diff's objects into <dir>/objects, and leave the merge bases
# in <dir>/mbs and the tip's id in <dir>/tip for a diff read from them.
gvo_diff_in() {
  local d="$1" blobs="$2" base tip mbs mb root common
  base="$(gvo_commit "$3")" || { printf '%s\n' "$base"; return 2; }
  tip="$(gvo_commit "$4")" || { printf '%s\n' "$tip"; return 2; }
  mbs="$(gvo_git merge-base --all "$base" "$tip" 2>/dev/null)"
  [ -n "$mbs" ] || { printf 'cannot compute the merge base of %s and %s\n' "$base" "$tip"; return 2; }
  for mb in $mbs; do gvo_is_oid "$mb" || { echo 'git merge-base printed something other than a commit id'; return 2; }; done
  # shellcheck disable=SC2086 # one line per merge base
  printf '%s\n' "$base" "$tip" $mbs >"$d/list"
  # shellcheck disable=SC2086 # one argument per merge base
  gvo_walk "$d" clone base "$base" $mbs || return $?
  cat "$d/walk.all" >>"$d/list"
  # shellcheck disable=SC2086
  gvo_walk "$d" clone tip "$tip" $mbs || return $?
  cat "$d/walk.all" >>"$d/list"
  for mb in $mbs "$tip"; do
    root="$(gvo_git cat-file commit "$mb" 2>/dev/null | sed -n '1s/^tree //p')"
    gvo_is_oid "$root" || { printf 'cannot read the root tree of %s\n' "$mb"; return 2; }
    printf '%s\n' "$root" >>"$d/list"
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
    }' "$d/diff" >>"$d/list" || { echo 'cannot read the diff'; return 2; }
  done
  gvo_rehash "$d" || return $?
  # From here on, every answer is read from the re-hashed objects alone.
  # shellcheck disable=SC2086
  gvo_walk "$d" store base "$base" $mbs || return $?
  LC_ALL=C sort "$d/walk.in" >"$d/walk.base"
  # shellcheck disable=SC2086
  gvo_walk "$d" store tip "$tip" $mbs || return $?
  LC_ALL=C sort "$d/walk.in" >"$d/walk.tip"
  common="$(LC_ALL=C comm -12 "$d/walk.base" "$d/walk.tip" | head -n 1)"
  if [ -n "$common" ]; then
    printf 'the commit %s is a common ancestor of %s and %s below none of the merge bases git gave\n' "$common" "$base" "$tip"
    return 1
  fi
  # shellcheck disable=SC2086
  printf '%s\n' $mbs >"$d/mbs"
  printf '%s\n' "$tip" >"$d/tip"
  return 0
}
gvo_ancestor_in() { # <dir> <ancestor> <descendant>
  local d="$1" anc desc
  anc="$(gvo_commit "$2")" || { printf '%s\n' "$anc"; return 2; }
  desc="$(gvo_commit "$3")" || { printf '%s\n' "$desc"; return 2; }
  printf '%s\n' "$anc" "$desc" >"$d/list"
  gvo_walk "$d" clone desc "$desc" "$anc" || return $?
  cat "$d/walk.all" >>"$d/list"
  gvo_rehash "$d" || return $?
  gvo_walk "$d" store desc "$desc" "$anc"
}
# verify_diff_objects [--blobs] <base> <tip>, verify_ancestor_objects <ancestor> <descendant>: see the header. Exit 0,
# 1 or 2; on 1 or 2 the reason is printed on stdout (one line), for a caller that captures it.
verify_diff_objects() {
  local blobs=0 d rc
  if [ "${1:-}" = --blobs ]; then blobs=1; shift; fi
  d="$(gvo_tmpdir)" || { echo 'cannot create a temporary directory'; return 2; }
  gvo_diff_in "$d" "$blobs" "$1" "$2"; rc=$?
  rm -rf "$d"
  return $rc
}
verify_ancestor_objects() {
  local d rc
  d="$(gvo_tmpdir)" || { echo 'cannot create a temporary directory'; return 2; }
  gvo_ancestor_in "$d" "$1" "$2"; rc=$?
  rm -rf "$d"
  return $rc
}
# gvo_store_diff <dir> <out> [<git diff option>...]: append to the file <out> the output of
# `git diff <option>... <merge base> <tip> --` for each merge base gvo_diff_in left in <dir>, read from the re-hashed
# objects alone.
gvo_store_diff() {
  local d="$1" out="$2" tip mb
  shift 2
  tip="$(cat "$d/tip")"
  while IFS= read -r mb; do
    gvo_store_git "$d" diff "$@" "$mb" "$tip" -- >>"$out" 2>"$d/err" || {
      printf 'cannot diff %s against %s from the re-hashed objects alone: %s\n' "$mb" "$tip" "$(head -n 1 "$d/err")"
      return 1
    }
  done <"$d/mbs"
  return 0
}
# verified_diff <out> [--blobs] <base> <tip> [<git diff option>...]: as verify_diff_objects, then write to the file
# <out> the diff gvo_store_diff reads. Exit and reason as verify_diff_objects; on a non-zero exit <out> holds nothing
# to trust.
verified_diff() {
  local out="$1" blobs=0 d rc base tip
  shift
  if [ "${1:-}" = --blobs ]; then blobs=1; shift; fi
  base="${1:-}" tip="${2:-}"
  shift 2 || { echo 'verified_diff needs a base and a tip'; return 2; }
  : >"$out" || { echo 'cannot write the diff file'; return 2; }
  d="$(gvo_tmpdir)" || { echo 'cannot create a temporary directory'; return 2; }
  gvo_diff_in "$d" "$blobs" "$base" "$tip"; rc=$?
  if [ "$rc" = 0 ]; then gvo_store_diff "$d" "$out" "$@" || rc=1; fi
  rm -rf "$d"
  return $rc
}
# END git-verify-objects

# gvo_show_in <dir> <out> <rev> <path>: see `show` in the header.
gvo_show_in() {
  local d="$1" out="$2" p="$4" c root rec type id rest
  c="$(gvo_commit "$3")" || { printf '%s\n' "$c"; return 2; }
  root="$(gvo_git cat-file commit "$c" 2>/dev/null | sed -n '1s/^tree //p')"
  gvo_is_oid "$root" || { printf 'cannot read the root tree of %s\n' "$c"; return 2; }
  printf '%s\n' "$c" "$root" >"$d/list"
  # -r -t: the trees on the way to <path> and the entry itself. <mode> <type> <id>TAB<path>; a gitlink names a commit
  # of another repository, which this store does not hold.
  gvo_git --literal-pathspecs ls-tree -r -t --full-tree "$c" -- "$p" >"$d/tree" 2>/dev/null || {
    printf 'cannot list %s at %s\n' "$p" "$c"
    return 2
  }
  awk -F '\t' '{ split($1, f, " "); if (f[2] != "commit") print f[3] }' "$d/tree" >>"$d/list" || { echo 'cannot read the tree listing'; return 2; }
  gvo_rehash "$d" || return $?
  # From here on, every answer is read from the re-hashed objects alone.
  gvo_store_git "$d" --literal-pathspecs ls-tree -z --full-tree "$c" -- "$p" >"$d/entry" 2>"$d/err" || {
    printf 'cannot list %s at %s from the re-hashed objects alone: %s\n' "$p" "$c" "$(head -n 1 "$d/err")"
    return 1
  }
  : >"$out" || { echo 'cannot write the output file'; return 2; }
  while IFS= read -r -d '' rec; do
    [ "${rec#*$'\t'}" = "$p" ] || continue
    rest="${rec%%$'\t'*}"   # <mode> <type> <id>
    rest="${rest#* }"; type="${rest%% *}"; id="${rest#* }"
    printf '%s\0' "$rec" >"$out"
    if [ "$type" = blob ] && gvo_is_oid "$id"; then
      gvo_store_git "$d" cat-file blob "$id" >>"$out" 2>"$d/err" || {
        printf 'cannot read %s at %s from the re-hashed objects alone: %s\n' "$p" "$c" "$(head -n 1 "$d/err")"
        return 1
      }
    fi
    break
  done <"$d/entry"
  return 0
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  set -u
  # No inherited variable may point git at another repository, index or object store.
  unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_COMMON_DIR GIT_PREFIX
  usage='usage: git-verify-objects.sh diff [--blobs] <base> <tip> [-- <git diff option>...]... | ancestor <ancestor> <descendant> | show <rev> <path>'
  mode="${1:-}"
  [ $# -gt 0 ] && shift
  out=""
  case "$mode" in
    diff)
      blobs=0
      if [ "${1:-}" = --blobs ]; then blobs=1; shift; fi
      [ $# -ge 2 ] || { echo "$usage" >&2; exit 2; }
      base="$1" tip="$2"
      shift 2
      if [ $# -eq 0 ]; then
        if [ "$blobs" = 1 ]; then why="$(verify_diff_objects --blobs "$base" "$tip")"; else why="$(verify_diff_objects "$base" "$tip")"; fi
        rc=$?
      elif [ "$1" = -- ]; then
        # One diff per group of options after each `--`. With two groups or more, each output is printed after a
        # line that gives its length in bytes.
        out="$(gvo_tmpdir)" || { echo 'git-verify-objects: cannot create a temporary directory' >&2; exit 2; }
        mkdir "$out/work" || { echo 'git-verify-objects: cannot create a temporary directory' >&2; rm -rf "$out"; exit 2; }
        why="$(gvo_diff_in "$out/work" "$blobs" "$base" "$tip")"; rc=$?
        n=0
        while [ "$rc" = 0 ] && [ $# -gt 0 ]; do
          shift   # the `--`
          group=()
          while [ $# -gt 0 ] && [ "$1" != -- ]; do group+=("$1"); shift; done
          n=$((n + 1))
          : >"$out/diff.$n"
          why="$(gvo_store_diff "$out/work" "$out/diff.$n" ${group[@]+"${group[@]}"})" || rc=1
        done
        if [ "$rc" = 0 ] && [ "$n" = 1 ]; then
          cat "$out/diff.1"
        elif [ "$rc" = 0 ]; then
          i=1
          while [ "$i" -le "$n" ]; do
            printf '%s\n' "$(wc -c <"$out/diff.$i" | tr -d ' ')"
            cat "$out/diff.$i"
            i=$((i + 1))
          done
        fi
      else
        echo "$usage" >&2; exit 2
      fi
      ;;
    ancestor)
      [ $# -eq 2 ] || { echo "$usage" >&2; exit 2; }
      why="$(verify_ancestor_objects "$@")"; rc=$?
      ;;
    show)
      [ $# -eq 2 ] || { echo "$usage" >&2; exit 2; }
      out="$(gvo_tmpdir)" || { echo 'git-verify-objects: cannot create a temporary directory' >&2; exit 2; }
      why="$(mkdir "$out/work" && gvo_show_in "$out/work" "$out/show" "$1" "$2")"; rc=$?
      [ "$rc" = 0 ] && cat "$out/show"
      ;;
    *) echo "$usage" >&2; exit 2 ;;
  esac
  [ -n "$out" ] && rm -rf "$out"
  [ "$rc" = 0 ] || printf 'git-verify-objects: %s\n' "$why" >&2
  exit "$rc"
fi
