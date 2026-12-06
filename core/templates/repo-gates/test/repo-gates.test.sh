#!/usr/bin/env bash
# repo-gates.test.sh — tests for the repo-gates templates (run by `npm test`; no network).
#
#   1. shellcheck (-x -S warning) over every shell template, hook and this file
#   2. precheck.sh.tmpl gate matrix in a temp git repo (stub gate table)
#   3. husky hooks (pre-push override + propagation, pre-commit gitleaks handling)
#   4. git-prune-merged-branches.sh in a temp repo
#   5. worktree-bootstrap.sh.tmpl in a temp repo + worktree
#   6. workflow YAML parses (+ actionlint when installed); JSON/JSONC configs parse; the spec-PR
#      auto-draft exemption; the skip companion's own file check; the README's required-check advice
#   7. public-neutrality scan of everything this task ships
#
# Sections 2, 4 and 5 run under every bash they can find (PATH bash, and macOS
# /bin/bash 3.2 when different) so a bash-4-ism cannot slip in.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
GATES_DIR="$(cd "$HERE/.." && pwd -P)"          # core/templates/repo-gates
CORE="$(cd "$GATES_DIR/../.." && pwd -P)"       # core
PRECHECK_TMPL="$GATES_DIR/scripts/precheck.sh.tmpl"
BOOTSTRAP_TMPL="$GATES_DIR/scripts/worktree-bootstrap.sh.tmpl"
PRUNE="$CORE/scripts/git-prune-merged-branches.sh"

# Hermetic git: this test may itself run from inside a git hook (which exports
# GIT_DIR and friends), and must never read or write the caller's git config.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_PREFIX GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
# A CI runner's own pull_request event must never reach a scratch repo's precheck; the event cases set these themselves.
unset GITHUB_EVENT_NAME GITHUB_EVENT_PATH GITHUB_BASE_REF GITHUB_HEAD_REF
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
export HOME="$T/home"; mkdir -p "$HOME"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL="$T/gitconfig"
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.com
git config --file "$GIT_CONFIG_GLOBAL" init.defaultBranch main
git config --file "$GIT_CONFIG_GLOBAL" advice.detachedHead false

PASS=0; FAIL=0
ok()  { PASS=$((PASS + 1)); echo "  ok   $1"; }
bad() { FAIL=$((FAIL + 1)); echo "  FAIL $1"; [ "${2:-}" ] && printf '       %s\n' "$2"; }
check() { # <desc> <command...>
  local desc="$1"; shift
  if "$@" >/dev/null 2>&1; then ok "$desc"; else bad "$desc"; fi
}
eq() { # <desc> <expected> <actual>
  if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "expected [$2] got [$3]"; fi
}
has() { # <desc> <needle> <haystack>
  case "$3" in *"$2"*) ok "$1" ;; *) bad "$1" "missing [$2] in: $(printf '%s' "$3" | tail -n 6 | tr '\n' '~')" ;; esac
}
lacks() { # <desc> <needle> <haystack>
  case "$3" in *"$2"*) bad "$1" "unexpected [$2]" ;; *) ok "$1" ;; esac
}

SHELLS=()
for cand in "$(command -v bash)" /bin/bash; do
  [ -x "$cand" ] || continue
  dup=0
  for s in ${SHELLS[@]+"${SHELLS[@]}"}; do [ "$s" = "$cand" ] && dup=1; done
  [ "$dup" = 1 ] || SHELLS+=("$cand")
done

commit() { git -C "$1" add -A && git -C "$1" commit -q -m "${2:-c}"; }

# ---------------------------------------------------------------------------
echo "1. shellcheck"
if command -v shellcheck >/dev/null 2>&1; then
  if out="$(shellcheck -x -S warning \
      "$PRECHECK_TMPL" "$BOOTSTRAP_TMPL" "$GATES_DIR/husky/pre-commit" "$GATES_DIR/husky/pre-push" \
      "$PRUNE" "${BASH_SOURCE[0]}" 2>&1)"; then
    ok "shellcheck -S warning clean (templates, hooks, prune, this test)"
  else
    bad "shellcheck" "$out"
  fi
else
  echo "  skip shellcheck not installed"
fi

# ---------------------------------------------------------------------------
# 2. precheck gate matrix
# ---------------------------------------------------------------------------
# Build scripts/precheck.sh from the template with the CONFIG block replaced by
# a stub gate table, exactly how an adopter edits it.
render_with_config() { # <template> <config-file> <dest>
  awk -v cfg="$2" '
    /^# >>> CONFIG/ { print; while ((getline l < cfg) > 0) print l; skip = 1; next }
    /^# <<< CONFIG/ { skip = 0 }
    !skip { print }' "$1" >"$3"
}

cat >"$T/precheck.cfg" <<'EOF'
BASE_REF="${PRECHECK_BASE:-origin/main}"
GATE_SEP='|'
DOCS_ONLY_REGEX='(\.md$|^docs/|^\.claude/|^\.agents/)'
DOCKER_REMEDIATION="start the stub engine"
GATES=(
  'build|:build|echo build >> "$LOG"'
  'unit|\.[jt]sx?$|echo unit >> "$LOG"'
  'docs|\.md$|echo docs >> "$LOG"'
  'e2e@docker@needs-build|e2e/|echo e2e >> "$LOG"'
  'files|\.txt$|echo files >> "$LOG"; echo "$PRECHECK_GATE_FILES" | tr "\n" " " > "$LOG.files"'
  'always|:always|echo always >> "$LOG"'
  'failing|failme\.txt$|echo failing >> "$LOG"; false'
  'after|:always|echo after >> "$LOG"'
)
EOF

mkdir -p "$T/docker-down" "$T/docker-up"
printf '#!/bin/sh\nexit 1\n' >"$T/docker-down/docker"
printf '#!/bin/sh\nexit 0\n' >"$T/docker-up/docker"
chmod +x "$T/docker-down/docker" "$T/docker-up/docker"

# A repo whose `origin/main` is the base, with scripts/precheck.sh committed on main.
mk_precheck_repo() { # <dir>
  local d="$1"
  git init -q --bare "$d.origin.git"
  git init -q "$d"
  mkdir -p "$d/scripts"
  render_with_config "$PRECHECK_TMPL" "$T/precheck.cfg" "$d/scripts/precheck.sh"
  echo "# proj" >"$d/README.md"
  commit "$d" init
  git -C "$d" remote add origin "$d.origin.git"
  git -C "$d" push -q -u origin main
}

new_branch() { git -C "$1" checkout -q main && git -C "$1" branch -q -D feat 2>/dev/null; git -C "$1" checkout -q -b feat; }

# run_pc <repo> <docker-stub-dir|-> [env...] -- [args...]; sets OUT and RC.
run_pc() {
  local d="$1" dk="$2"; shift 2
  local envs=() args=()
  while [ $# -gt 0 ] && [ "$1" != "--" ]; do envs+=("$1"); shift; done
  [ "${1:-}" = "--" ] && shift
  args=("$@")
  : >"$T/gate.log"
  local pathv="$PATH"
  [ "$dk" != "-" ] && pathv="$dk:$PATH"
  # -u: this suite may itself run under a GitHub pull_request event; precheck must not see it unless a case sets it.
  OUT="$(cd "$d" && env -u GITHUB_EVENT_NAME -u GITHUB_EVENT_PATH LOG="$T/gate.log" PATH="$pathv" ${envs[@]+"${envs[@]}"} "$SH" scripts/precheck.sh ${args[@]+"${args[@]}"} 2>&1)"
  RC=$?
}
ran() { tr '\n' ' ' <"$T/gate.log" | sed 's/ $//'; }

t_precheck() {
  local R="$T/pc-$SHNAME"
  mk_precheck_repo "$R"

  new_branch "$R"; mkdir -p "$R/docs"; echo x >"$R/docs/a.md"; echo y >>"$R/README.md"; commit "$R" docs
  run_pc "$R" "$T/docker-up"
  eq "docs-only diff: rc 0" 0 "$RC"
  eq "docs-only diff: runs docs + always + after, skips build/unit (fast path)" "docs always after" "$(ran)"
  has "docs-only diff: fast path is announced" "skipped (only Markdown" "$OUT"
  has "docs-only diff: summary says PASSED" "PRECHECK PASSED" "$OUT"

  new_branch "$R"; mkdir -p "$R/src"; echo x >"$R/src/a.ts"; commit "$R" code
  run_pc "$R" "$T/docker-up"
  eq "code diff: rc 0" 0 "$RC"
  eq "code diff: build + unit + always + after (no docs, no e2e)" "build unit always after" "$(ran)"

  new_branch "$R"
  run_pc "$R" "$T/docker-up"
  eq "empty diff: rc 0" 0 "$RC"
  eq "empty diff: build (never fast-pathed) + always + after only" "build always after" "$(ran)"

  new_branch "$R"; mkdir -p "$R/e2e"; echo x >"$R/e2e/case.json"; commit "$R" e2e
  run_pc "$R" "$T/docker-down"
  eq "docker gate, docker down: rc 1" 1 "$RC"
  eq "docker gate, docker down: NO gate ran (fails fast, before anything slow)" "" "$(ran)"
  has "docker gate, docker down: names the gate" "e2e" "$OUT"
  has "docker gate, docker down: prints the remediation" "start the stub engine" "$OUT"

  run_pc "$R" "$T/docker-up"
  eq "docker gate, docker up: rc 0" 0 "$RC"
  eq "docker gate, docker up: e2e + build (needs-build) + always + after" "build e2e always after" "$(ran)"

  new_branch "$R"; mkdir -p "$R/docs/e2e"; echo x >"$R/docs/e2e/n.md"; commit "$R" docsdocker
  run_pc "$R" "$T/docker-up"
  eq "@needs-build promotes build even on a docs-only diff" "build docs e2e always after" "$(ran)"

  new_branch "$R"; echo x >"$R/failme.txt"; echo z >"$R/other.txt"; commit "$R" fail
  run_pc "$R" "$T/docker-up"
  eq "failing gate: rc 1 (FAILED propagates)" 1 "$RC"
  has "failing gate: [FAIL] printed" "[FAIL] failing" "$OUT"
  has "failing gate: summary says FAILED" "PRECHECK FAILED" "$OUT"
  lacks "failing gate: never claims PASSED" "PRECHECK PASSED" "$OUT"
  has "failing gate: later gates still ran (the run reports everything)" "after" "$(ran)"
  eq "failing gate: PRECHECK_GATE_FILES lists exactly the matching files" "failme.txt other.txt " "$(cat "$T/gate.log.files")"

  run_pc "$R" "$T/docker-down" PUSH_OVERRIDE=1
  eq "PUSH_OVERRIDE=1: rc 0" 0 "$RC"
  eq "PUSH_OVERRIDE=1: nothing ran (not even always, not the docker preflight)" "" "$(ran)"
  has "PUSH_OVERRIDE=1: says so" "PUSH_OVERRIDE=1" "$OUT"

  run_pc "$R" "$T/docker-up" -- --full
  eq "--full: every gate runs (even on a diff that selected few)" "build unit docs e2e files always failing after" "$(ran)"
  eq "--full: rc 1 because the failing gate ran" 1 "$RC"

  run_pc "$R" "$T/docker-up" -- --dry-run
  eq "--dry-run: nothing executed" "" "$(ran)"
  has "--dry-run: lists selected gates" "[DRY-RUN] would run: failing" "$OUT"

  new_branch "$R"; echo x >"$R/a.ts"; commit "$R" code2
  run_pc "$R" "$T/docker-up" PRECHECK_BASE=origin/does-not-exist
  has "unresolvable base: says it is running everything" "running EVERY gate" "$OUT"
  eq "unresolvable base: fails closed, every gate ran" "build unit docs e2e files always failing after" "$(ran)"

  # Separator override: regex alternation needs a different GATE_SEP.
  cat >"$T/alt.cfg" <<'EOF'
BASE_REF="origin/main"
GATE_SEP='@@'
DOCS_ONLY_REGEX='\.md$'
DOCKER_REMEDIATION="n/a"
GATES=(
  'alt@@\.(ts|js)$@@echo alt >> "$LOG"'
  'pipe@@:always@@echo a | tr a b >> "$LOG"'
)
EOF
  render_with_config "$PRECHECK_TMPL" "$T/alt.cfg" "$R/scripts/precheck-alt.sh"
  : >"$T/gate.log"
  OUT="$(cd "$R" && LOG="$T/gate.log" "$SH" scripts/precheck-alt.sh 2>&1)"; RC=$?
  eq "custom GATE_SEP: alternation regex + piped command work (rc 0)" 0 "$RC"
  eq "custom GATE_SEP: both gates ran" "alt b" "$(ran)"

  # Malformed row: loud, up front, non-zero.
  cat >"$T/bad.cfg" <<'EOF'
BASE_REF="origin/main"
GATE_SEP='|'
DOCS_ONLY_REGEX='\.md$'
DOCKER_REMEDIATION="n/a"
GATES=( 'oops|only-two-fields' )
EOF
  render_with_config "$PRECHECK_TMPL" "$T/bad.cfg" "$R/scripts/precheck-bad.sh"
  OUT="$(cd "$R" && "$SH" scripts/precheck-bad.sh 2>&1)"; RC=$?
  eq "malformed GATES row: rc 2" 2 "$RC"
  has "malformed GATES row: says which row" "only-two-fields" "$OUT"

  # The shipped table (unedited) must at least parse and dry-run.
  cp "$PRECHECK_TMPL" "$R/scripts/precheck-shipped.sh"
  OUT="$(cd "$R" && PATH="$T/docker-up:$PATH" "$SH" scripts/precheck-shipped.sh --dry-run 2>&1)"; RC=$?
  eq "shipped template: --dry-run parses its own table (rc 0)" 0 "$RC"
}

# ---------------------------------------------------------------------------
# 2b. the shipped `markdown` gate (CT-IG-37): lints only the changed files, one literal argv element
#     per path, never passes on zero files, and takes its base from a pull_request event
# ---------------------------------------------------------------------------
# The template's OWN gate table, minus the other single-line rows: the markdown row under test is the
# shipped text, not a copy. render_md_only <dest> [legacy] puts the old `"**/*.md"` row back as a control.
render_md_only() {
  awk -v legacy="${2:-}" '
    /^# >>> CONFIG/ { cfg = 1 }
    /^# <<< CONFIG/ { cfg = 0 }
    cfg && /^  \x27(build\+lint|unit-tests|e2e@|docker-smoke@|workflows\||repo-config-guard\|)/ { next }
    cfg && legacy != "" && /^  \x27markdown\|/ { print "  \x27markdown|\\.md$|npx --no-install markdownlint-cli2 \"**/*.md\"\x27"; skip = 1; next }
    cfg && skip { if ($0 ~ /^npx --no-install markdownlint-cli2 "\$\{files\[@\]\}"\x27$/) skip = 0; next }
    { print }' "$PRECHECK_TMPL" >"$1"
}

# A stub npx: logs the argv after `--no-install markdownlint-cli2`, one element per line, and exits 1
# when any LITERAL path (a `:` prefix) holds lint debt (the marker LINT-DEBT).
mkdir -p "$T/npx-stub"
cat >"$T/npx-stub/npx" <<'EOF'
#!/bin/sh
if [ "$1" != "--no-install" ] || [ "$2" != "markdownlint-cli2" ]; then echo "BADCALL $*" >>"$NPXLOG"; exit 3; fi
shift 2
rc=0
for a in "$@"; do
  printf '%s\n' "$a" >>"$NPXLOG"
  case "$a" in :*) grep -q LINT-DEBT "${a#:}" 2>/dev/null && rc=1 ;; esac
done
exit "$rc"
EOF
chmod +x "$T/npx-stub/npx"

npx_argv() { sed 's/^://' "$T/npx.log"; }                       # the argv with the literal-path prefix removed
npx_raw() { tr '\n' '~' <"$T/npx.log" | sed 's/~$//'; }
run_md() { : >"$T/npx.log"; run_pc "$@"; }                      # run_md <repo> <npx-stub-dir> [env...] -- [args...]

md_branch() { new_branch "$1"; mkdir -p "$1/docs/specs"; }   # git does not track the empty dir

mk_md_repo() { # <dir> <precheck.sh renderer args...>
  local d="$1"; shift
  git init -q --bare "$d.origin.git"
  git init -q "$d"
  mkdir -p "$d/scripts" "$d/docs/specs"
  render_md_only "$d/scripts/precheck.sh" "$@"
  echo "# proj" >"$d/README.md"
  printf '# debt\nLINT-DEBT\n' >"$d/other.md"
  echo "# a" >"$d/a.md"
  commit "$d" init
  git -C "$d" remote add origin "$d.origin.git"
  git -C "$d" push -q -u origin main
}

t_markdown() {
  local R="$T/md-$SHNAME" N="$T/npx-stub" sha1
  mk_md_repo "$R"
  has "markdown row: the rendered table is the template's own row (literal-path form)" 'markdownlint-cli2 "${files[@]}"' "$(cat "$R/scripts/precheck.sh")"
  lacks "markdown row: no whole-repo glob left in the template row" '"**/*.md"' "$(cat "$R/scripts/precheck.sh")"

  # CT-IG-37: other.md has lint debt, the change is docs/specs/x.md
  md_branch "$R"; echo "# x" >"$R/docs/specs/x.md"; commit "$R" spec
  run_md "$R" "$N" NPXLOG="$T/npx.log"
  eq "CT-IG-37: a spec-only change with debt in other.md: rc 0" 0 "$RC"
  eq "CT-IG-37: the linter argv is only docs/specs/x.md (literal-path prefix removed)" "docs/specs/x.md" "$(npx_argv)"
  eq "markdown: each path is passed in markdownlint-cli2's literal-path form (a leading colon)" ":docs/specs/x.md" "$(npx_raw)"

  # control: the old whole-repo row makes the CT-IG-37 case fail
  local C="$T/mdc-$SHNAME"
  mk_md_repo "$C" legacy
  md_branch "$C"; echo "# x" >"$C/docs/specs/x.md"; commit "$C" spec
  run_md "$C" "$N" NPXLOG="$T/npx.log"
  if [ "$(npx_argv)" = "docs/specs/x.md" ]; then bad "control: the old \"**/*.md\" row must fail CT-IG-37"; else ok "control: the old \"**/*.md\" row fails CT-IG-37 (argv is $(npx_raw))"; fi

  # lint debt in a CHANGED file still fails the gate
  md_branch "$R"; printf '# d\nLINT-DEBT\n' >"$R/docs/specs/bad.md"; commit "$R" bad
  run_md "$R" "$N" NPXLOG="$T/npx.log"
  eq "debt in a changed file: rc 1" 1 "$RC"
  has "debt in a changed file: [FAIL] markdown" "[FAIL] markdown" "$OUT"

  # one argv element per path, read literally
  md_branch "$R"; echo "# s" >"$R/docs/specs/a b.md"; commit "$R" space
  run_md "$R" "$N" NPXLOG="$T/npx.log"
  eq "a path with a space is one argv element" ":docs/specs/a b.md" "$(npx_raw)"
  eq "a path with a space: rc 0" 0 "$RC"

  git -C "$R" checkout -q main; mkdir -p "$R/docs/specs"; echo "# x" >"$R/docs/specs/x.md"; printf 'LINT-DEBT\n' >>"$R/docs/specs/x.md"; commit "$R" xdebt
  git -C "$R" push -q origin main
  md_branch "$R"; echo "# bracket" >"$R/docs/specs/[x].md"; commit "$R" bracket
  run_md "$R" "$N" NPXLOG="$T/npx.log"
  eq "a changed [x].md next to an unchanged x.md with debt: only [x].md is linted" "docs/specs/[x].md" "$(npx_argv)"
  eq "a changed [x].md next to an unchanged x.md with debt: rc 0 (x.md is not a glob match)" 0 "$RC"

  # a tag named origin/main cannot shadow the remote branch
  md_branch "$R"; echo "# t" >"$R/docs/specs/t.md"; commit "$R" tagged
  git -C "$R" tag origin/main HEAD 2>/dev/null
  run_md "$R" "$N" NPXLOG="$T/npx.log"
  eq "a local tag origin/main at HEAD: the real diff is still used" "docs/specs/t.md" "$(npx_argv)"
  git -C "$R" tag -d origin/main >/dev/null 2>&1

  # fail closed: base unresolvable, and --full: every tracked *.md
  md_branch "$R"; echo "# c" >"$R/docs/specs/c.md"; commit "$R" c
  run_md "$R" "$N" NPXLOG="$T/npx.log" PRECHECK_BASE=refs/none
  has "unresolvable base: the linter sees other.md" "other.md" "$(npx_argv)"
  eq "unresolvable base: the gate fails on the debt in other.md" 1 "$RC"
  run_md "$R" "$N" NPXLOG="$T/npx.log" -- --full
  has "--full: the linter sees every tracked md (other.md)" "other.md" "$(npx_argv)"
  has "--full: ...and the changed one" "docs/specs/c.md" "$(npx_argv)"
  eq "--full: the gate fails on the debt" 1 "$RC"

  # zero files
  local Z="$T/md0-$SHNAME"
  git init -q "$Z"; mkdir -p "$Z/scripts"; render_md_only "$Z/scripts/precheck.sh"; echo x >"$Z/a.txt"; commit "$Z" init
  run_md "$Z" "$N" NPXLOG="$T/npx.log" -- --full
  eq "--full in a repo with no *.md: the gate fails" 1 "$RC"
  has "--full in a repo with no *.md: says why" "markdown gate: no files to lint" "$OUT"
  eq "--full in a repo with no *.md: the linter never ran" "" "$(npx_raw)"

  # a diff that only deletes Markdown skips
  md_branch "$R"; git -C "$R" rm -q a.md; git -C "$R" commit -q -m "rm a"
  run_md "$R" "$N" NPXLOG="$T/npx.log"
  eq "a diff that only deletes a.md: rc 0" 0 "$RC"
  has "a diff that only deletes a.md: skips with a message" "every matched file was deleted" "$OUT"
  eq "a diff that only deletes a.md: the linter never ran" "" "$(npx_raw)"
  md_branch "$R"; git -C "$R" rm -q a.md; echo "# n" >"$R/docs/specs/n.md"; commit "$R" "rm a add n"
  run_md "$R" "$N" NPXLOG="$T/npx.log"
  eq "a deleted md next to a changed one: only the surviving path is linted" "docs/specs/n.md" "$(npx_argv)"

  # the PR base comes from the event
  git -C "$R" checkout -q main; git -C "$R" branch -q -D feat 2>/dev/null; git -C "$R" checkout -q -b feat
  echo "# 1" >"$R/one.md"; commit "$R" one; sha1="$(git -C "$R" rev-parse HEAD)"
  echo "# 2" >"$R/two.md"; commit "$R" two
  printf '{"pull_request":{"base":{"sha":"%s"}}}\n' "$sha1" >"$T/event-$SHNAME.json"
  run_md "$R" "$N" NPXLOG="$T/npx.log" GITHUB_EVENT_NAME=pull_request GITHUB_EVENT_PATH="$T/event-$SHNAME.json"
  eq "pull_request event: the diff base is the event's SHA, not origin/main (only two.md)" "two.md" "$(npx_argv)"
  eq "pull_request event: rc 0" 0 "$RC"
  run_md "$R" "$N" NPXLOG="$T/npx.log"
  eq "no event: the diff base is origin/main (one.md and two.md)" "one.md~two.md" "$(npx_argv | tr '\n' '~' | sed 's/~$//')"

  printf '{"pull_request":{"base":{}}}\n' >"$T/event-nosha-$SHNAME.json"
  run_md "$R" "$N" NPXLOG="$T/npx.log" GITHUB_EVENT_NAME=pull_request GITHUB_EVENT_PATH="$T/event-nosha-$SHNAME.json"
  eq "event with no base SHA: the run fails" 1 "$RC"
  has "event with no base SHA: says so" "PR base:" "$OUT"
  eq "event with no base SHA: no fallback to origin/main (the linter never ran)" "" "$(npx_raw)"

  printf '{"pull_request":{"base":{"sha":"%s"}}}\n' "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef" >"$T/event-gone-$SHNAME.json"
  run_md "$R" "$N" NPXLOG="$T/npx.log" GITHUB_EVENT_NAME=pull_request GITHUB_EVENT_PATH="$T/event-gone-$SHNAME.json"
  eq "event with a base SHA that cannot be fetched: the run fails" 1 "$RC"
  has "event with a base SHA that cannot be fetched: says so" "could not be fetched" "$OUT"
  eq "event with a base SHA that cannot be fetched: no fallback (the linter never ran)" "" "$(npx_raw)"

  run_md "$R" "$N" NPXLOG="$T/npx.log" GITHUB_EVENT_NAME=pull_request GITHUB_EVENT_PATH="$T/no-such-event.json"
  eq "pull_request event with an unreadable event file: the run fails" 1 "$RC"
}

# ---------------------------------------------------------------------------
# 3. husky hooks
# ---------------------------------------------------------------------------
t_hooks() {
  local out rc
  out="$(PUSH_OVERRIDE=1 PRECHECK_CMD="echo RAN; exit 1" sh "$GATES_DIR/husky/pre-push" 2>&1)"; rc=$?
  eq "pre-push: PUSH_OVERRIDE=1 exits 0" 0 "$rc"
  lacks "pre-push: PUSH_OVERRIDE=1 does not run the gate" "RAN" "$out"
  out="$(PRECHECK_CMD="echo RAN; exit 3" sh "$GATES_DIR/husky/pre-push" 2>&1)"; rc=$?
  eq "pre-push: gate exit code propagates" 3 "$rc"
  has "pre-push: runs PRECHECK_CMD" "RAN" "$out"
  out="$(cd "$T" && mkdir -p hk/scripts && printf '#!/bin/sh\necho DEFAULT-GATE\n' >hk/scripts/precheck.sh && cd hk && sh "$GATES_DIR/husky/pre-push" 2>&1)"; rc=$?
  eq "pre-push: default command is scripts/precheck.sh (rc)" 0 "$rc"
  has "pre-push: default command is scripts/precheck.sh" "DEFAULT-GATE" "$out"

  mkdir -p "$T/hk-bin"
  printf '#!/bin/sh\necho LINTSTAGED-RAN\n' >"$T/hk-bin/npx"; chmod +x "$T/hk-bin/npx"
  local base_path="$T/hk-bin:/usr/bin:/bin"
  if PATH="$base_path" command -v gitleaks >/dev/null 2>&1; then
    echo "  skip pre-commit missing-gitleaks case (gitleaks lives in /usr/bin or /bin)"
  else
    out="$(PATH="$base_path" sh "$GATES_DIR/husky/pre-commit" 2>&1)"; rc=$?
    eq "pre-commit: missing gitleaks does not block (rc 0)" 0 "$rc"
    has "pre-commit: lint-staged ran" "LINTSTAGED-RAN" "$out"
    has "pre-commit: missing gitleaks warns loudly" "gitleaks is NOT installed" "$out"
  fi
  mkdir -p "$T/gl-fail" "$T/gl-ok"
  printf '#!/bin/sh\necho FINDING\nexit 1\n' >"$T/gl-fail/gitleaks"
  printf '#!/bin/sh\nexit 0\n' >"$T/gl-ok/gitleaks"
  chmod +x "$T/gl-fail/gitleaks" "$T/gl-ok/gitleaks"
  out="$(PATH="$T/gl-fail:$base_path" sh "$GATES_DIR/husky/pre-commit" 2>&1)"; rc=$?
  eq "pre-commit: a gitleaks finding blocks the commit (rc 1)" 1 "$rc"
  has "pre-commit: finding message" "potential secret" "$out"
  out="$(PATH="$T/gl-ok:$base_path" sh "$GATES_DIR/husky/pre-commit" 2>&1)"; rc=$?
  eq "pre-commit: clean gitleaks passes (rc 0)" 0 "$rc"
  printf '#!/bin/sh\necho LINT-FAIL\nexit 1\n' >"$T/hk-bin/npx"
  out="$(PATH="$T/gl-ok:$base_path" sh "$GATES_DIR/husky/pre-commit" 2>&1)"; rc=$?
  eq "pre-commit: lint-staged failure blocks the commit (rc 1)" 1 "$rc"
}

# ---------------------------------------------------------------------------
# 4. prune
# ---------------------------------------------------------------------------
dated_commit() { # <repo> <iso-date> <msg>
  echo "$3" >>"$1/f"
  git -C "$1" add -A
  GIT_AUTHOR_DATE="$2" GIT_COMMITTER_DATE="$2" git -C "$1" commit -q -m "$3"
}
branches() { git -C "$1" for-each-ref refs/heads --format='%(refname:short)' | sort | tr '\n' ' ' | sed 's/ $//'; }

t_prune() {
  local R="$T/prune-$SHNAME" out rc
  git init -q "$R"
  dated_commit "$R" 2020-01-01T00:00:00Z c1; git -C "$R" branch m1
  dated_commit "$R" 2020-02-01T00:00:00Z c2; git -C "$R" branch m2
  dated_commit "$R" 2020-03-01T00:00:00Z c3; git -C "$R" branch m3
  dated_commit "$R" 2020-04-01T00:00:00Z c4; git -C "$R" branch m4
  dated_commit "$R" 2020-05-01T00:00:00Z c5   # main tip
  git -C "$R" checkout -q -b wip m1
  dated_commit "$R" 2020-06-01T00:00:00Z unmerged-work
  git -C "$R" checkout -q main

  local before; before="$(branches "$R")"
  eq "prune fixture" "m1 m2 m3 m4 main wip" "$before"

  out="$(cd "$R" && "$SH" "$PRUNE" --keep 2 2>&1)"; rc=$?
  eq "prune dry run: rc 0" 0 "$rc"
  has "prune dry run: lists merged m1" "  m1" "$out"
  has "prune dry run: lists merged m4" "  m4" "$out"
  has "prune dry run: says it deleted nothing" "Dry run: nothing deleted" "$out"
  lacks "prune dry run: unmerged wip is not a candidate" "  wip" "${out#*Branches merged}"
  eq "prune dry run: deleted NOTHING" "$before" "$(branches "$R")"

  out="$(cd "$R" && "$SH" "$PRUNE" --apply --keep 4 2>&1)"; rc=$?
  eq "prune --apply --keep 4: rc 0" 0 "$rc"
  eq "prune --keep 4: deletes only the older merged branches; keeps 4 newest + unmerged" "m3 m4 main wip" "$(branches "$R")"

  git -C "$R" branch mw m3
  git -C "$R" worktree add -q "$T/prune-wt-$SHNAME" mw
  out="$(cd "$R" && "$SH" "$PRUNE" --apply --keep 0 2>&1)"; rc=$?
  eq "prune --apply --keep 0: rc 0" 0 "$rc"
  eq "prune --keep 0: deletes merged m3 m4; keeps main (base/current), wip (unmerged), mw (worktree)" "main mw wip" "$(branches "$R")"

  out="$(cd "$R" && "$SH" "$PRUNE" --keep abc 2>&1)"; rc=$?
  eq "prune: non-numeric --keep is rejected" 1 "$rc"
  out="$(cd "$R" && "$SH" "$PRUNE" --base nope/nope 2>&1)"; rc=$?
  eq "prune: unresolvable --base is rejected" 1 "$rc"
  git -C "$R" worktree remove --force "$T/prune-wt-$SHNAME"
}

# ---------------------------------------------------------------------------
# 5. worktree bootstrap
# ---------------------------------------------------------------------------
t_bootstrap() {
  local M="$T/bs-$SHNAME" W="$T/bs-wt-$SHNAME" L="$T/bs-log-$SHNAME" out rc
  mkdir -p "$L"
  cat >"$T/bootstrap.cfg" <<EOF
INSTALL_CMD="echo installed >> $L/install.log && touch installed.marker"
INSTALL_SENTINEL="installed.marker"
ENV_GLOBS=(".env" "pkg/*/.env.local" ".env.staging" ".env.absent")
CODEGEN_STEPS=(
  "gen|generated.out|echo gen >> $L/gen.log; touch generated.out"
  "always||echo always | cat >> $L/always.log"
)
HUSKY_SHIM_DIR=".husky/_"
EOF
  git init -q "$M"
  mkdir -p "$M/scripts"
  render_with_config "$BOOTSTRAP_TMPL" "$T/bootstrap.cfg" "$M/scripts/worktree-bootstrap.sh"
  printf '.env\n.env.*\n.husky/_\ninstalled.marker\ngenerated.out\npkg/*/.env.local\n' >"$M/.gitignore"
  echo "# p" >"$M/README.md"
  commit "$M" init
  # Gitignored local state that exists only in the main checkout.
  echo "SECRET=main" >"$M/.env"
  echo "STAGING=main" >"$M/.env.staging"
  mkdir -p "$M/pkg/a" "$M/.husky/_"
  echo "LOCAL=a" >"$M/pkg/a/.env.local"
  echo "# husky shim" >"$M/.husky/_/husky.sh"

  out="$(cd "$M" && "$SH" scripts/worktree-bootstrap.sh 2>&1)"; rc=$?
  eq "bootstrap in the main checkout: rc 0" 0 "$rc"
  has "bootstrap in the main checkout: no-op" "nothing to bootstrap" "$out"
  check "bootstrap in the main checkout: ran no install" test ! -e "$L/install.log"

  git -C "$M" worktree add -q "$W" -b feat
  echo "STAGING=keep-me" >"$W/.env.staging"      # pre-existing file must not be overwritten

  out="$(cd "$W" && "$SH" scripts/worktree-bootstrap.sh 2>&1)"; rc=$?
  eq "bootstrap in a worktree: rc 0" 0 "$rc"
  eq "bootstrap: env file copied by literal glob" "SECRET=main" "$(cat "$W/.env" 2>/dev/null)"
  eq "bootstrap: env file copied by nested glob" "LOCAL=a" "$(cat "$W/pkg/a/.env.local" 2>/dev/null)"
  eq "bootstrap: existing env file NOT overwritten" "STAGING=keep-me" "$(cat "$W/.env.staging")"
  check "bootstrap: a glob matching nothing is fine" test ! -e "$W/.env.absent"
  check "bootstrap: husky shim is a symlink" test -L "$W/.husky/_"
  eq "bootstrap: husky shim points at the main checkout's" "$(cd "$M/.husky/_" && pwd -P)" "$(cd "$W/.husky/_" && pwd -P)"
  check "bootstrap: the shim resolves (husky.sh reachable through the link)" test -f "$W/.husky/_/husky.sh"
  eq "bootstrap: install ran once" "installed" "$(cat "$L/install.log" 2>/dev/null)"
  eq "bootstrap: codegen step ran once" "gen" "$(cat "$L/gen.log" 2>/dev/null)"

  out="$(cd "$W" && "$SH" scripts/worktree-bootstrap.sh 2>&1)"; rc=$?
  eq "bootstrap re-run: rc 0 (idempotent)" 0 "$rc"
  eq "bootstrap re-run: install NOT repeated (sentinel)" 1 "$(wc -l <"$L/install.log" | tr -d ' ')"
  eq "bootstrap re-run: sentinel'd codegen NOT repeated" 1 "$(wc -l <"$L/gen.log" | tr -d ' ')"
  eq "bootstrap re-run: sentinel-less codegen runs every time" 2 "$(wc -l <"$L/always.log" | tr -d ' ')"
  check "bootstrap re-run: shim still a symlink" test -L "$W/.husky/_"
  has "bootstrap re-run: says the shim is already present" "already present" "$out"

  # Missing shim in the main checkout: warn, do not fail.
  local W2="$T/bs-wt2-$SHNAME"
  rm -rf "$M/.husky/_"
  git -C "$M" worktree add -q "$W2" -b feat2
  out="$(cd "$W2" && "$SH" scripts/worktree-bootstrap.sh 2>&1)"; rc=$?
  eq "bootstrap: missing main shim is a warning, not a failure" 0 "$rc"
  has "bootstrap: missing main shim warns" "WARNING" "$out"
  git -C "$M" worktree remove --force "$W2"
  git -C "$M" worktree remove --force "$W"
}

for SH in ${SHELLS[@]+"${SHELLS[@]}"}; do
  SHNAME="$(printf '%s' "$SH" | tr -c 'A-Za-z0-9' '_')"
  echo "2. precheck gate matrix [$SH, bash $("$SH" -c 'echo ${BASH_VERSION%%[(-]*}')]"
  t_precheck
  echo "2b. markdown gate [$SH]"
  t_markdown
  echo "4. prune [$SH]"
  t_prune
  echo "5. worktree bootstrap [$SH]"
  t_bootstrap
done
echo "3. husky hooks"
t_hooks

# ---------------------------------------------------------------------------
# 6. workflow YAML + configs
# ---------------------------------------------------------------------------
echo "6. workflow YAML and configs"
WF_DIR="$GATES_DIR/github/workflows"
WF_FILES=("$WF_DIR/auto-draft-pr.yml" "$WF_DIR/secret-scan.yml" "$WF_DIR/required-check-skip.yml.example")
for f in "${WF_FILES[@]}"; do check "exists: $(basename "$f")" test -f "$f"; done

yaml_parse() { # <file> -> rc 0 parses to a mapping with `jobs`
  if python3 -c 'import yaml' >/dev/null 2>&1; then
    python3 -c 'import sys, yaml; d = yaml.safe_load(open(sys.argv[1])); sys.exit(0 if isinstance(d, dict) and "jobs" in d else 1)' "$1"
  elif command -v ruby >/dev/null 2>&1; then
    ruby -ryaml -e 'd = YAML.safe_load(File.read(ARGV[0]), aliases: true); exit((d.is_a?(Hash) && d.key?("jobs")) ? 0 : 1)' "$1"
  else
    return 99
  fi
}
yaml_parse "$WF_DIR/secret-scan.yml"; yrc=$?
if [ "$yrc" = 99 ]; then
  echo "  skip YAML parse: neither python3 yaml nor ruby available"
else
  for f in "${WF_FILES[@]}"; do check "YAML parses: $(basename "$f")" yaml_parse "$f"; done
fi

if command -v actionlint >/dev/null 2>&1; then
  if out="$(actionlint "${WF_FILES[@]}" 2>&1)"; then ok "actionlint clean"; else bad "actionlint" "$out"; fi
else
  echo "  skip actionlint not installed"
fi

ad="$(cat "$WF_DIR/auto-draft-pr.yml")"
has "auto-draft: uses the convertPullRequestToDraft mutation" "convertPullRequestToDraft" "$ad"
has "auto-draft: FORBIDDEN-specific branch" "FORBIDDEN" "$ad"
has "auto-draft: names the repo setting in the comment" "Allow GitHub Actions to create and approve pull requests" "$ad"
has "auto-draft: multi-line error goes through a heredoc output" "convert_error<<" "$ad"
has "auto-draft: comment step is not always()" '!cancelled()' "$ad"
lacks "auto-draft: no inline \${{ github.* }} in run bodies (PR number via env)" 'gh pr comment ${{' "$ad"
ss="$(cat "$WF_DIR/secret-scan.yml")"
has "secret-scan: gitleaks CLI image, not the licensed Action" "ghcr.io/gitleaks/gitleaks" "$ss"
lacks "secret-scan: does not USE the licensed Action" "uses: gitleaks/" "$ss"
has "secret-scan: range scoped with --log-opts" "--log-opts" "$ss"
has "secret-scan: SARIF report" "sarif" "$ss"
has "secret-scan: artifact upload" "upload-artifact" "$ss"
rs="$(cat "$WF_DIR/required-check-skip.yml.example")"
has "required-check-skip: paths-ignore mirrors the main CI" "paths-ignore" "$rs"
has "required-check-skip: documents the !cancelled() aggregator" 'if: ${{ !cancelled() }}' "$rs"

# CT-IG-37 and the spec-PR amendment: parse the YAML (core/lib/yaml.js), never grep, so a commented-out
# line cannot pass. wf_js <file> <js expression over d, the parsed document>.
wf_js() {
  node -e '
    const { parseYaml } = require(process.argv[1]);
    const d = parseYaml(require("fs").readFileSync(process.argv[2], "utf8"));
    process.stdout.write(String(new Function("d", "return (" + process.argv[3] + ")")(d)));' "$CORE/lib/yaml.js" "$1" "$2" 2>&1
}
if command -v node >/dev/null 2>&1; then
  AD="$WF_DIR/auto-draft-pr.yml"
  adif="$(wf_js "$AD" 'd.jobs["enforce-draft"].if')"
  has "CT-IG-37: the job if: exempts spec/ heads" "!startsWith(github.head_ref, 'spec/')" "$adif"
  for clause in "github.event.pull_request.draft == false" "github.actor != 'dependabot[bot]'" \
      "!startsWith(github.event.pull_request.title, 'Release')" "!startsWith(github.event.pull_request.title, 'release')" \
      "!startsWith(github.event.pull_request.title, 'RELEASE')"; do
    has "auto-draft: the existing if: clause is kept: $clause" "$clause" "$adif"
  done
  eq "auto-draft: the spec/ exemption is the last of six clauses, each ANDed to the next" "6 true" \
    "$(wf_js "$AD" '(() => { const l = d.jobs["enforce-draft"].if.trim().split("\n"); return l.length + " " + (l.every((x, i) => (i === l.length - 1) !== /&&$/.test(x)) && /^!startsWith\(github\.head_ref, .spec\/.\)$/.test(l[l.length - 1])); })()')"
  eq "auto-draft: github.head_ref appears once in the whole parsed workflow (the job if:)" 1 \
    "$(wf_js "$AD" '(JSON.stringify(d).match(/github\.head_ref/g) || []).length')"
  eq "auto-draft: no run: body expands github.head_ref or the PR title" 0 \
    "$(wf_js "$AD" 'Object.values(d.jobs).flatMap((j) => j.steps).filter((s) => s.run && /\$\{\{[^}]*(github\.head_ref|github\.event\.pull_request\.title)/.test(s.run)).length')"
  eq "auto-draft: a spec/ head is not named by any run: body at all" 0 \
    "$(wf_js "$AD" 'Object.values(d.jobs).flatMap((j) => j.steps).filter((s) => s.run && /head_ref/.test(s.run)).length')"
fi

# The skip companion computes its own file list (amendment requirement 6): run its `run:` block against a
# stub `gh` that serves canned JSON pages of pulls/<n>/files and applies the block's own `--jq` filter to each page
# with jq (as `gh api --paginate --jq` does), so the filter itself is tested; it logs argv.
if command -v node >/dev/null 2>&1 && command -v jq >/dev/null 2>&1; then
  RS_FILE="$WF_DIR/required-check-skip.yml.example"
  wf_js "$RS_FILE" 'd.jobs["ci-summary"].steps[0].run' >"$T/companion-run.sh"
  docs_re="$(wf_js "$RS_FILE" 'd.jobs["ci-summary"].steps[0].env.DOCS_ONLY_REGEX')"
  has "skip companion: the run: block lists the API's files, paginated" "--paginate" "$(cat "$T/companion-run.sh")"
  has "skip companion: the run: block takes both paths of a rename" "previous_filename" "$(cat "$T/companion-run.sh")"
  has "skip companion: the run: block lists the PR's own files (the compare endpoint stops at 300)" 'repos/${REPO}/pulls/${PR_NUMBER}/files' "$(cat "$T/companion-run.sh")"
  lacks "skip companion: no compare endpoint" '/compare/' "$(cat "$T/companion-run.sh")"
  has "skip companion: PR_NUMBER comes through env:" 'github.event.pull_request.number' "$rs"
  has "skip companion: CHANGED_FILES comes through env:" 'github.event.pull_request.changed_files' "$rs"
  eq "skip companion: the token can read pull requests (pulls/<n>/files needs pull-requests: read)" read "$(wf_js "$RS_FILE" 'd.permissions["pull-requests"]')"
  eq "  …and contents stays read" read "$(wf_js "$RS_FILE" 'd.permissions.contents')"
  lacks "skip companion: no \${{ in the run: block" '${{' "$(cat "$T/companion-run.sh")"
  lacks "skip companion: the false 'real outcome wins' claim is gone" "real outcome wins" "$rs"
  mkdir -p "$T/gh-stub"
  cat >"$T/gh-stub/gh" <<'EOF'
#!/bin/sh
printf '%s\n' "$*" >"$GH_ARGV"
[ "${GH_FAIL:-0}" = 1 ] && exit 1
filter=""
while [ $# -gt 0 ]; do
  [ "$1" = --jq ] && { filter="$2"; shift; }
  shift
done
jq -r "$filter" "$FAKE_PAGES"
EOF
  chmod +x "$T/gh-stub/gh"
  # pages <per-page> <entry>...: JSON pages of pulls/<n>/files; an entry is a path, or "new<-old" for a rename
  pages() {
    local per="$1"; shift
    printf '%s\n' "$@" | jq -R 'select(length > 0) | if test("<-") then (split("<-") | {filename: .[0], previous_filename: .[1], status: "renamed"}) else {filename: ., status: "modified"} end' \
      | jq -s -c --argjson per "$per" '[range(0; length; $per) as $i | .[$i:$i + $per]] | if length == 0 then [[]] else . end | .[]' >"$T/pages.json"
  }
  run_companion() { # <changed_files> [extra env]; the pages come from $T/pages.json
    local n="$1"; shift
    out="$(env REPO=o/r PR_NUMBER=7 CHANGED_FILES="$n" GH_TOKEN=x DOCS_ONLY_REGEX="$docs_re" GH_ARGV="$T/gh.argv" \
      PATH="$T/gh-stub:$PATH" FAKE_PAGES="$T/pages.json" "$@" "$SH" "$T/companion-run.sh" 2>&1)"
    rc=$?
  }
  many_docs() { local i; for ((i = 1; i <= $1; i++)); do printf 'docs/d%04d.md\n' "$i"; done; }
  for SH in ${SHELLS[@]+"${SHELLS[@]}"}; do
    pages 100 docs/specs/x.md docs/guide.md; run_companion 2
    eq "skip companion [$SH]: a docs-only list passes (rc 0)" 0 "$rc"
    has "skip companion [$SH]: it asked the API for the PR's files, every page" "api --paginate repos/o/r/pulls/7/files?per_page=100" "$(cat "$T/gh.argv")"
    pages 100 docs/specs/x.md src/a.ts; run_companion 2
    eq "skip companion [$SH]: a mixed list fails (rc 1)" 1 "$rc"
    has "skip companion [$SH]: names the offending path" "src/a.ts" "$out"
    pages 100 "docs/new.md<-src/old.ts"; run_companion 1
    eq "skip companion [$SH]: the old path of a rename counts (rc 1)" 1 "$rc"
    has "  …naming it" "src/old.ts" "$out"
    pages 100; run_companion 0
    eq "skip companion [$SH]: an empty list fails, never passes (rc 1)" 1 "$rc"
    pages 100 docs/a.md; run_companion 1 GH_FAIL=1
    eq "skip companion [$SH]: an API failure fails (rc 1)" 1 "$rc"
    pages 100 docs/a.md docs/b.md.sh; run_companion 2
    eq "skip companion [$SH]: the pattern is anchored (docs/b.md.sh is not docs-only, rc 1)" 1 "$rc"
    pages 2 docs/a.md docs/b.md docs/c.md src/x.ts; run_companion 4
    eq "skip companion [$SH]: code on page 2 is seen (rc 1)" 1 "$rc"
    has "  …naming it" "src/x.ts" "$out"
    # shellcheck disable=SC2046
    pages 100 $(many_docs 300) src/x301.ts; run_companion 301
    eq "skip companion [$SH]: 300 docs files then a code file on the next page is not skipped (rc 1)" 1 "$rc"
    has "  …naming it" "src/x301.ts" "$out"
    # shellcheck disable=SC2046
    pages 100 $(many_docs 250); run_companion 250
    eq "skip companion [$SH]: a docs-only list over three pages passes (rc 0)" 0 "$rc"
    pages 100 docs/a.md; run_companion 2
    eq "skip companion [$SH]: a list shorter than changed_files fails (rc 1)" 1 "$rc"
    has "  …saying so" "the API listed 1 files, the PR changes 2" "$out"
    pages 100 docs/a.md; run_companion 3001
    eq "skip companion [$SH]: more than 3000 changed files fails (rc 1)" 1 "$rc"
  done
else
  echo "  skip companion: skipped (needs node and jq)"
fi
has "CT-IG-37: the README points path-filtered repos at the skip companion" "required-check-skip.yml.example" "$(cat "$GATES_DIR/README.md")"

if command -v node >/dev/null 2>&1; then
  check "lint-staged.example.json is valid JSON" node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$GATES_DIR/lint-staged.example.json"
  check "markdownlint-cli2.jsonc parses (comments stripped) and is an allowlist" node -e '
    const s = require("fs").readFileSync(process.argv[1], "utf8")
      .split("\n").map((l) => l.replace(/(^|\s)\/\/.*$/, "")).join("\n");
    const j = JSON.parse(s);
    if (j.config.default !== false) process.exit(1);
    if (!j.config.MD031 || !j.config.MD051 || !Array.isArray(j.ignores)) process.exit(1);' "$GATES_DIR/markdownlint-cli2.jsonc"
else
  echo "  skip JSON/JSONC parse: node not available"
fi

# ---------------------------------------------------------------------------
# 7. public-neutrality scan
# ---------------------------------------------------------------------------
echo "7. public-neutrality scan"
# Patterns are assembled from fragments so this file does not contain them itself.
pat="fee""dfrwd|key""stone|ff-eng""sys|ff""-fleet|#[0-9]{3,}|orb""start|@feed"
scan_targets=("$GATES_DIR" "$PRUNE" "$CORE/skills/github-actions/SKILL.md" "$CORE/skills/pre-push/SKILL.md")
hits="$(grep -rniE "$pat" "${scan_targets[@]}" 2>/dev/null | grep -v '/test/repo-gates.test.sh:' || true)"
if [ -z "$hits" ]; then ok "no product-specific names or issue numbers"; else bad "neutrality" "$hits"; fi

echo
echo "repo-gates tests: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
