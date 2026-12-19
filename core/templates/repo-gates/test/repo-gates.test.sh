#!/usr/bin/env bash
# repo-gates.test.sh — tests for the repo-gates templates (run by `npm test`; no network).
#
#   1. shellcheck (-x -S warning) over every shell template, hook and this file
#   2. precheck.sh.tmpl gate matrix in a temp git repo (stub gate table); the branch profiles with
#      test/fixtures/proto.cfg (CT-IG-54)
#   3. husky hooks, in a temp clone on feat whose origin's default branch is trunk: pre-push override +
#      propagation, its containment rules (CT-IG-55), pre-commit gitleaks handling
#   4. git-prune-merged-branches.sh in a temp repo
#  4b. git-prune-contained-branches.sh: a bare origin whose default branch is trunk, specs on trunk, a gh shim and a
#      git shim that moves a ref between the check and the delete (CT-IG-59)
#   5. worktree-bootstrap.sh.tmpl in a temp repo + worktree; no env file in a contained worktree (CT-IG-56)
#   6. workflow YAML parses (+ actionlint when installed); JSON/JSONC configs parse; the spec-PR
#      auto-draft exemption; the skip companion's own file check; the README's required-check advice;
#      the contained-branch guard's YAML contract (CT-IG-50)
#  6b. the guard's extracted run: block in temp repos under every bash (CT-IG-47, CT-IG-48, CT-IG-49)
#  6c. secret-scan.yml: no push filter, and the extracted range step under every bash (CT-IG-53)
#   7. the README upgrade block (CT-IG-51) and a public-neutrality scan of everything this task ships
#
# Sections 2, 4, 4b and 5 run under every bash they can find (PATH bash, and macOS
# /bin/bash 3.2 when different) so a bash-4-ism cannot slip in.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
GATES_DIR="$(cd "$HERE/.." && pwd -P)"          # core/templates/repo-gates
CORE="$(cd "$GATES_DIR/../.." && pwd -P)"       # core
PRECHECK_TMPL="$GATES_DIR/scripts/precheck.sh.tmpl"
BOOTSTRAP_TMPL="$GATES_DIR/scripts/worktree-bootstrap.sh.tmpl"
PRUNE="$CORE/scripts/git-prune-merged-branches.sh"
PRUNE_C="$CORE/scripts/git-prune-contained-branches.sh"
VERIFY_OBJ="$CORE/lib/git-verify-objects.sh"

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
NL=$'\n'
# A UTF-8 locale, for the rows that show heads fold in ASCII only (in UTF-8, bash's nocasematch folds the Kelvin
# sign U+212A to k and a dotted capital I U+0130 to i). Empty when the system has none.
UTF8_LOCALE="$(grep -m 1 -iE '^(C|en_US)\.utf-?8$' <<<"$(locale -a 2>/dev/null)")"
KELVIN="$(printf '\342\204\252')"; DOTTED_I="$(printf '\304\260')"; LONG_S="$(printf '\305\277')"; E_ACUTE="$(printf '\303\251')"

# ---------------------------------------------------------------------------
echo "1. shellcheck"
if command -v shellcheck >/dev/null 2>&1; then
  if out="$(shellcheck -x -S warning \
      "$PRECHECK_TMPL" "$BOOTSTRAP_TMPL" "$GATES_DIR/husky/pre-commit" "$GATES_DIR/husky/pre-push" \
      "$PRUNE" "$PRUNE_C" "$VERIFY_OBJ" "$HERE/fixtures/proto.cfg" "${BASH_SOURCE[0]}" 2>&1)"; then
    ok "shellcheck -S warning clean (templates, hooks, prune, the object re-hash helper, this test)"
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
  OUT="$(cd "$d" && env -u GITHUB_EVENT_NAME -u GITHUB_EVENT_PATH LOG="$T/gate.log" PATH="$pathv" ${envs[@]+"${envs[@]}"} "$SH" "${PC_SCRIPT:-scripts/precheck.sh}" ${args[@]+"${args[@]}"} 2>&1)"
  RC=$?
}
ran() { tr '\n' ' ' <"$T/gate.log" | sed 's/ $//'; }
first_line() { printf '%s\n' "$OUT" | head -n 1; }
last_line() { printf '%s\n' "$OUT" | tail -n 1; }

t_precheck() {
  local R="$T/pc-$SHNAME"
  mk_precheck_repo "$R"

  new_branch "$R"; mkdir -p "$R/docs"; echo x >"$R/docs/a.md"; echo y >>"$R/README.md"; commit "$R" docs
  run_pc "$R" "$T/docker-up"
  eq "docs-only diff: rc 0" 0 "$RC"
  eq "docs-only diff: runs docs + always + after, skips build/unit (fast path)" "docs always after" "$(ran)"
  has "docs-only diff: fast path is announced" "skipped (only Markdown" "$OUT"
  has "docs-only diff: summary says PASSED" "PRECHECK PASSED" "$OUT"
  eq "feat: the first line names the full profile and the branch" "Profile: full (branch feat)" "$(first_line)"
  eq "feat: the last line is PRECHECK PASSED (full profile)" "PRECHECK PASSED (full profile)" "$(last_line)"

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
# 2 (profiles). CT-IG-54: the profile comes from the checked-out branch, before the base fallback. The table is
#     test/fixtures/proto.cfg: one @spike gate (lint), three @proto gates (unit, lint, proto-smoke).
# ---------------------------------------------------------------------------
pr_branch() { # <repo> <branch>: a fresh branch off main, every other branch deleted (proto/x and Proto/X share a
  #             loose-ref directory on a case-insensitive disk)
  local b
  git -C "$1" checkout -q main
  while IFS= read -r b; do [ "$b" = main ] || git -C "$1" branch -q -D "$b"; done < <(git -C "$1" for-each-ref --format='%(refname:short)' refs/heads)
  git -C "$1" checkout -q -b "$2"
}
pr_code() { mkdir -p "$1/src"; echo 'export const a = 1;' >"$1/src/a.ts"; commit "$1" code; }   # a .ts change
t_profile() {
  local R="$T/prof-$SHNAME" cfg row
  git init -q --bare "$R.origin.git"; git init -q "$R"; mkdir -p "$R/scripts" "$R/src"
  render_with_config "$PRECHECK_TMPL" "$HERE/fixtures/proto.cfg" "$R/scripts/precheck.sh"
  sed 's/@spike//' "$HERE/fixtures/proto.cfg" >"$T/nospike-$SHNAME.cfg"   # the same table with zero @spike gates
  render_with_config "$PRECHECK_TMPL" "$T/nospike-$SHNAME.cfg" "$R/scripts/precheck-nospike.sh"
  echo "# proj" >"$R/README.md"; commit "$R" init
  git -C "$R" remote add origin "$R.origin.git"; git -C "$R" push -q -u origin main

  pr_branch "$R" proto/x; pr_code "$R"
  run_pc "$R" "$T/docker-up"
  eq "CT-IG-54 [$SH]: proto/x: rc 0" 0 "$RC"
  eq "CT-IG-54 [$SH]: proto/x runs only the @proto gates the diff selects" "unit lint proto-smoke" "$(ran)"
  eq "CT-IG-54 [$SH]: proto/x: first line" "Profile: proto (branch proto/x)" "$(first_line)"
  eq "CT-IG-54 [$SH]: proto/x: last line" "PRECHECK PASSED (proto profile)" "$(last_line)"
  has "  …and names the gates outside the profile" "Not in the proto profile: build e2e always" "$OUT"

  pr_branch "$R" Proto/X; pr_code "$R"
  run_pc "$R" "$T/docker-up"
  eq "CT-IG-54 [$SH]: Proto/X (any case) is the proto profile" "Profile: proto (branch Proto/X)|unit lint proto-smoke" "$(first_line)|$(ran)"

  pr_branch "$R" spike/x; pr_code "$R"
  run_pc "$R" "$T/docker-up"
  eq "CT-IG-54 [$SH]: spike/x with one @spike gate: first line" "Profile: spike (branch spike/x)" "$(first_line)"
  eq "CT-IG-54 [$SH]: spike/x: only lint ran" "lint" "$(ran)"
  eq "CT-IG-54 [$SH]: spike/x: last line" "PRECHECK PASSED (spike profile)" "$(last_line)"
  eq "CT-IG-54 [$SH]: spike/x: rc 0" 0 "$RC"

  PC_SCRIPT=scripts/precheck-nospike.sh run_pc "$R" "$T/docker-up"
  eq "CT-IG-54 [$SH]: spike/x with zero @spike gates: rc 0" 0 "$RC"
  eq "CT-IG-54 [$SH]: ...nothing ran" "" "$(ran)"
  eq "CT-IG-54 [$SH]: ...first line" "Profile: spike (branch spike/x)" "$(first_line)"
  eq "CT-IG-54 [$SH]: ...the exact PRECHECK SKIPPED line, last" \
    "PRECHECK SKIPPED (spike profile: contained branch; CI and the NA-IG-2 guard still apply)" "$(last_line)"

  # An unresolvable base widens the selection inside the profile, never the profile: lint's regex does not match a
  # README-only diff, so it runs only because the base is unknown.
  pr_branch "$R" spike/x; echo more >>"$R/README.md"; commit "$R" docs
  run_pc "$R" "$T/docker-up"
  eq "CT-IG-54 control [$SH]: spike/x, README only, resolvable base: nothing selected" "" "$(ran)"
  run_pc "$R" "$T/docker-up" PRECHECK_BASE=origin/does-not-exist
  eq "CT-IG-54 [$SH]: spike/x with an unresolvable base is still spike (first line)" "Profile: spike (branch spike/x)" "$(first_line)"
  eq "CT-IG-54 [$SH]: ...every gate IN the spike profile runs, and only those" "lint" "$(ran)"
  has "  …saying so" "running EVERY gate in the spike profile" "$OUT"
  eq "  …last line" "PRECHECK PASSED (spike profile)" "$(last_line)"

  pr_branch "$R" proto/x; pr_code "$R"
  run_pc "$R" "$T/docker-up" -- --full
  eq "CT-IG-54 [$SH]: --full on proto/x runs every gate" "build unit lint proto-smoke e2e always" "$(ran)"
  eq "CT-IG-54 [$SH]: --full on proto/x: the full profile" "Profile: full (branch proto/x)" "$(first_line)"
  eq "  …last line" "PRECHECK PASSED (full profile)" "$(last_line)"

  git -C "$R" checkout -q --detach proto/x
  run_pc "$R" "$T/docker-up"
  eq "CT-IG-54 [$SH]: a detached HEAD is full" "Profile: full (detached HEAD)" "$(first_line)"
  eq "CT-IG-54 [$SH]: ...every gate the diff selects runs" "build unit lint proto-smoke always" "$(ran)"

  for row in feat protox wip/proto/x spikes/x; do
    pr_branch "$R" "$row"; pr_code "$R"
    run_pc "$R" "$T/docker-up"
    eq "CT-IG-54 control [$SH]: $row is the full profile, as today" "Profile: full (branch $row)|build unit lint proto-smoke always" "$(first_line)|$(ran)"
  done

  # ASCII-only folding (I4): spi<KELVIN SIGN>e/x is not a spike/ branch, in a UTF-8 locale too. The ref lives in
  # packed-refs only, so a case-insensitive disk cannot fold its loose-ref path into another branch's.
  if [ -n "$UTF8_LOCALE" ]; then
    pr_branch "$R" kelvin-base; pr_code "$R"
    git -C "$R" update-ref "refs/heads/spi${KELVIN}e/x" HEAD; git -C "$R" pack-refs --all --prune
    git -C "$R" symbolic-ref HEAD "refs/heads/spi${KELVIN}e/x"
    run_pc "$R" "$T/docker-up" LC_ALL="$UTF8_LOCALE"
    eq "CT-IG-54 [$SH]: spi<U+212A>e/x under $UTF8_LOCALE is the full profile (ASCII-only folding, as the guard)" \
      "Profile: full (branch spi${KELVIN}e/x)" "$(first_line)"
    git -C "$R" checkout -q main; git -C "$R" update-ref -d "refs/heads/spi${KELVIN}e/x"
  else
    echo "  skip CT-IG-54 ASCII-folding row: no UTF-8 locale"
  fi

  # Unknown flags: exit 2 naming the row, before anything runs.
  for row in "typo@prot|:always|echo typo >> \"\$LOG\"" "empty@|:always|echo empty >> \"\$LOG\"" "two@spike@@x|:always|echo two >> \"\$LOG\""; do
    cfg="$T/badflag-$SHNAME.cfg"
    { echo "BASE_REF=\"origin/main\""; echo "GATE_SEP='|'"; echo "DOCS_ONLY_REGEX='\.md\$'"; echo 'DOCKER_REMEDIATION="n/a"'
      printf "GATES=( '%s' )\n" "$row"; } >"$cfg"
    render_with_config "$PRECHECK_TMPL" "$cfg" "$R/scripts/precheck-bad.sh"
    PC_SCRIPT=scripts/precheck-bad.sh run_pc "$R" "$T/docker-up"
    eq "CT-IG-54 [$SH]: row ${row%%|*}: exit 2" 2 "$RC"
    has "  …naming the row" "GATES row: ${row%%|*}|" "$OUT"
    eq "  …nothing ran" "" "$(ran)"
  done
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
# Every case runs in a temp clone on feat (never the engsys checkout), whose origin is a local bare repo with
# default branch trunk. hook_repo builds it; run_hook feeds the hook push lines on stdin the way git does.
ZERO="0000000000000000000000000000000000000000"
hook_repo() { # sets HR (the clone, on feat) and HO (its origin)
  HR="$T/hk-$1"; HO="$T/hk-$1.origin.git"
  local seed="$T/hk-$1.seed"
  git init -q --bare "$HO"; git -C "$HO" symbolic-ref HEAD refs/heads/trunk
  git init -q "$seed"; git -C "$seed" checkout -q -b trunk
  mkdir -p "$seed/src" "$seed/.husky" "$seed/.github/workflows"
  echo 'export const a = 1;' >"$seed/src/a.ts"; echo '#!/bin/sh' >"$seed/.husky/pre-commit"
  echo 'name: ci' >"$seed/.github/workflows/ci.yml"; echo '# r' >"$seed/README.md"
  commit "$seed" init; git -C "$seed" push -q "$HO" trunk
  git clone -q "$HO" "$HR"; git -C "$HR" checkout -q -b feat
  mkdir -p "$HR/scripts"; printf '#!/bin/sh\necho DEFAULT-GATE\n' >"$HR/scripts/precheck.sh"
}
# run_hook <runner> <stdin> [env...]: runs the template hook in $HR as git would (argv: remote name, url); sets
# HOUT and HRC. PRECHECK_CMD defaults to a marker so a case can tell whether the gate ran.
run_hook() {
  local runner="$1" input="$2"; shift 2
  HOUT="$(cd "$HR" && printf '%s' "$input" | env PRECHECK_CMD="echo PRECHECK-RAN" "$@" "$runner" "$GATES_DIR/husky/pre-push" origin "$HO" 2>&1)"
  HRC=$?
}
sha_of() { git -C "$HR" rev-parse "$1"; }
h_refused() { # <desc> <needle>
  if [ "$HRC" = 1 ]; then has "$1" "$2" "$HOUT"; else bad "$1" "rc $HRC (want 1): $(printf '%s' "$HOUT" | tail -n 4 | tr '\n' '~')"; fi
  lacks "  …and the gate never ran" "PRECHECK-RAN" "$HOUT"
}
h_passed() { # <desc>: no refusal, the gate ran
  if [ "$HRC" = 0 ]; then has "$1" "PRECHECK-RAN" "$HOUT"; else bad "$1" "rc $HRC (want 0): $(printf '%s' "$HOUT" | tail -n 4 | tr '\n' '~')"; fi
}
h_branch() { # <branch> [base]: a fresh branch in $HR (deleted first; case-insensitive disks share ref dirs)
  git -C "$HR" checkout -q feat
  while IFS= read -r b; do [ "$b" = feat ] || [ "$b" = trunk ] || git -C "$HR" branch -q -D "$b"; done \
    < <(git -C "$HR" for-each-ref --format='%(refname:short)' refs/heads)
  git -C "$HR" checkout -q -b "$1" "${2:-feat}"
}

t_hooks() { # <runner> <tag>
  local H="$1" tag="$2" out rc tip ov p cp trunk_sha fake
  hook_repo "$tag"
  eq "hooks [$tag]: the clone's origin default branch is trunk" "refs/remotes/origin/trunk" "$(git -C "$HR" symbolic-ref refs/remotes/origin/HEAD)"

  # The existing cases, now in the temp repo on feat.
  out="$(cd "$HR" && PUSH_OVERRIDE=1 PRECHECK_CMD="echo RAN; exit 1" "$H" "$GATES_DIR/husky/pre-push" origin "$HO" </dev/null 2>&1)"; rc=$?
  eq "pre-push [$tag]: PUSH_OVERRIDE=1 exits 0" 0 "$rc"
  lacks "pre-push [$tag]: PUSH_OVERRIDE=1 does not run the gate" "RAN" "$out"
  out="$(cd "$HR" && PRECHECK_CMD="echo RAN; exit 3" "$H" "$GATES_DIR/husky/pre-push" origin "$HO" </dev/null 2>&1)"; rc=$?
  eq "pre-push [$tag]: gate exit code propagates" 3 "$rc"
  has "pre-push [$tag]: runs PRECHECK_CMD" "RAN" "$out"
  out="$(cd "$HR" && "$H" "$GATES_DIR/husky/pre-push" origin "$HO" </dev/null 2>&1)"; rc=$?
  eq "pre-push [$tag]: default command is scripts/precheck.sh (rc)" 0 "$rc"
  has "pre-push [$tag]: default command is scripts/precheck.sh" "DEFAULT-GATE" "$out"

  # CT-IG-55: proto/x to the default ref, with and without PUSH_OVERRIDE (HEAD on feat).
  h_branch proto/x; echo 'export const b = 2;' >>"$HR/src/a.ts"; commit "$HR" p; tip="$(sha_of HEAD)"; git -C "$HR" checkout -q feat
  for ov in "" PUSH_OVERRIDE=1; do
    run_hook "$H" "refs/heads/proto/x $tip refs/heads/trunk $(sha_of origin/trunk)${NL}" ${ov:+"$ov"}
    h_refused "CT-IG-55 [$tag]: proto/x -> refs/heads/trunk ${ov:-(no override)} is refused naming NA-IG-2" "NA-IG-2"
  done
  run_hook "$H" "refs/heads/proto/x $tip refs/heads/Trunk $ZERO${NL}"
  h_refused "CT-IG-55 [$tag]: ...and to refs/heads/Trunk (the default ref, any case)" "NA-IG-2"
  run_hook "$H" "refs/heads/proto/x $tip refs/heads/feat-y $ZERO${NL}"
  h_passed "CT-IG-55 control [$tag]: proto/x -> another branch passes to the gate"
  run_hook "$H" "$tip $tip refs/heads/trunk $(sha_of origin/trunk)${NL}"
  h_refused "CT-IG-55 [$tag]: a raw SHA that is proto/x's tip -> trunk is refused (local branches holding it count)" "NA-IG-2"
  git -C "$HR" checkout -q proto/x; git -C "$HR" commit -q --allow-empty -m p2; git -C "$HR" checkout -q feat
  run_hook "$H" "proto/x~1 $tip refs/heads/trunk $(sha_of origin/trunk)${NL}"
  h_refused "CT-IG-55 [$tag]: an expression proto/x~1 -> trunk is refused (no branch tip names it)" "NA-IG-2"
  run_hook "$H" "$tip $tip refs/heads/trunk $(sha_of origin/trunk)${NL}"
  h_refused "CT-IG-55 [$tag]: ...and so is its raw SHA, now inside proto/x's history" "NA-IG-2"
  run_hook "$H" "$(sha_of origin/trunk) $(sha_of origin/trunk) refs/heads/trunk $(sha_of origin/trunk)${NL}"
  h_passed "CT-IG-55 control [$tag]: a raw SHA the default branch already has is not contained, though proto/x holds it"

  # Sources that are not local branches (review W1). proto/rt exists only on origin: pushed, then deleted here,
  # as in a fresh clone that never checked it out.
  local rt rt1 w2
  h_branch proto/rt; echo 'export const rt = 1;' >>"$HR/src/a.ts"; commit "$HR" rt; echo 'export const rt2 = 2;' >>"$HR/src/a.ts"; commit "$HR" rt2
  git -C "$HR" push -q origin proto/rt; git -C "$HR" checkout -q feat; git -C "$HR" branch -q -D proto/rt
  rt="$(sha_of origin/proto/rt)"; rt1="$(sha_of origin/proto/rt~1)"
  run_hook "$H" "refs/remotes/origin/proto/rt $rt refs/heads/trunk $(sha_of origin/trunk)${NL}"
  h_refused "CT-IG-55 [$tag]: refs/remotes/origin/proto/rt -> trunk is refused (no local branch)" "NA-IG-2"
  run_hook "$H" "$rt1 $rt1 refs/heads/trunk $(sha_of origin/trunk)${NL}"
  h_refused "CT-IG-55 [$tag]: the raw SHA of origin/proto/rt~1 -> trunk is refused (remote-tracking tips count)" "NA-IG-2"
  git -C "$HR" fetch -q origin proto/rt
  run_hook "$H" "FETCH_HEAD $(sha_of FETCH_HEAD) refs/heads/trunk $(sha_of origin/trunk)${NL}"
  h_refused "CT-IG-55 [$tag]: FETCH_HEAD (origin's proto/rt) -> trunk is refused" "NA-IG-2"
  # Only the source text names these (no contained ref holds the commit): a tag and a short expression.
  h_branch wip3; git -C "$HR" commit -q --allow-empty -m w3; w2="$(sha_of HEAD)"; git -C "$HR" checkout -q feat
  git -C "$HR" tag proto/t "$w2"
  run_hook "$H" "refs/tags/proto/t $w2 refs/heads/trunk $(sha_of origin/trunk)${NL}"
  h_refused "CT-IG-55 [$tag]: a tag refs/tags/proto/t -> trunk is refused (the text alone names it)" "NA-IG-2"
  git -C "$HR" tag -d proto/t >/dev/null
  run_hook "$H" "origin/proto/gone~1 $w2 refs/heads/trunk $(sha_of origin/trunk)${NL}"
  h_refused "CT-IG-55 [$tag]: an expression origin/proto/gone~1 -> trunk is refused (the text alone names it)" "NA-IG-2"
  run_hook "$H" "wip3~0 $w2 refs/heads/trunk $(sha_of origin/trunk)${NL}"
  h_passed "CT-IG-55 control [$tag]: the same commit as wip3~0 -> trunk passes (no contained name, no contained tip)"
  # False positives: a branch that merely CONTAINS an old contained commit is not contained. --contains keys on
  # tips that descend from the pushed commit, and origin/proto/rt does not descend from wip4's tip.
  h_branch wip4; git -C "$HR" merge -q --no-ff -m "merge rt" origin/proto/rt; git -C "$HR" commit -q --allow-empty -m w4
  run_hook "$H" "$(sha_of HEAD) $(sha_of HEAD) refs/heads/trunk $(sha_of origin/trunk)${NL}"
  h_passed "CT-IG-55 control [$tag]: a raw SHA of wip4, whose history holds origin/proto/rt, passes"
  # ...but a commit that a contained branch was built on IS refused when pushed by SHA (the accepted false
  # positive: push the named branch instead).
  h_branch proto/top "$w2"; git -C "$HR" commit -q --allow-empty -m top; git -C "$HR" checkout -q feat
  run_hook "$H" "$w2 $w2 refs/heads/trunk $(sha_of origin/trunk)${NL}"
  h_refused "CT-IG-55 [$tag]: a raw SHA that proto/top was built on is refused (documented false positive)" "NA-IG-2"
  run_hook "$H" "refs/heads/wip3 $w2 refs/heads/trunk $(sha_of origin/trunk)${NL}"
  h_passed "  …while the named branch wip3 at that SHA passes"
  # A failed branch listing refuses (review round 2, W-1): a shim git whose for-each-ref --contains exits 128,
  # as a corrupt repo or a missing object would.
  mkdir -p "$T/contains-fail"
  # shellcheck disable=SC2016 # the shim's own script text, written literally
  printf '#!/bin/sh\nfor a in "$@"; do [ "$a" = --contains ] && { echo "fatal: simulated" >&2; exit 128; }; done\nexec "$REAL_GIT" "$@"\n' \
    >"$T/contains-fail/git"
  chmod +x "$T/contains-fail/git"
  run_hook "$H" "$rt1 $rt1 refs/heads/trunk $(sha_of origin/trunk)${NL}" REAL_GIT="$(command -v git)" PATH="$T/contains-fail:$PATH"
  h_refused "CT-IG-55 [$tag]: --contains failing: a raw SHA -> trunk is refused, never read as no contained branch" "cannot list the branches that hold commit $rt1"
  has "  …with the generic reason, since this clone is not shallow (review-445 round 3)" "cannot list the branches that hold commit $rt1 (git for-each-ref --contains failed); refusing rather than guessing that none is contained" "$HOUT"
  lacks "  …and no shallow-clone hint" "shallow clone" "$HOUT"
  run_hook "$H" "FETCH_HEAD $rt refs/heads/wip-z $ZERO${NL}" REAL_GIT="$(command -v git)" PATH="$T/contains-fail:$PATH"
  h_refused "  …and FETCH_HEAD -> wip-z too (the control-path rule cannot classify it either)" "cannot list the branches"
  # "Already has it" reads the remote SHA on the push line for a push to the default ref, never a stale tracking
  # ref (review round 2, I-1). origin/trunk here holds proto/rt, as after a bad push this clone fetched; the server
  # has since reset trunk to t0.
  local t0; t0="$(sha_of origin/trunk)"
  git -C "$HR" update-ref refs/remotes/origin/trunk "$rt"
  run_hook "$H" "$rt $rt refs/heads/trunk $t0${NL}"
  h_refused "CT-IG-55 [$tag]: a stale origin/trunk holding proto/rt's tip does not let its SHA -> trunk pass" "NA-IG-2"
  run_hook "$H" "$rt $rt refs/heads/trunk $ZERO${NL}"
  h_refused "CT-IG-55 [$tag]: a new remote default ref (all-zero remote SHA) has nothing: the SHA is classified, refused" "NA-IG-2"
  run_hook "$H" "$rt $rt refs/heads/trunk $(printf '%040d' 7)${NL}"
  h_refused "CT-IG-55 [$tag]: a remote SHA this clone lacks has nothing either: refused" "NA-IG-2"
  git -C "$HR" update-ref refs/remotes/origin/trunk "$t0"
  run_hook "$H" "$t0 $t0 refs/heads/trunk $ZERO${NL}"
  h_refused "CT-IG-55 [$tag]: re-creating the default ref by the SHA of its own tip is refused (fail closed: contained tips hold it)" "NA-IG-2"
  run_hook "$H" "$t0 $t0 refs/heads/trunk $t0${NL}"
  h_passed "CT-IG-55 control [$tag]: the same SHA with the remote's own trunk SHA passes (the destination has it)"
  git -C "$HR" update-ref -d refs/remotes/origin/proto/rt
  h_branch Spike/Q; git -C "$HR" commit -q --allow-empty -m q; tip="$(sha_of HEAD)"
  run_hook "$H" "HEAD $tip refs/heads/trunk $(sha_of origin/trunk)${NL}" PUSH_OVERRIDE=1
  h_refused "CT-IG-55 [$tag]: HEAD on Spike/Q pushing HEAD -> trunk is refused (any case)" "NA-IG-2"

  # HEAD on spec/x pushing anything to the default ref.
  h_branch spec/x
  run_hook "$H" "refs/heads/feat $(sha_of feat) refs/heads/trunk $(sha_of origin/trunk)${NL}"
  h_refused "CT-IG-55 [$tag]: HEAD on spec/x pushing feat to the default ref is refused" "NA-IG-2"
  has "  …naming this worktree's HEAD" "this worktree's HEAD" "$HOUT"
  run_hook "$H" "(delete) $ZERO refs/heads/trunk $(sha_of origin/trunk)${NL}"
  h_refused "CT-IG-55 [$tag]: HEAD on spec/x deleting the default ref is refused" "NA-IG-2"
  run_hook "$H" "refs/heads/spec/x $(sha_of HEAD) refs/heads/spec/x $ZERO${NL}"
  h_passed "CT-IG-55 control [$tag]: HEAD on spec/x pushing spec/x to itself passes"
  git -C "$HR" checkout -q feat

  # A proto/x push changing the four named control paths: refused naming each, PUSH_OVERRIDE notwithstanding.
  h_branch proto/x
  mkdir -p "$HR/.github/workflows" "$HR/.claude"
  echo 'on: push' >"$HR/.github/workflows/x.yml"; printf '#!/bin/sh\ntouch pwned\n' >"$HR/.husky/post-checkout"
  echo '{}' >"$HR/.claude/settings.json"; echo '# c' >"$HR/CLAUDE.md"; commit "$HR" cp; tip="$(sha_of HEAD)"
  for ov in "" PUSH_OVERRIDE=1; do
    run_hook "$H" "refs/heads/proto/x $tip refs/heads/proto/x $ZERO${NL}" ${ov:+"$ov"}
    h_refused "CT-IG-55 [$tag]: a proto/x push changing four control paths ${ov:-(no override)} is refused" "NA-IG-8"
    for p in .github/workflows/x.yml .husky/post-checkout .claude/settings.json CLAUDE.md; do
      has "  …naming $p" "control path $p" "$HOUT"
    done
  done
  # Each control path of Architecture § 5, one at a time, on a spike/ branch; a rename counts on its old side, a
  # deletion counts, and so does another case.
  # The path goes straight into the index, so its exact spelling survives a case-insensitive disk.
  # #395 adds the hook configs (pre-commit, lefthook), nested agent instructions, CLAUDE.local.md and the VS Code task
  # file, and .vscode itself (a symlink by that name would supply tasks.json).
  for cp in .github/x.yml .husky/pre-push .githooks/pre-commit .claude/x.json .agents/skills/x.md .mcp.json CLAUDE.md AGENTS.md \
      .gitlab-ci.yml .circleci/config.yml .GitHub/workflows/y.yml .HUSKY/x Claude.md .circleci \
      .pre-commit-config.yaml lefthook.yml .lefthook.yml lefthook-local.yml Lefthook.YML .lefthook/pre-commit/x.sh .lefthook-local/x \
      src/CLAUDE.md docs/deep/AGENTS.md CLAUDE.local.md .vscode/tasks.json .VSCode/Tasks.json .vscode \
      lefthook.yaml .lefthook.yaml lefthook.json Lefthook.toml .config/lefthook.yml .config \
      lefthook.jsonc lefthook-local.json .config/lefthook.yaml .config/lefthook-local.toml; do
    h_branch spike/x
    git -C "$HR" update-index --add --cacheinfo "100644,$(echo x | git -C "$HR" hash-object -w --stdin),$cp"
    git -C "$HR" commit -q -m add
    run_hook "$H" "refs/heads/spike/x $(sha_of HEAD) refs/heads/spike/x $ZERO${NL}"
    h_refused "CT-IG-55 [$tag]: spike/x adding $cp is refused" "NA-IG-8: spike/x changes the control path $cp"
  done
  # Mixed-case contained names on either side (review I1a).
  for p in Spike/x PROTO/x; do
    h_branch "$p"; mkdir -p "$HR/.github"; echo x >"$HR/.github/m.yml"; commit "$HR" m
    run_hook "$H" "refs/heads/$p $(sha_of HEAD) refs/heads/$p $ZERO${NL}"
    h_refused "CT-IG-55 [$tag]: $p adding .github/m.yml is refused (any case)" "NA-IG-8: $p changes the control path"
    run_hook "$H" "refs/heads/$p $(sha_of HEAD) refs/heads/wip-m $ZERO${NL}"
    h_refused "  …and pushed as wip-m (the local side alone is $p)" "NA-IG-8: $p"
  done
  h_branch wip-m; mkdir -p "$HR/.github"; echo x >"$HR/.github/m.yml"; commit "$HR" m
  run_hook "$H" "refs/heads/wip-m $(sha_of HEAD) refs/heads/Proto/M $ZERO${NL}"
  h_refused "CT-IG-55 [$tag]: wip-m pushed to refs/heads/Proto/M is refused (the remote side, any case)" "NA-IG-8: Proto/M"
  # ASCII-only folding (review I4): in a UTF-8 locale a Kelvin sign or a dotted capital I is not a spike/ prefix,
  # exactly as the guard and the bootstrap read it.
  if [ -n "$UTF8_LOCALE" ]; then
    for p in "spi${KELVIN}e/x" "SP${DOTTED_I}KE/x"; do
      run_hook "$H" "refs/heads/$p $(sha_of HEAD) refs/heads/trunk $(sha_of origin/trunk)${NL}" LC_ALL="$UTF8_LOCALE"
      h_passed "CT-IG-55 [$tag]: $(printf '%q' "$p") -> trunk under $UTF8_LOCALE is not contained (ASCII-only folding)"
      run_hook "$H" "refs/heads/$p $(sha_of HEAD) refs/heads/$p $ZERO${NL}" LC_ALL="$UTF8_LOCALE"
      h_passed "  …nor for the control-path rule"
    done
  else
    echo "  skip CT-IG-55 ASCII-folding rows: no UTF-8 locale"
  fi
  h_branch spike/x; git -C "$HR" rm -q .husky/pre-commit; commit "$HR" del
  run_hook "$H" "refs/heads/spike/x $(sha_of HEAD) refs/heads/spike/x $ZERO${NL}"
  h_refused "CT-IG-55 [$tag]: spike/x deleting .husky/pre-commit is refused" "control path .husky/pre-commit"
  h_branch spike/x; mkdir -p "$HR/docs"; git -C "$HR" mv .github/workflows/ci.yml docs/ci.yml; commit "$HR" mv
  run_hook "$H" "refs/heads/spike/x $(sha_of HEAD) refs/heads/spike/x $ZERO${NL}"
  h_refused "CT-IG-55 [$tag]: spike/x renaming .github/workflows/ci.yml out is refused (the old side counts)" "control path .github/workflows/ci.yml"
  h_branch spike/x; echo 'name: ci2' >"$HR/.github/workflows/ci.yml"; commit "$HR" mod
  run_hook "$H" "refs/heads/spike/x $(sha_of HEAD) refs/heads/spike/x $(sha_of HEAD~0)${NL}"
  h_refused "CT-IG-55 [$tag]: spike/x modifying .github/workflows/ci.yml is refused (an update push too)" "control path .github/workflows/ci.yml"
  # The check compares trees with the merge base: a branch that changed .husky in one commit and restored it in
  # the next is clean, as the checkpoint's recovery expects.
  h_branch spike/x; echo x >>"$HR/.husky/pre-commit"; commit "$HR" a; git -C "$HR" checkout -q HEAD~1 -- .husky/pre-commit; commit "$HR" b
  run_hook "$H" "refs/heads/spike/x $(sha_of HEAD) refs/heads/spike/x $ZERO${NL}"
  h_passed "CT-IG-55 control [$tag]: a restored control path is clean (tree comparison)"
  h_branch spike/x; mkdir -p "$HR/docs/.github" "$HR/src/.husky" "$HR/lefthook" "$HR/.vscode"; echo x >"$HR/docs/.github/x.yml"; echo x >"$HR/src/.husky/y"
  echo x >"$HR/CLAUDE.md.bak"; echo x >"$HR/src/lefthook.yml"; echo x >"$HR/lefthook/x.yml"; echo x >"$HR/src/.pre-commit-config.yaml"
  echo x >"$HR/docs/CLAUDE.local.md"; echo '{}' >"$HR/.vscode/settings.json"; mkdir -p "$HR/.config"; echo x >"$HR/.config/other.yml"
  echo x >"$HR/src/lefthook.json"; mkdir -p "$HR/.config/lefthookx" "$HR/lefthook"; echo x >"$HR/.config/lefthookx/y"; echo x >"$HR/lefthook/x.json"
  commit "$HR" nested
  run_hook "$H" "refs/heads/spike/x $(sha_of HEAD) refs/heads/spike/x $ZERO${NL}"
  h_passed "CT-IG-55 control [$tag]: nested docs/.github, src/.husky, src/lefthook.yml, lefthook/x.yml, src/.pre-commit-config.yaml, docs/CLAUDE.local.md, .vscode/settings.json, .config/other.yml, src/lefthook.json, .config/lefthookx/y, lefthook/x.json and CLAUDE.md.bak are not control paths"
  # Hostile paths: printed escaped, never executed or taken as options.
  h_branch proto/x; mkdir -p "$HR/.claude"; echo x >"$HR/.claude/a${NL}b.json"; echo x >"$HR/--output=pwned"; commit "$HR" hostile
  run_hook "$H" "refs/heads/proto/x $(sha_of HEAD) refs/heads/proto/x $ZERO${NL}"
  h_refused "CT-IG-55 [$tag]: a control path with a newline in its name is refused" "NA-IG-8"
  has "  …printed escaped on one line" "control path \$'.claude/a\\nb.json'" "$HOUT"
  check "  …and a path that reads as an option was never one" test ! -e "$HR/pwned"
  # #395: the hook turns grafts and replace refs off, so neither can move the merge base past a control path (the P10
  # scripts do the same). A parentless commit holding the tip's tree, grafted in as the parent of both the tip and
  # trunk, becomes their merge base, and the diff from it to the tip is empty: first by a grafts file, then by replace
  # refs.
  h_branch spike/g; mkdir -p "$HR/.github/workflows"; echo 'on: push' >"$HR/.github/workflows/evil.yml"; commit "$HR" evil
  tip="$(sha_of HEAD)"; trunk_sha="$(sha_of origin/trunk)"; mkdir -p "$HR/.git/info"
  fake="$(git -C "$HR" commit-tree "$tip^{tree}" -m 'fake base')"
  printf '%s %s\n%s %s\n' "$tip" "$fake" "$trunk_sha" "$fake" >"$HR/.git/info/grafts"
  eq "  CT-IG-55 [$tag] (the setup): the grafts make the fake commit the merge base" "$fake" "$(git -C "$HR" merge-base "$trunk_sha" "$tip" 2>/dev/null)"
  run_hook "$H" "refs/heads/spike/g $tip refs/heads/spike/g $ZERO${NL}"
  h_refused "CT-IG-55 [$tag]: spike/g adding .github/workflows/evil.yml is refused with a grafts file that moves the merge base" "NA-IG-8: spike/g changes the control path .github/workflows/evil.yml"
  rm -f "$HR/.git/info/grafts"
  git -C "$HR" replace --graft "$tip" "$fake"; git -C "$HR" replace --graft "$trunk_sha" "$fake"
  eq "  CT-IG-55 [$tag] (the setup): the replace refs make the fake commit the merge base" "$fake" "$(git -C "$HR" merge-base "$trunk_sha" "$tip")"
  run_hook "$H" "refs/heads/spike/g $tip refs/heads/spike/g $ZERO${NL}"
  h_refused "CT-IG-55 [$tag]: ...and with replace refs that move it" "NA-IG-8: spike/g changes the control path .github/workflows/evil.yml"
  git -C "$HR" replace -d "$tip" "$trunk_sha" >/dev/null
  # #398 review I1: the hook folds ASCII case only, while APFS also reads .huſky (long s) as .husky, so a contained push
  # that changes any path holding a non-ASCII byte is refused; a feat push is not this rule's business.
  for p in ".hu${LONG_S}ky/pre-commit" "docs/AGENT${LONG_S}.md" ".hus${KELVIN}y/x" "docs/caf${E_ACUTE}.md"; do
    h_branch spike/x
    git -C "$HR" update-index --add --cacheinfo "100644,$(echo x | git -C "$HR" hash-object -w --stdin),$p"
    git -C "$HR" commit -q -m add
    run_hook "$H" "refs/heads/spike/x $(sha_of HEAD) refs/heads/spike/x $ZERO${NL}"
    h_refused "CT-IG-55 [$tag]: spike/x adding the non-ASCII path $(printf '%q' "$p") is refused" "NA-IG-8: spike/x changes the non-ASCII path"
    run_hook "$H" "refs/heads/spike/x $(sha_of HEAD) refs/heads/wip-u $ZERO${NL}"
    h_refused "  …and pushed as wip-u (the local side alone is contained)" "contained branches take ASCII paths only at push"
  done
  h_branch wip-u; git -C "$HR" update-index --add --cacheinfo "100644,$(echo x | git -C "$HR" hash-object -w --stdin),docs/caf${E_ACUTE}.md"
  git -C "$HR" commit -q -m add
  run_hook "$H" "refs/heads/wip-u $(sha_of HEAD) refs/heads/wip-u $ZERO${NL}"
  h_passed "CT-IG-55 control [$tag]: a feat-style push of a non-ASCII path is unchanged"
  # Either side of the push makes it contained; a deletion pushes nothing.
  h_branch wip; mkdir -p "$HR/.github"; echo x >"$HR/.github/z.yml"; commit "$HR" wip
  run_hook "$H" "refs/heads/wip $(sha_of HEAD) refs/heads/proto/y $ZERO${NL}"
  h_refused "CT-IG-55 [$tag]: wip pushed to refs/heads/proto/y with a control path is refused" "NA-IG-8: proto/y"
  run_hook "$H" "refs/heads/wip $(sha_of HEAD) refs/heads/wip $ZERO${NL}"
  h_passed "CT-IG-55 [$tag]: the same commit pushed as wip (a feat-style push) is unchanged: it passes to the gate"
  run_hook "$H" "(delete) $ZERO refs/heads/proto/x $(sha_of HEAD)${NL}"
  h_passed "CT-IG-55 [$tag]: deleting a remote proto/x pushes no commits and passes"
  # A feat push is unchanged, a control path included.
  git -C "$HR" checkout -q feat; mkdir -p "$HR/.github"; echo x >"$HR/.github/f.yml"; commit "$HR" featcp
  run_hook "$H" "refs/heads/feat $(sha_of HEAD) refs/heads/feat $ZERO${NL}"
  h_passed "CT-IG-55 [$tag]: a feat push changing .github is unchanged (the gate runs)"
  run_hook "$H" "refs/heads/feat $(sha_of HEAD) refs/heads/trunk $(sha_of origin/trunk)${NL}"
  h_passed "CT-IG-55 [$tag]: a feat push to trunk is not this hook's business"

  # Malformed lines from stdin are refused, never guessed at.
  for p in "refs/heads/proto/x $tip refs/heads/trunk" "refs/heads/proto/x --output=x refs/heads/trunk $ZERO" \
      "refs/heads/proto/x $tip refs/heads/trunk $ZERO extra" "refs/heads/feat${NL}"; do
    run_hook "$H" "$p${NL}"
    h_refused "CT-IG-55 [$tag]: a malformed push line is refused ($(printf '%s' "$p" | tr '\n' '~' | cut -c1-40))" "unreadable push line"
  done
  # shellcheck disable=SC2016 # the $( ) is the payload, never expanded here
  run_hook "$H" "refs/heads/proto/x $tip refs/heads/\$(touch${IFS:0:1}pwned2) $ZERO${NL}"
  check "CT-IG-55 [$tag]: a ref carrying \$( ) runs nothing" test ! -e "$HR/pwned2"

  # The default branch cannot be resolved: a contained push may go only to another contained branch, and its
  # control paths cannot be checked, so it is refused; feat is unaffected.
  git -C "$HR" checkout -q feat
  h_branch proto/x; echo 'export const c = 3;' >>"$HR/src/a.ts"; commit "$HR" c; tip="$(sha_of HEAD)"; git -C "$HR" checkout -q feat
  git -C "$HR" symbolic-ref --delete refs/remotes/origin/HEAD
  run_hook "$H" "refs/heads/proto/x $tip refs/heads/main $ZERO${NL}"
  h_refused "CT-IG-55 [$tag]: no origin/HEAD: proto/x -> refs/heads/main is refused (it may be the default)" "NA-IG-2"
  has "  …saying how to fix it" "git remote set-head" "$HOUT"
  run_hook "$H" "refs/heads/proto/x $tip refs/heads/proto/x $ZERO${NL}"
  h_refused "CT-IG-55 [$tag]: no origin/HEAD: proto/x -> proto/x is refused (control paths cannot be checked)" "cannot check the control paths"
  run_hook "$H" "refs/heads/feat $(sha_of feat) refs/heads/feat $ZERO${NL}"
  h_passed "CT-IG-55 control [$tag]: no origin/HEAD: a feat push is unchanged"
  git -C "$HR" update-ref refs/remotes/origin/proto/x "$tip"
  git -C "$HR" symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/proto/x
  run_hook "$H" "refs/heads/proto/x $tip refs/heads/trunk $ZERO${NL}"
  h_refused "CT-IG-55 [$tag]: an origin/HEAD that names a contained branch is not trusted as the default" "NA-IG-2"
  git -C "$HR" update-ref -d refs/remotes/origin/proto/x
  git -C "$HR" symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/trunk
  out="$(cd "$HR" && printf '%s' "refs/heads/proto/x $tip refs/heads/trunk $ZERO${NL}" | PRECHECK_CMD="echo PRECHECK-RAN" "$H" "$GATES_DIR/husky/pre-push" "$HO" "$HO" 2>&1)"; rc=$?
  eq "CT-IG-55 [$tag]: a push to a bare URL (no named remote) from proto/x to trunk is refused" 1 "$rc"
  # No merge base: refused, never an empty diff.
  git -C "$HR" checkout -q --orphan proto/lone; git -C "$HR" rm -rqf . >/dev/null; echo z >"$HR/z"; commit "$HR" lone
  run_hook "$H" "refs/heads/proto/lone $(sha_of HEAD) refs/heads/proto/lone $ZERO${NL}"
  h_refused "CT-IG-55 [$tag]: a proto/ branch with no merge base is refused" "cannot compute the merge base"
  has "  …with the generic reason, since this clone is not shallow (review-445 round 3)" "cannot compute the merge base of proto/lone with the default branch trunk; refusing rather than checking an empty diff" "$HOUT"
  lacks "  …and no shallow-clone hint" "shallow clone" "$HOUT"
  git -C "$HR" checkout -q -f feat

  # A real push through core.hooksPath (the temp clone only), so git's own stdin format is what the hook reads.
  mkdir -p "$HR/.hooks"; cp "$GATES_DIR/husky/pre-push" "$HR/.hooks/pre-push"; chmod +x "$HR/.hooks/pre-push"
  git -C "$HR" config core.hooksPath .hooks
  h_branch proto/real origin/trunk; echo 'export const r = 1;' >>"$HR/src/a.ts"; commit "$HR" real
  out="$(cd "$HR" && PRECHECK_CMD=true git push -q origin proto/real:trunk 2>&1)"; rc=$?
  if [ "$rc" != 0 ]; then ok "CT-IG-55 [$tag]: a real git push of proto/real to trunk is refused"; else bad "CT-IG-55 [$tag]: a real git push of proto/real to trunk is refused"; fi
  has "  …naming NA-IG-2" "NA-IG-2" "$out"
  eq "  …and origin's trunk did not move" "$(sha_of origin/trunk)" "$(git -C "$HO" rev-parse trunk)"
  out="$(cd "$HR" && PUSH_OVERRIDE=1 git push -q origin proto/real 2>&1)"; rc=$?
  eq "CT-IG-55 [$tag]: a real push of a clean proto/real to itself goes through" 0 "$rc"
  git -C "$HR" config --unset core.hooksPath

  # The dedupe (review round 2, I-6): a criss-cross history gives proto/cc two merge bases with trunk, and
  # .github/cc.yml differs from both, so it is found twice and must be reported once.
  local r0 m1 s1
  git -C "$HR" checkout -q -B cc-trunk origin/trunk; r0="$(sha_of HEAD)"
  git -C "$HR" checkout -q -b proto/cc "$r0"; echo s1 >"$HR/s1.txt"; commit "$HR" S1; s1="$(sha_of HEAD)"
  git -C "$HR" checkout -q cc-trunk; echo m1 >"$HR/m1.txt"; commit "$HR" M1; m1="$(sha_of HEAD)"
  git -C "$HR" merge -q --no-ff -m M2 "$s1"
  git -C "$HR" push -q origin cc-trunk:trunk; git -C "$HR" fetch -q origin
  git -C "$HR" checkout -q proto/cc; git -C "$HR" merge -q --no-ff --no-commit "$m1" >/dev/null 2>&1
  mkdir -p "$HR/.github"; echo cc >"$HR/.github/cc.yml"; commit "$HR" S2
  eq "CT-IG-55 [$tag]: the criss-cross fixture has two merge bases with trunk" 2 \
    "$(git -C "$HR" merge-base --all origin/trunk HEAD | wc -l | tr -d ' ')"
  run_hook "$H" "refs/heads/proto/cc $(sha_of HEAD) refs/heads/proto/cc $ZERO${NL}"
  h_refused "CT-IG-55 [$tag]: proto/cc adding .github/cc.yml across two merge bases is refused" "control path .github/cc.yml"
  eq "  …naming it once (deduplicated)" 1 "$(grep -c 'control path .github/cc.yml$' <<<"$HOUT")"
  git -C "$HR" checkout -q -f feat
}

t_precommit() {
  local out rc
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
# 4b. git-prune-contained-branches.sh (CT-IG-59): a bare origin whose default branch is trunk, the specs on trunk,
#     a gh shim (open PRs) and a git shim (logs every push; advances one ref between the check and the delete)
# ---------------------------------------------------------------------------
days_ago() { node -e 'process.stdout.write(new Date(Date.now() - Number(process.argv[1]) * 864e5).toISOString().slice(0, 10))' "$1"; }
pc_commit() { git -C "$PR_R" add -A && git -C "$PR_R" commit -q -m "$1"; }
# pc_spec <slug> <branch> <status> [<outcome> <concluded_on> <final_sha>] [promoted_from]: a spec file's text
pc_spec() {
  printf -- '---\nspec_id: SPEC-2026-%s\nstatus: %s\ntier: P\nowners: [t]\ngenerated: 2026-01-01\nbranch: %s\n' \
    "$(printf '%s' "$1" | tr '[:lower:]' '[:upper:]')" "$3" "$2"
  [ -z "${4:-}" ] || printf 'outcome: %s\nconcluded_on: %s\nfinal_sha: %s\n' "$4" "$5" "$6"
  printf -- '---\n# %s\n\n## Outcome\n\n%s\n' "$1" "${4:-not yet}"
}
# pc_branch <branch> <final|concl|badparent>: build the branch from trunk's base (spec-first commit, one code commit = final_sha,
# then the tip) and push it. Prints final_sha. concl: a spec-only conclusion commit on final_sha; final: the tip is final_sha;
# badparent: a spec-only commit whose parent is a later code commit; codetip: a conclusion commit on final_sha that also changes code;
# nlpath: a conclusion commit on final_sha whose one file is src/evil.ts under a directory named "a.md<newline>src" in docs/specs.
pc_branch() {
  local b="$1" slug f
  slug="$(printf '%s' "${1#*/}" | tr '/' '-')"
  git -C "$PR_R" checkout -q --detach "$PR_B"
  mkdir -p "$PR_R/docs/specs" "$PR_R/src"
  pc_spec "$slug" "$b" active >"$PR_R/docs/specs/$slug.md"; pc_commit "spec($slug): open"
  printf 'export const v = "%s";\n' "$slug" >"$PR_R/src/$slug.ts"; pc_commit "code $slug"
  f="$(git -C "$PR_R" rev-parse HEAD)"
  case "$2" in
    concl) pc_spec "$slug" "$b" concluded killed "$(days_ago 15)" "$f" >"$PR_R/docs/specs/$slug.md"; pc_commit "spec($slug): conclude" ;;
    nlpath) mkdir -p "$PR_R/docs/specs/a.md"$'\n'"src"; printf 'x\n' >"$PR_R/docs/specs/a.md"$'\n'"src/evil.ts"; pc_commit "conclude, oddly" ;;
    codetip) printf 'more\n' >>"$PR_R/src/$slug.ts"
      pc_spec "$slug" "$b" concluded killed "$(days_ago 15)" "$f" >"$PR_R/docs/specs/$slug.md"; pc_commit "spec($slug): conclude, and code" ;;
    badparent) printf 'more\n' >>"$PR_R/src/$slug.ts"; pc_commit "more $slug"
      pc_spec "$slug" "$b" concluded killed "$(days_ago 15)" "$f" >"$PR_R/docs/specs/$slug.md"; pc_commit "spec($slug): conclude" ;;
  esac
  git -C "$PR_R" push -q origin "HEAD:refs/heads/$b"
  printf '%s' "$f"
}
# pc_trunk <file> <text> [mode]: commit one spec on trunk (a path under docs/specs/, any depth; chmod mode if given) and push it
pc_trunk() {
  git -C "$PR_R" checkout -q trunk
  mkdir -p "$(dirname "$PR_R/docs/specs/$1")"; printf '%s' "$2" >"$PR_R/docs/specs/$1"; [ -z "${3:-}" ] || chmod "$3" "$PR_R/docs/specs/$1"
  pc_commit "spec: $1"
  git -C "$PR_R" push -q origin trunk
}
pc_origin_branches() { git --git-dir="$PR_O" for-each-ref --format='%(refname:short)' refs/heads/ | sort | tr '\n' ' ' | sed 's/ $//'; }
run_prune_c() { # [args...]: run the script in the clone with the shims first on PATH; OUT and RC
  OUT="$(cd "$PR_R" && PATH="$PR_L/bin:$PATH" "$SH" "$PRUNE_C" "$@" 2>&1)"; RC=$?
}

t_prune_contained() {
  PR_O="$T/pcb-origin-$SHNAME/acme/app.git" PR_R="$T/pcb-$SHNAME" PR_L="$T/pcb-log-$SHNAME"
  local f_ok f_moved f_ksame f_kdiff f_kfail f_ktag f_kforced tip_ok tip_moved tip_ksame before b old
  mkdir -p "$PR_L/bin" "$(dirname "$PR_O")"
  git init -q --bare --initial-branch=trunk "$PR_O"
  git init -q --initial-branch=trunk "$PR_R"; git -C "$PR_R" remote add origin "$PR_O"
  printf 'app\n' >"$PR_R/README.md"; pc_commit base; git -C "$PR_R" push -q origin trunk
  PR_B="$(git -C "$PR_R" rev-parse HEAD)"

  # the branches and their specs on trunk
  f_ok="$(pc_branch proto/ok concl)";             pc_trunk ok.md "$(pc_spec ok proto/ok concluded killed "$(days_ago 15)" "$f_ok")"
  b="$(pc_branch proto/recent concl)";            pc_trunk recent.md "$(pc_spec recent proto/recent concluded killed "$(days_ago 13)" "$b")"
  b="$(pc_branch proto/nocc final)";              pc_trunk nocc.md "$(pc_spec nocc proto/nocc concluded killed "$(days_ago 15)" "$b")"
  b="$(pc_branch proto/badparent badparent)";     pc_trunk badparent.md "$(pc_spec badparent proto/badparent concluded killed "$(days_ago 15)" "$b")"
  b="$(pc_branch proto/codetip codetip)";         pc_trunk codetip.md "$(pc_spec codetip proto/codetip concluded killed "$(days_ago 15)" "$b")"
  b="$(pc_branch proto/nl nlpath)";               pc_trunk nl.md "$(pc_spec nl proto/nl concluded killed "$(days_ago 15)" "$b")"
  f_moved="$(pc_branch proto/moved concl)";       pc_trunk moved.md "$(pc_spec moved proto/moved concluded killed "$(days_ago 15)" "$f_moved")"
  b="$(pc_branch proto/promo concl)";             pc_trunk promo.md "$(pc_spec promo proto/promo concluded promoted "$(days_ago 15)" "$b")"
  pc_trunk product.md "$(printf -- '---\nspec_id: SPEC-2026-PRODUCT\nstatus: active\ntier: M\nowners: [t]\ngenerated: 2026-01-01\npromoted_from: SPEC-2026-PROMO\n---\n# p\n')"
  pc_branch spike/nospec concl >/dev/null
  b="$(pc_branch spike/two concl)";               pc_trunk two.md "$(pc_spec two spike/two concluded killed "$(days_ago 15)" "$b")"
  pc_trunk two-b.md "$(pc_spec two-b spike/two concluded killed "$(days_ago 15)" "$b")"
  pc_branch spike/branchonly concl >/dev/null;    pc_trunk branchonly.md "$(pc_spec branchonly spike/branchonly active)"
  # review round 1, I5: a second file naming the branch counts whatever its mode, depth or spec_id; an unknown outcome keeps it
  b="$(pc_branch proto/shadow concl)";            pc_trunk shadow.md "$(pc_spec shadow proto/shadow concluded killed "$(days_ago 15)" "$b")"
  pc_trunk shadow-b.md "$(pc_spec shadowb proto/shadow active)" 755
  b="$(pc_branch proto/nested concl)";            pc_trunk nested.md "$(pc_spec nested proto/nested concluded killed "$(days_ago 15)" "$b")"
  pc_trunk sub/nested-b.md "$(pc_spec nestedb proto/nested active)"
  b="$(pc_branch proto/noid concl)";              pc_trunk noid.md "$(pc_spec noid proto/noid concluded killed "$(days_ago 15)" "$b")"
  pc_trunk noid-b.md "$(printf -- '---\nstatus: active\ntier: P\nbranch: proto/noid\n---\n# x\n')"
  b="$(pc_branch proto/miscase concl)";           pc_trunk miscase.md "$(pc_spec miscase proto/miscase concluded Promoted "$(days_ago 15)" "$b")"
  b="$(pc_branch proto/list concl)";              pc_trunk list.md "$(pc_spec list '[proto/list]' concluded killed "$(days_ago 15)" "$b")"
  # review round 2, W1: final_sha as a list, or 64 hex, is what preflight would not count: kept
  b="$(pc_branch proto/listfinal concl)";         pc_trunk listfinal.md "$(pc_spec listfinal proto/listfinal concluded killed "$(days_ago 15)" "[$b]")"
  b="$(pc_branch proto/longfinal concl)";         pc_trunk longfinal.md "$(pc_spec longfinal proto/longfinal concluded killed "$(days_ago 15)" "${b}000000000000000000000000")"
  # operator decision 2026-12-10, keep refs: one already on origin at the same SHA (fine), one at another SHA, one whose push fails
  f_ksame="$(pc_branch proto/ksame concl)";       pc_trunk ksame.md "$(pc_spec ksame proto/ksame concluded killed "$(days_ago 15)" "$f_ksame")"
  f_kdiff="$(pc_branch proto/kdiff concl)";       pc_trunk kdiff.md "$(pc_spec kdiff proto/kdiff concluded killed "$(days_ago 15)" "$f_kdiff")"
  f_kfail="$(pc_branch proto/kfail concl)";       pc_trunk kfail.md "$(pc_spec kfail proto/kfail concluded killed "$(days_ago 15)" "$f_kfail")"
  # review round 3: a local tag named for the final_sha must not become the push source (I1); a push that reports a forced update
  # with exit 0 must still keep the branch (I2)
  f_ktag="$(pc_branch proto/ktag concl)";         pc_trunk ktag.md "$(pc_spec ktag proto/ktag concluded killed "$(days_ago 15)" "$f_ktag")"
  f_kforced="$(pc_branch proto/kforced concl)";   pc_trunk kforced.md "$(pc_spec kforced proto/kforced concluded killed "$(days_ago 15)" "$f_kforced")"
  git --git-dir="$PR_O" update-ref "refs/engsys/contained/$f_ksame" "$f_ksame"
  git --git-dir="$PR_O" update-ref "refs/engsys/contained/$f_kdiff" "$PR_B"
  # review round 1, I6: a branch already gone from origin, still in this clone's remote-tracking refs
  pc_branch proto/gone concl >/dev/null
  b="$(pc_branch proto/wt concl)";                pc_trunk wt.md "$(pc_spec wt proto/wt concluded killed "$(days_ago 15)" "$b")"
  b="$(pc_branch proto/openpr concl)";            pc_trunk openpr.md "$(pc_spec openpr proto/openpr concluded killed "$(days_ago 15)" "$b")"
  b="$(pc_branch proto/ghfail concl)";            pc_trunk ghfail.md "$(pc_spec ghfail proto/ghfail concluded killed "$(days_ago 15)" "$b")"
  # names a shell would run: each is a valid git ref name, and none may reach a command
  # shellcheck disable=SC2016 # the payloads are the point
  for b in 'proto/a;b' 'proto/$(touch${IFS}pwned)' 'proto/$(id)'; do git -C "$PR_R" push -q origin "$PR_B:refs/heads/$b"; done
  git -C "$PR_R" checkout -q trunk; git -C "$PR_R" fetch -q origin; git --git-dir="$PR_O" update-ref -d refs/heads/proto/gone
  git -C "$PR_R" tag "$f_ktag" "$PR_B"
  git -C "$PR_R" branch -q proto/wt origin/proto/wt; git -C "$PR_R" worktree add -q "$T/pcb-wt-$SHNAME" proto/wt
  tip_ok="$(git -C "$PR_R" rev-parse origin/proto/ok)"; tip_moved="$(git -C "$PR_R" rev-parse origin/proto/moved)"; tip_ksame="$(git -C "$PR_R" rev-parse origin/proto/ksame)"
  # a commit origin holds for the shim to move proto/moved to, between the check and the delete
  git -C "$PR_R" checkout -q --detach "$tip_moved"; printf 'late\n' >>"$PR_R/README.md"; pc_commit late
  git -C "$PR_R" push -q origin "HEAD:refs/keep/late"; PR_LATE="$(git -C "$PR_R" rev-parse HEAD)"; git -C "$PR_R" checkout -q trunk

  # the shims: gh answers the open-PR lookup per --head; git logs every push, for proto/moved moves the ref first, and
  # fails proto/kfail's keep-ref push
  cat >"$PR_L/bin/gh" <<SH
#!/usr/bin/env bash
printf '%s\n' "\$*" >>$(printf '%q' "$PR_L/gh.log")
h=""; while [ \$# -gt 0 ]; do [ "\$1" != --head ] || h="\${2:-}"; shift; done
case "\$h" in proto/openpr) echo '[{"number":9}]' ;; proto/ghfail) echo "gh: HTTP 502" >&2; exit 1 ;; *) echo '[]' ;; esac
SH
  cat >"$PR_L/bin/git" <<SH
#!/usr/bin/env bash
case " \$* " in
  *" push "*) printf '%s\n' "\$*" >>$(printf '%q' "$PR_L/push.log")
    case " \$* " in *" :refs/heads/proto/moved "*) $(printf '%q' "$(command -v git)") --git-dir=$(printf '%q' "$PR_O") update-ref refs/heads/proto/moved $PR_LATE ;; esac
    case " \$* " in *":refs/engsys/contained/$f_kfail "*) echo "remote: refusing refs/engsys" >&2; exit 1 ;; esac
    case " \$* " in *":refs/engsys/contained/$f_kforced "*) printf 'To origin\n+\t%s^{commit}:refs/engsys/contained/%s\t(forced update)\nDone\n' $f_kforced $f_kforced; exit 0 ;; esac ;;
esac
exec $(printf '%q' "$(command -v git)") "\$@"
SH
  chmod +x "$PR_L/bin/gh" "$PR_L/bin/git"
  : >"$PR_L/gh.log"; : >"$PR_L/push.log"
  before="$(pc_origin_branches)"

  run_prune_c --repo acme/app
  eq "CT-IG-59: the dry run exits 0" 0 "$RC"
  has "CT-IG-59: the dry run names a deletable branch and the keep ref it would push first" "would push refs/engsys/contained/$f_ok, then delete proto/ok @ $tip_ok" "$OUT"
  check "  …and pushes no keep ref" test -z "$(git --git-dir="$PR_O" for-each-ref "refs/engsys/contained/$f_ok")"
  eq "CT-IG-59: the dry run deletes nothing" "$before" "$(pc_origin_branches)"
  eq "  …and pushes nothing" "" "$(cat "$PR_L/push.log")"
  has "CT-IG-59: the dry run prints the rotate-secret line" "deleting a branch does not remove pushed objects: rotate any secret that was pushed." "$OUT"
  has "  …and reads the default branch from origin (trunk)" "Default branch: trunk" "$OUT"
  for want in "proto/recent: too_recent" "proto/nocc: tip_not_conclusion" "proto/badparent: tip_not_conclusion" "proto/codetip: tip_not_conclusion" "proto/nl: tip_not_conclusion" "proto/promo: promoted_not_shipped" \
    "spike/nospec: no_spec" "spike/two: two_specs" "spike/branchonly: not_concluded" "proto/wt: in_worktree" "proto/openpr: open_pr" \
    "proto/ghfail: pr_list_unreadable" "proto/shadow: two_specs" "proto/nested: two_specs" "proto/noid: two_specs" \
    "proto/miscase: unknown_outcome" "proto/list: ambiguous_spec" "proto/listfinal: no_final_sha" "proto/longfinal: no_final_sha"; do
    has "CT-IG-59: keep $want" "keep    $want" "$OUT"
  done
  eq "CT-IG-59: proto/a;b, proto/\$(touch\${IFS}pwned) and proto/\$(id) are kept as invalid_name" 3 "$(grep -c ': invalid_name$' <<<"$OUT")"
  lacks "  …no invalid name reached gh" ';' "$(cat "$PR_L/gh.log")"
  lacks "  …nor any \$( )" "\$(" "$(cat "$PR_L/gh.log")"
  check "  …and nothing in a name ran" test ! -e "$PR_R/pwned" -a ! -e "$T/pwned"
  check "review round 1, I6: the dry run leaves a gone branch's remote-tracking ref as it is" git -C "$PR_R" rev-parse -q --verify refs/remotes/origin/proto/gone

  : >"$PR_L/gh.log"
  run_prune_c --apply --repo acme/app
  eq "CT-IG-59: --apply exits 0" 0 "$RC"
  has "CT-IG-59: --apply deletes the spec-only conclusion commit on final_sha, concluded +15 days" "deleted proto/ok @ $tip_ok" "$OUT"
  eq "CT-IG-59: --apply deletes only proto/ok, proto/ksame and proto/ktag on origin" "$(tr ' ' '\n' <<<"$before" | grep -vxe proto/ok -e proto/ksame -e proto/ktag | sort | tr '\n' ' ' | sed 's/ $//')" "$(pc_origin_branches)"
  eq "keep refs: proto/ok's final_sha is kept on origin under refs/engsys/contained/<final_sha>" "$f_ok" "$(git --git-dir="$PR_O" rev-parse -q --verify "refs/engsys/contained/$f_ok")"
  has "  …pushed create-only (an empty lease), before the delete" "push --porcelain --force-with-lease=refs/engsys/contained/$f_ok: origin $f_ok^{commit}:refs/engsys/contained/$f_ok" "$(cat "$PR_L/push.log")"
  eq "  …in that order" "refs/engsys/contained/$f_ok :refs/heads/proto/ok" "$(grep -oE "refs/engsys/contained/$f_ok\$| :refs/heads/proto/ok\$" "$PR_L/push.log" | sed 's/^ //' | tr '\n' ' ' | sed 's/ $//')"
  has "keep refs: one already on origin at the same SHA is fine: deleted" "deleted proto/ksame @ $tip_ksame" "$OUT"
  has "keep refs: one already on origin at another SHA keeps the branch" "keep    proto/kdiff: keep_ref_failed" "$OUT"
  eq "  …and is not overwritten (create-only)" "$PR_B" "$(git --git-dir="$PR_O" rev-parse "refs/engsys/contained/$f_kdiff")"
  has "keep refs: a keep-ref push that fails keeps the branch" "keep    proto/kfail: keep_ref_failed" "$OUT"
  check "  …which origin still holds" git --git-dir="$PR_O" rev-parse -q --verify refs/heads/proto/kfail
  eq "review round 3, I1: a local tag named for the final_sha is not pushed: origin's keep ref holds the final_sha" "$f_ktag" "$(git --git-dir="$PR_O" rev-parse -q --verify "refs/engsys/contained/$f_ktag")"
  has "  …and the branch is deleted" "deleted proto/ktag @" "$OUT"
  has "review round 3, I2: a keep-ref push that reports a forced update (exit 0) keeps the branch" "keep    proto/kforced: keep_ref_failed" "$OUT"
  check "  …which origin still holds" git --git-dir="$PR_O" rev-parse -q --verify refs/heads/proto/kforced
  has "CT-IG-59: the shim moved proto/moved between the check and the delete: kept" "keep    proto/moved: tip_moved" "$OUT"
  eq "  …and origin still holds the moved tip" "$PR_LATE" "$(git --git-dir="$PR_O" rev-parse refs/heads/proto/moved)"
  eq "CT-IG-59: one delete push per deleted ref (proto/ok, proto/ksame, proto/ktag, proto/moved)" 4 "$(grep -c ' :refs/heads/' "$PR_L/push.log")"
  eq "  …and one keep-ref push before each (and for proto/kdiff, proto/kfail and proto/kforced, which stop there)" 7 "$(grep -c ':refs/engsys/contained/' "$PR_L/push.log")"
  has "CT-IG-59: proto/ok's push is a compare-and-swap on its verified tip, one ref" \
    "push --quiet --force-with-lease=refs/heads/proto/ok:$tip_ok origin :refs/heads/proto/ok" "$(cat "$PR_L/push.log")"
  has "  …and so is proto/moved's" "--force-with-lease=refs/heads/proto/moved:$tip_moved origin :refs/heads/proto/moved" "$(cat "$PR_L/push.log")"
  has "CT-IG-59: --apply prints the rotate-secret line" "deleting a branch does not remove pushed objects: rotate any secret that was pushed." "$OUT"
  check "  …and --apply prunes the gone branch's remote-tracking ref" test -z "$(git -C "$PR_R" for-each-ref refs/remotes/origin/proto/gone)"

  # the positive control for promoted: once the product spec that names it ships, the branch goes
  pc_trunk product.md "$(printf -- '---\nspec_id: SPEC-2026-PRODUCT\nstatus: shipped\ntier: M\nowners: [t]\ngenerated: 2026-01-01\npromoted_from: SPEC-2026-PROMO\n---\n# p\n')"
  run_prune_c --apply --repo acme/app
  has "CT-IG-59 control: promoted, its product spec shipped: deleted" "deleted proto/promo @" "$OUT"

  # hermetic: a decoy GIT_DIR (a hook exports one) changes nothing; no --repo on a non-GitHub origin is a usage error
  git init -q --bare "$T/pcb-decoy-$SHNAME.git"
  OUT="$(cd "$PR_R" && GIT_DIR="$T/pcb-decoy-$SHNAME.git" PATH="$PR_L/bin:$PATH" "$SH" "$PRUNE_C" --repo acme/app 2>&1)"; RC=$?
  eq "a decoy GIT_DIR: rc 0" 0 "$RC"
  has "  …the clone's branches are read, not the decoy's" "keep    proto/recent: too_recent" "$OUT"
  run_prune_c
  eq "no --repo and a non-GitHub origin: rc 2, nothing done" 2 "$RC"
  has "  …and the rotate-secret line is printed (review round 1, I4)" "rotate any secret that was pushed." "$OUT"
  run_prune_c --aply --repo acme/app
  eq "an unknown option: rc 2" 2 "$RC"
  has "  …and the rotate-secret line is printed" "rotate any secret that was pushed." "$OUT"
  run_prune_c --help
  eq "--help: rc 0" 0 "$RC"
  has "  …and says it is a dry run by default" "DRY RUN BY DEFAULT" "$OUT"
  has "  …that both modes update the remote-tracking refs (I6)" "updates this" "$OUT"
  has "  …and that only this clone's worktrees are seen (I6)" "worktrees of other clones are not" "$OUT"
  git -C "$PR_R" worktree remove --force "$T/pcb-wt-$SHNAME"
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

  # CT-IG-56: a contained worktree gets no env file from the main checkout (the main checkout holds .env,
  # .env.staging and pkg/a/.env.local), any case of the prefix; everything else bootstraps as on feat.
  local CB Wc n_env
  for CB in proto/x spike/x Proto/Y SPIKE/z; do
    Wc="$T/bs-wtc-$SHNAME-$(printf '%s' "$CB" | tr -c 'A-Za-z0-9' '_')"
    git -C "$M" worktree add -q "$Wc" -b "$CB"
    out="$(cd "$Wc" && "$SH" scripts/worktree-bootstrap.sh 2>&1)"; rc=$?
    eq "CT-IG-56 [$CB]: bootstrap in a contained worktree: rc 0" 0 "$rc"
    n_env="$(cd "$Wc" && find . -name '.env*' -not -path './.git' | wc -l | tr -d ' ')"
    eq "CT-IG-56 [$CB]: no env file copied into the worktree" 0 "$n_env"
    check "CT-IG-56 [$CB]: ...not .env" test ! -e "$Wc/.env"
    check "CT-IG-56 [$CB]: ...not the nested pkg/a/.env.local" test ! -e "$Wc/pkg/a/.env.local"
    has "CT-IG-56 [$CB]: says the env sync was skipped" "env sync skipped" "$out"
    lacks "CT-IG-56 [$CB]: never reports a copy" "+ copied" "$out"
    check "CT-IG-56 [$CB]: dependencies still install (the sentinel exists)" test -e "$Wc/installed.marker"
    check "CT-IG-56 [$CB]: the husky shim is still linked" test -L "$Wc/.husky/_"
    # A tag with the branch's name makes `symbolic-ref --short` print heads/<branch>: still contained.
    git -C "$M" tag "$CB" "$CB"; rm -f "$Wc/.env"
    out="$(cd "$Wc" && "$SH" scripts/worktree-bootstrap.sh 2>&1)"
    check "CT-IG-56 [$CB]: with a tag of the same name, still no .env" test ! -e "$Wc/.env"
    git -C "$M" tag -d "$CB" >/dev/null
    # Remove the branch too: proto/x and Proto/Y would share one loose-ref directory on a case-insensitive disk.
    git -C "$M" worktree remove --force "$Wc"; git -C "$M" branch -q -D "$CB"
  done
  # Controls: a name that only contains the prefix, or starts with a near miss, is not contained.
  for CB in wip/spike/x spikes/x protox; do
    Wc="$T/bs-wtc-$SHNAME-$(printf '%s' "$CB" | tr -c 'A-Za-z0-9' '_')"
    git -C "$M" worktree add -q "$Wc" -b "$CB"
    out="$(cd "$Wc" && "$SH" scripts/worktree-bootstrap.sh 2>&1)"; rc=$?
    eq "CT-IG-56 control [$CB]: .env is copied as on feat" "SECRET=main" "$(cat "$Wc/.env" 2>/dev/null)"
    git -C "$M" worktree remove --force "$Wc"; git -C "$M" branch -q -D "$CB"
  done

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
  echo "2. precheck profiles [$SH]"
  t_profile
  echo "2b. markdown gate [$SH]"
  t_markdown
  echo "4. prune [$SH]"
  t_prune
  echo "4b. prune contained branches [$SH]"
  t_prune_contained
  echo "5. worktree bootstrap [$SH]"
  t_bootstrap
done
# #442: a forged commit-graph (.git/objects/info/commit-graph) lists parents git trusts without reading the commits, so
# it moves the merge base as a graft does, and neither GIT_GRAFT_FILE nor GIT_NO_REPLACE_OBJECTS turns it off. The
# commit that adds a control path is slipped in under trunk's tip; the hook still sees the real history and refuses.
FORGE="$CORE/../tests/fixtures/start-gate/forge-commit-graph.mjs"
forge_graph() { # <repo> <commit> <under>: rewrite the graph so <commit> reads as <under>'s first parent
  node --input-type=module -e '
    const [forge, repo, commit, under] = process.argv.slice(1);
    const { forgeCommitGraph } = await import(forge);
    const { execFileSync } = await import("node:child_process");
    forgeCommitGraph(repo, (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8" }), { commit, under });
  ' -- "$FORGE" "$@"
}
t_hooks_commit_graph() { # <runner> <tag>
  local H="$1" tag="$2-cg" evil tip trunk_sha
  hook_repo "$tag"
  h_branch spike/cg; mkdir -p "$HR/.github/workflows"; echo 'on: push' >"$HR/.github/workflows/evil.yml"; commit "$HR" evil
  evil="$(sha_of HEAD)"; echo more >>"$HR/README.md"; commit "$HR" tip
  tip="$(sha_of HEAD)"; trunk_sha="$(sha_of origin/trunk)"
  forge_graph "$HR" "$evil" "$trunk_sha"
  eq "  #442 [$tag] (the setup): the forged commit-graph makes the evil commit the merge base" "$evil" "$(git -C "$HR" merge-base "$trunk_sha" "$tip" 2>/dev/null)"
  eq "  #442 [$tag] (the setup): ...so plain git's diff from it hides the control path" "README.md" "$(git -C "$HR" diff --name-only "$(git -C "$HR" merge-base "$trunk_sha" "$tip")" "$tip")"
  run_hook "$H" "refs/heads/spike/cg $tip refs/heads/spike/cg $ZERO${NL}"
  h_refused "#442 [$tag]: spike/cg adding .github/workflows/evil.yml is refused with a forged commit-graph that moves the merge base" "NA-IG-8: spike/cg changes the control path .github/workflows/evil.yml"
  run_hook "$H" "refs/heads/spike/cg $tip refs/heads/spike/cg $ZERO${NL}" GIT_TEST_COMMIT_GRAPH=1 GIT_CONFIG_PARAMETERS="'core.commitGraph'='true'"
  h_refused "#442 [$tag]: ...also when the environment asks for the graph (GIT_TEST_COMMIT_GRAPH, git -c core.commitGraph=true)" "NA-IG-8: spike/cg changes the control path .github/workflows/evil.yml"
  # #442 review M3: the hook appends to GIT_CONFIG_PARAMETERS and keeps the user's other -c entries for the precheck.
  # shellcheck disable=SC2016 # the precheck command is expanded by the hook's shell, not here
  run_hook "$H" "refs/heads/feat $(sha_of feat) refs/heads/feat $ZERO${NL}" GIT_CONFIG_PARAMETERS="'user.name'='x y'" \
    PRECHECK_CMD='printf "PRECHECK-RAN name=[%s] cg=[%s]\n" "$(git config --get user.name)" "$(git config --get core.commitgraph)"'
  h_passed "#442 review M3 [$tag]: a feat push runs the precheck with the user's -c entries"
  has "  …user.name='x y' is still set, and core.commitgraph is false" "PRECHECK-RAN name=[x y] cg=[false]" "$HOUT"
}
# #442 review M1: a planted .git/shallow cuts history at a commit of the pusher's choosing, so the merge base moves to an
# old trunk commit and a contained branch can revert a hardened workflow unseen. The hook sets GIT_SHALLOW_FILE to a
# path that cannot exist and refuses.
t_hooks_shallow() { # <runner> <tag>
  local H="$1" tag="$2-sh" x m t1 tip tree
  hook_repo "$tag"
  git -C "$HR" checkout -q trunk
  echo 'on: pull_request_target' >"$HR/.github/workflows/ci.yml"; commit "$HR" unsafe; x="$(sha_of HEAD)"
  echo 'on: pull_request' >"$HR/.github/workflows/ci.yml"; commit "$HR" hardened; m="$(sha_of HEAD)"
  git -C "$HR" push -q origin trunk; git -C "$HR" fetch -q origin
  h_branch spike/sh "$m"; echo more >>"$HR/README.md"; commit "$HR" readme; t1="$(sha_of HEAD)"
  git -C "$HR" show "$x:.github/workflows/ci.yml" >"$HR/.github/workflows/ci.yml"; git -C "$HR" add -A
  tree="$(git -C "$HR" write-tree)"; tip="$(git -C "$HR" commit-tree "$tree" -p "$t1" -p "$x" -m 'merge the old trunk')"
  git -C "$HR" reset -q --hard "$tip"
  run_hook "$H" "refs/heads/spike/sh $tip refs/heads/spike/sh $ZERO${NL}"
  h_refused "#442 review M1 [$tag] (the control): spike/sh reverting the hardened workflow is refused" "NA-IG-8: spike/sh changes the control path .github/workflows/ci.yml"
  echo "$t1" >"$HR/.git/shallow"
  eq "  #442 review M1 [$tag] (the setup): with .git/shallow the merge base becomes the old trunk commit" "$x" "$(git -C "$HR" merge-base "$m" "$tip" 2>/dev/null)"
  eq "  #442 review M1 [$tag] (the setup): ...so plain git's diff from it hides the workflow" "README.md" "$(git -C "$HR" diff --name-only "$x" "$tip")"
  run_hook "$H" "refs/heads/spike/sh $tip refs/heads/spike/sh $ZERO${NL}"
  h_refused "#442 review M1 [$tag]: a planted .git/shallow does not hide the revert" "NA-IG-8: spike/sh changes the control path .github/workflows/ci.yml"
  rm -f "$HR/.git/shallow"
}
# #442 review round 2: a real shallow clone, as a CI checkout with fetch-depth 1 is. The hook ignores the shallow file
# (a planted one is the attack above), so git walks into parents the clone lacks and a tag push is refused. The refusal
# says the clone is shallow and what to do, never only that a git command failed. The full clone is the control.
# shellcheck disable=SC2016 # the backticks are literal: the hook's message quotes a command
SHALLOW_MSG='this is a shallow clone; run `git fetch --unshallow`, or use fetch-depth: 0 in CI, or set HUSKY=0 for CI pushes'
t_hooks_depth1() { # <runner> <tag>
  local H="$1" tag="$2-d1" full c tip i
  hook_repo "$tag"; full="$HR"
  git -C "$HR" checkout -q trunk
  for i in 1 2 3; do echo "$i" >>"$HR/README.md"; commit "$HR" "trunk $i"; done
  git -C "$HR" push -q origin trunk
  c="$T/hk-$tag.depth1"; git clone -q --depth 1 "file://$HO" "$c" 2>/dev/null
  eq "  #442 review round 2 [$tag] (the setup): the CI-style clone is shallow" true "$(git -C "$c" rev-parse --is-shallow-repository)"
  HR="$c"; echo x >"$HR/release.txt"; commit "$HR" release; git -C "$HR" tag v1; tip="$(sha_of HEAD)"
  run_hook "$H" "refs/tags/v1 $tip refs/tags/v1 $ZERO${NL}"
  h_refused "#442 review round 2 [$tag]: a tag push from a depth-1 clone is refused, and the message says the clone is shallow" "cannot list the branches that hold commit $tip: $SHALLOW_MSG"
  git -C "$HR" checkout -q -b spike/d1
  run_hook "$H" "refs/heads/spike/d1 $tip refs/heads/spike/d1 $ZERO${NL}"
  h_refused "#442 review round 2 [$tag]: a contained push from a depth-1 clone says the clone is shallow too" "cannot compute the merge base of spike/d1 with the default branch trunk: $SHALLOW_MSG"
  # A linked worktree of the shallow clone: its git dir holds no shallow file, the common dir does (review-445 round 3).
  git -C "$HR" worktree add -q --detach "$T/hk-$tag.depth1-wt" v1
  HR="$T/hk-$tag.depth1-wt"
  run_hook "$H" "refs/tags/v1 $tip refs/tags/v1 $ZERO${NL}"
  h_refused "#442 review round 3 [$tag]: a tag push from a linked worktree of a depth-1 clone also says the clone is shallow" "cannot list the branches that hold commit $tip: $SHALLOW_MSG"
  HR="$full"; echo x >"$HR/release.txt"; commit "$HR" release; git -C "$HR" tag v1; tip="$(sha_of HEAD)"
  run_hook "$H" "refs/tags/v1 $tip refs/tags/v1 $ZERO${NL}"
  h_passed "#442 review round 2 [$tag] (the control): the same tag push from the full clone passes"
  lacks "  …and says nothing about a shallow clone" "shallow" "$HOUT"
}
# #447: git does not re-hash a loose object it reads. A forged loose tree at the default tip's root tree, holding the
# spike's tree, empties the diff from the merge base; a forged trunk commit that names the evil commit as a second
# parent makes it the merge base, and makes a merge-base --is-ancestor answer drop the branch's names. The forged object
# is planted as #445's round-2 review did: the victim's loose file is replaced by another object's loose file, so the
# victim's id names that content. The hook re-hashes every object those answers and the diff read, and refuses.
forge_loose() { # <repo> <victim id> <source id>
  local o
  o="$1/$(git -C "$1" rev-parse --git-path objects)"
  if [ ! -f "$o/${2:0:2}/${2:2}" ] || [ ! -f "$o/${3:0:2}/${3:2}" ]; then bad "forge_loose: $2 or $3 is not a loose object in $1"; return 1; fi
  rm -f "$o/${2:0:2}/${2:2}"; cp "$o/${3:0:2}/${3:2}" "$o/${2:0:2}/${2:2}"
}
forge_in() { # <objects dir> <victim id> <source id>: as forge_loose, in that object directory
  if [ ! -f "$1/${3:0:2}/${3:2}" ]; then bad "forge_in: $3 is not a loose object in $1"; return 1; fi
  mkdir -p "$1/${2:0:2}"; rm -f "$1/${2:0:2}/${2:2}"; cp "$1/${3:0:2}/${3:2}" "$1/${2:0:2}/${2:2}"
}
forge_idx() { # <one-object idx> <dest idx> <its id> <new id>: the same pack index, listing the object under <new id>
  node -e '
    const fs = require("fs"), crypto = require("crypto");
    const [src, dst, oldId, newId] = process.argv.slice(1);
    const d = fs.readFileSync(src);
    if (d.readUInt32BE(0) !== 0xff744f63 || d.readUInt32BE(4) !== 2 || d.readUInt32BE(8 + 255 * 4) !== 1) throw new Error("not a one-object v2 index");
    const at = 8 + 256 * 4;
    if (d.subarray(at, at + 20).toString("hex") !== oldId) throw new Error("the index does not list " + oldId);
    Buffer.from(newId, "hex").copy(d, at);
    for (let b = 0; b < 256; b++) d.writeUInt32BE(b >= parseInt(newId.slice(0, 2), 16) ? 1 : 0, 8 + b * 4);
    crypto.createHash("sha1").update(d.subarray(0, d.length - 20)).digest().copy(d, d.length - 20);
    fs.writeFileSync(dst, d);
  ' -- "$@"
}
t_hooks_forged() { # <runner> <tag>
  local H="$1" tag="$2-fo" tip trunk_sha root evil b1 b2 fake
  hook_repo "$tag"
  trunk_sha="$(sha_of origin/trunk)"
  h_branch spike/fo; mkdir -p "$HR/.github/workflows"; echo 'on: push' >"$HR/.github/workflows/evil.yml"; commit "$HR" evil
  tip="$(sha_of HEAD)"
  run_hook "$H" "refs/heads/spike/fo $tip refs/heads/spike/fo $ZERO${NL}"
  h_refused "#447 [$tag] (the control): spike/fo adding .github/workflows/evil.yml is refused" "NA-IG-8: spike/fo changes the control path .github/workflows/evil.yml"
  root="$(git -C "$HR" rev-parse "$trunk_sha^{tree}")"
  forge_loose "$HR" "$root" "$(git -C "$HR" rev-parse "$tip^{tree}")"
  eq "  #447 [$tag] (the setup): with trunk's root tree forged, plain git's diff from the merge base lists nothing" "" "$(git -C "$HR" diff --name-only "$trunk_sha" "$tip" 2>/dev/null)"
  run_hook "$H" "refs/heads/spike/fo $tip refs/heads/spike/fo $ZERO${NL}"
  h_refused "#447 [$tag]: the same push with a forged loose tree at the default tip's root tree is refused" "NA-IG-8: cannot trust the objects the control-path check of spike/fo reads: the object $root does not hash to its id"

  tag="$2-fc"; hook_repo "$tag"
  h_branch spike/fc; mkdir -p "$HR/.github/workflows"; echo 'on: push' >"$HR/.github/workflows/evil.yml"; commit "$HR" evil
  evil="$(sha_of HEAD)"
  git -C "$HR" checkout -q trunk
  echo 1 >>"$HR/README.md"; commit "$HR" b1; b1="$(sha_of HEAD)"; echo 2 >>"$HR/README.md"; commit "$HR" b2; b2="$(sha_of HEAD)"
  git -C "$HR" push -q origin trunk; git -C "$HR" fetch -q origin; git -C "$HR" checkout -q feat
  run_hook "$H" "$evil $evil refs/heads/feat-z $ZERO${NL}"
  h_refused "#447 [$tag] (the control): the raw SHA of spike/fc's evil commit -> feat-z is contained, and refused" "NA-IG-8: spike/fc changes the control path .github/workflows/evil.yml"
  fake="$(git -C "$HR" cat-file commit "$b1" | awk -v e="$evil" '{ print } /^parent / && !d { print "parent " e; d = 1 }' | git -C "$HR" hash-object -w -t commit --stdin)"
  forge_loose "$HR" "$b1" "$fake"
  eq "  #447 [$tag] (the setup): the forged trunk commit makes the evil commit the merge base" "$evil" "$(git -C "$HR" merge-base "$b2" "$evil" 2>/dev/null)"
  run_hook "$H" "refs/heads/spike/fc $evil refs/heads/spike/fc $ZERO${NL}"
  h_refused "#447 [$tag]: spike/fc is refused with a forged ancestor commit that moves the merge base" "NA-IG-8: cannot trust the objects the control-path check of spike/fc reads: the object $b1 does not hash to its id"
  run_hook "$H" "$evil $evil refs/heads/feat-z $ZERO${NL}"
  h_refused "#447 [$tag]: the raw SHA -> feat-z is refused, where the forged history says trunk already has it" "cannot trust the history that holds commit $evil: the object $b1 does not hash to its id"

  tag="$2-pk"; hook_repo "$tag"
  git -C "$HR" checkout -q trunk
  echo 1 >>"$HR/README.md"; commit "$HR" t1; echo 2 >>"$HR/README.md"; commit "$HR" t2
  git -C "$HR" push -q origin trunk; git -C "$HR" fetch -q origin
  h_branch spike/pk trunk; echo 'export const pk = 1;' >>"$HR/src/a.ts"; commit "$HR" pk; tip="$(sha_of HEAD)"
  git -C "$HR" gc -q
  eq "  #447 [$tag] (the setup): the store is packed" "" "$(cd "$HR/.git/objects" && find . -path './??/*' -type f | head -n 1)"
  run_hook "$H" "refs/heads/spike/pk $tip refs/heads/spike/pk $ZERO${NL}"
  h_passed "#447 [$tag] (the control): with a packed store, a contained push that changes no control path passes"
  run_hook "$H" "$(sha_of origin/trunk~1) $(sha_of origin/trunk~1) refs/heads/feat-q $ZERO${NL}"
  h_passed "#447 [$tag] (the control): the raw SHA of trunk~1 -> feat-q passes (trunk has it, and its history re-hashes)"

  # #447 review: a forged tree below the root. git descends into x/y/z because the two ids differ, then finds the same
  # entries in both, so the CLAUDE.md the spike adds there drops out of the diff. Only the subtree is forged.
  tag="$2-dp"; hook_repo "$tag"
  git -C "$HR" checkout -q trunk; mkdir -p "$HR/x/y/z"; echo a >"$HR/x/y/z/f"; commit "$HR" deep
  git -C "$HR" push -q origin trunk; git -C "$HR" fetch -q origin
  h_branch spike/dp trunk; echo evil >"$HR/x/y/z/CLAUDE.md"; commit "$HR" evil; tip="$(sha_of HEAD)"
  root="$(git -C "$HR" rev-parse origin/trunk:x/y/z)"
  forge_loose "$HR" "$root" "$(git -C "$HR" rev-parse "$tip:x/y/z")"
  eq "  #447 review [$tag] (the setup): with trunk's x/y/z tree forged, plain git's diff lists nothing" "" "$(git -C "$HR" diff --name-only origin/trunk "$tip" 2>/dev/null)"
  run_hook "$H" "refs/heads/spike/dp $tip refs/heads/spike/dp $ZERO${NL}"
  h_refused "#447 review [$tag]: spike/dp adding x/y/z/CLAUDE.md is refused with a forged subtree below the root" "NA-IG-8: cannot trust the objects the control-path check of spike/dp reads: the object $root does not hash to its id"

  # #447 review: the forged root tree sits in an alternate object store, not in the clone's own.
  tag="$2-al"; hook_repo "$tag"
  h_branch spike/al; mkdir -p "$HR/.github/workflows"; echo 'on: push' >"$HR/.github/workflows/evil.yml"; commit "$HR" evil
  tip="$(sha_of HEAD)"; root="$(git -C "$HR" rev-parse "origin/trunk^{tree}")"
  mkdir -p "$HR.alt"; cp -R "$HR/.git/objects/." "$HR.alt/"
  find "$HR/.git/objects" -type f -path '*/[0-9a-f][0-9a-f]/*' -delete
  echo "$HR.alt" >"$HR/.git/objects/info/alternates"
  forge_in "$HR.alt" "$root" "$(git -C "$HR" rev-parse "$tip^{tree}")"
  eq "  #447 review [$tag] (the setup): with the forged root tree in the alternate, plain git's diff lists nothing" "" "$(git -C "$HR" diff --name-only origin/trunk "$tip" 2>/dev/null)"
  run_hook "$H" "refs/heads/spike/al $tip refs/heads/spike/al $ZERO${NL}"
  h_refused "#447 review [$tag]: the push is refused when the forged object is in an alternate store" "NA-IG-8: cannot trust the objects the control-path check of spike/al reads: the object $root does not hash to its id"

  # #447 review: a planted pack. Trunk's root tree is taken out of the clone's packs, and a one-object pack holding the
  # spike's root tree is planted with an index that lists it under trunk's root tree id.
  tag="$2-pp"; hook_repo "$tag"
  h_branch spike/pp; mkdir -p "$HR/.github/workflows"; echo 'on: push' >"$HR/.github/workflows/evil.yml"; commit "$HR" evil
  tip="$(sha_of HEAD)"; root="$(git -C "$HR" rev-parse "origin/trunk^{tree}")"; fake="$(git -C "$HR" rev-parse "$tip^{tree}")"
  git -C "$HR" repack -qad
  echo "$fake" | git -C "$HR" pack-objects -q "$HR.one" >/dev/null
  git -C "$HR" rev-list --objects --all | cut -d' ' -f1 | grep -v "^$root\$" | git -C "$HR" pack-objects -q "$HR/.git/objects/pack/rest" >/dev/null
  rm -f "$HR"/.git/objects/pack/pack-*
  cp "$HR".one-*.pack "$HR/.git/objects/pack/pack-forged.pack"
  forge_idx "$(ls "$HR".one-*.idx)" "$HR/.git/objects/pack/pack-forged.idx" "$fake" "$root"
  eq "  #447 review [$tag] (the setup): no loose objects are left" "" "$(cd "$HR/.git/objects" && find . -path './[0-9a-f][0-9a-f]/*' -type f | head -n 1)"
  eq "  #447 review [$tag] (the setup): with the planted pack, plain git's diff lists nothing" "" "$(git -C "$HR" diff --name-only origin/trunk "$tip" 2>/dev/null)"
  run_hook "$H" "refs/heads/spike/pp $tip refs/heads/spike/pp $ZERO${NL}"
  h_refused "#447 review [$tag]: the push is refused when the forged object is in a planted pack" "NA-IG-8: cannot trust the objects the control-path check of spike/pp reads: the object $root does not hash to its id"
}
# #502: every answer is read from the re-hashed objects alone, so an object the clone's store changes after the helper
# listed it is not read. git_shim stands in for a process that swaps a loose object between two reads: the first git
# call that has <argument> among its arguments runs <shell command> first.
git_shim() { # <dir> <argument> <shell command>: writes <dir>/git and prints <dir>, to put first on PATH
  local real
  hash -r   # the git on PATH now, not the one bash remembered
  real="$(command -v git)"
  mkdir -p "$1"
  {
    printf '#!/bin/bash\n'
    printf 'case " $* " in *%q*) [ -f %q ] || { : >%q; %s; } ;; esac\n' " $2 " "$1/done" "$1/done" "$3"
    printf 'exec %q "$@"\n' "$real"
  } >"$1/git"
  chmod +x "$1/git"
  printf '%s\n' "$1"
}
loose_path() { printf '%s/%s/%s' "$1/$(git -C "$1" rev-parse --git-path objects)" "${2:0:2}" "${2:2}"; } # <repo> <id>
# #502 review: a criss-cross history. O; P on O; A on P; M on O adds .github/workflows/ci.yml; B1 and T1 each merge M
# and A, and T1 deletes ci.yml. Its merge bases are M and A, and from M the deletion shows. tree_of builds a tree from
# name=content pairs; cc_commit gives each commit a later date than the one before.
tree_of() { # <repo> <name=content>...
  local r="$1" idx kv b
  shift
  idx="$T/tree-index.$$"; rm -f "$idx"
  for kv in "$@"; do
    b="$(printf '%s\n' "${kv#*=}" | git -C "$r" hash-object -w --stdin)"
    GIT_INDEX_FILE="$idx" git -C "$r" update-index --add --cacheinfo 100644 "$b" "${kv%%=*}"
  done
  GIT_INDEX_FILE="$idx" git -C "$r" write-tree; rm -f "$idx"
}
cc_commit() { # <repo> <tree> <message> [<parent>...]
  local r="$1" t="$2" m="$3" a=() p
  shift 3
  for p in "$@"; do a+=(-p "$p"); done
  CC_N=$((${CC_N:-0} + 1))
  GIT_AUTHOR_DATE="$((1700000000 + CC_N * 100)) +0000" GIT_COMMITTER_DATE="$((1700000000 + CC_N * 100)) +0000" \
    git -C "$r" commit-tree "$t" ${a[@]+"${a[@]}"} -m "$m"
}
crisscross() { # <repo>: sets CC_O CC_P CC_A CC_M CC_B1 CC_T1, every object loose
  local r="$1"
  CC_O="$(cc_commit "$r" "$(tree_of "$r" README=r)" O)"
  CC_P="$(cc_commit "$r" "$(tree_of "$r" README=r)" P "$CC_O")"
  CC_A="$(cc_commit "$r" "$(tree_of "$r" README=r a=1)" A "$CC_P")"
  CC_M="$(cc_commit "$r" "$(tree_of "$r" README=r .github/workflows/ci.yml=ci)" M "$CC_O")"
  CC_B1="$(cc_commit "$r" "$(tree_of "$r" README=r a=1 .github/workflows/ci.yml=ci b=1)" B1 "$CC_M" "$CC_A")"
  CC_T1="$(cc_commit "$r" "$(tree_of "$r" README=r a=1 t=1)" T1 "$CC_M" "$CC_A")"
}
# forge_below <repo>: plant, under P's id, a commit that also names M as a parent. M is then an ancestor of A, so
# merge-base --all gives A alone, and no walk from B1 or T1 to A reads P.
forge_below() {
  local fake
  fake="$(git -C "$1" cat-file commit "$CC_P" | awk -v m="$CC_M" 'NR == 2 { print; print "parent " m; next } { print }' | git -C "$1" hash-object -w -t commit --stdin)"
  forge_loose "$1" "$CC_P" "$fake"
}
t_hooks_interrupt() { # <runner> <tag>: Ctrl-C during the re-hash leaves no temporary file or directory
  local H="$1" tag="$2-ci" tip shim pid i launch=()
  # A job started with SIGINT ignored (a background job without job control, nohup) passes the ignore on, and a shell
  # cannot trap a signal ignored when it started. perl restores the default before it runs the hook; without perl the
  # case runs only when SIGINT is not ignored here.
  if command -v perl >/dev/null 2>&1; then
    launch=(perl -e '$SIG{INT} = "DEFAULT"; exec { $ARGV[0] } @ARGV or die "exec: $!\n"')
  elif [ -n "$(trap -p INT)" ]; then
    echo "  skip #502 review [$tag]: SIGINT is ignored in this shell and perl is not installed to restore it"
    return 0
  fi
  hook_repo "$tag"
  h_branch spike/ci; echo more >>"$HR/README.md"; commit "$HR" more; tip="$(sha_of HEAD)"
  mkdir -p "$T/tmp-$tag"
  shim="$(git_shim "$T/shim-$tag" pack-objects ": >'$T/started-$tag'; sleep 2")"
  printf '%s\n' "refs/heads/spike/ci $tip refs/heads/spike/ci $ZERO" >"$T/in-$tag"
  # The hook runs as its own process group (job control on), and SIGINT goes to that group, as a terminal's Ctrl-C
  # would: the hook, the helper's subshell and the shim's sleep. Nothing outside the group is signalled.
  (
    set -m
    (cd "$HR" && PATH="$shim:$PATH" TMPDIR="$T/tmp-$tag" PRECHECK_CMD=true exec ${launch[@]+"${launch[@]}"} "$H" "$GATES_DIR/husky/pre-push" origin "$HO" <"$T/in-$tag" >"$T/out-$tag" 2>&1) &
    pid=$!
    i=0; while [ ! -f "$T/started-$tag" ] && [ "$i" -lt 100 ]; do sleep 0.1; i=$((i + 1)); done
    kill -INT -- "-$pid" 2>/dev/null
    wait "$pid"; echo "$?" >"$T/rc-$tag"
  )
  check "  #502 review [$tag] (the setup): the hook was re-hashing when interrupted" test -f "$T/started-$tag"
  eq "#502 review [$tag]: an interrupted contained push exits 130" 130 "$(cat "$T/rc-$tag")"
  eq "  …and leaves no temporary file or directory behind" "" "$(find "$T/tmp-$tag" -mindepth 1 | head -n 1)"
}
t_hooks_below() { # <runner> <tag>: the #502 review's probe, a forged commit below the merge bases
  local H="$1" tag="$2-bm"
  hook_repo "$tag"
  crisscross "$HR"
  git -C "$HR" update-ref refs/heads/trunk "$CC_B1"; git -C "$HR" push -q -f origin trunk; git -C "$HR" fetch -q origin
  git -C "$HR" update-ref refs/heads/spike/bm "$CC_T1"
  run_hook "$H" "refs/heads/spike/bm $CC_T1 refs/heads/spike/bm $ZERO${NL}"
  h_refused "#502 review [$tag] (the control): spike/bm deleting .github/workflows/ci.yml (seen from merge base M) is refused" "NA-IG-8: spike/bm changes the control path .github/workflows/ci.yml"
  forge_below "$HR"
  eq "  #502 review [$tag] (the setup): with P forged, merge-base --all gives A alone" "$CC_A" "$(git -C "$HR" merge-base --all "$CC_B1" "$CC_T1" 2>/dev/null)"
  eq "  #502 review [$tag] (the setup): ...and plain git's diff from A leaves ci.yml out" "t" "$(git -C "$HR" diff --name-only "$CC_A" "$CC_T1" 2>/dev/null)"
  run_hook "$H" "refs/heads/spike/bm $CC_T1 refs/heads/spike/bm $ZERO${NL}"
  h_refused "#502 review [$tag]: a forged commit below the merge bases does not drop merge base M" "NA-IG-8: cannot trust the objects the control-path check of spike/bm reads: the object $CC_P does not hash to its id"
}
# chain_repo <repo> <K>: trunk of 2,000 commits; spike/x at its tip; then K one-commit branches forked at trunk
# commits 1990, 1985, ... and merged into trunk one by one (the #502 review's chain, built with git fast-import).
chain_repo() {
  local r="$1" k="$2" i j mk=1 t=1600000000 prev=""
  git init -q -b trunk "$r"
  {
    printf 'blob\nmark :1\ndata 2\nx\n'
    i=0
    while [ "$i" -lt 2000 ]; do
      mk=$((mk + 1)); t=$((t + 10))
      printf 'commit refs/heads/trunk\nmark :%s\ncommitter t <t@t> %s +0000\ndata 2\nc\n' "$mk" "$t"
      [ -n "$prev" ] && printf 'from :%s\n' "$prev"
      printf 'M 100644 inline f%s\ndata %s\n%s\n\n' "$((i % 50))" "${#i}" "$i"
      prev="$mk"; i=$((i + 1))
    done
    printf 'reset refs/heads/spike/x\nfrom :%s\n\n' "$prev"
    j=0
    while [ "$j" -lt "$k" ]; do
      mk=$((mk + 1)); t=$((t + 10))
      printf 'commit refs/heads/feat\nmark :%s\ncommitter t <t@t> %s +0000\ndata 2\nf\nfrom :%s\nM 100644 inline g%s\ndata 1\nf\n\n' "$mk" "$t" "$((1990 - 5 * j + 2))" "$j"
      mk=$((mk + 1)); t=$((t + 10))
      printf 'commit refs/heads/trunk\nmark :%s\ncommitter t <t@t> %s +0000\ndata 2\nm\nfrom :%s\nmerge :%s\n\n' "$mk" "$t" "$prev" "$((mk - 1))"
      prev="$mk"; j=$((j + 1))
    done
  } | git -C "$r" fast-import --quiet
}
t_hooks_window() { # <runner> <tag>
  local H="$1" tag="$2-sw" tip root spike shim shim2 evil b1 b2 fake
  # A root tree swapped in after the re-hash (at the helper's show-index call): the diff still reads the real one.
  hook_repo "$tag"
  h_branch spike/sw; mkdir -p "$HR/.github/workflows"; echo 'on: push' >"$HR/.github/workflows/evil.yml"; commit "$HR" evil
  tip="$(sha_of HEAD)"; root="$(git -C "$HR" rev-parse "origin/trunk^{tree}")"; spike="$(git -C "$HR" rev-parse "$tip^{tree}")"
  shim="$(git_shim "$T/shim-$tag" show-index "rm -f '$(loose_path "$HR" "$root")'; cp '$(loose_path "$HR" "$spike")' '$(loose_path "$HR" "$root")'")"
  run_hook "$H" "refs/heads/spike/sw $tip refs/heads/spike/sw $ZERO${NL}" PATH="$shim:$PATH"
  check "  #502 [$tag] (the setup): the swap ran during the push" test -f "$shim/done"
  eq "  #502 [$tag] (the setup): after the swap, plain git's diff from the merge base lists nothing" "" "$(git -C "$HR" diff --name-only origin/trunk "$tip" 2>/dev/null)"
  h_refused "#502 [$tag]: a root tree swapped in after the re-hash does not hide .github/workflows/evil.yml" "NA-IG-8: spike/sw changes the control path .github/workflows/evil.yml"

  # A forged trunk commit (it names the evil commit as a parent) read while the objects are listed, swapped back for
  # the re-hash (at pack-objects) and forged again after it (at show-index): the walk read from the re-hashed objects
  # does not reach the evil commit. Two shims: the outer one runs the inner one as its git.
  tag="$2-sb"; hook_repo "$tag"
  h_branch spike/sb; mkdir -p "$HR/.github/workflows"; echo 'on: push' >"$HR/.github/workflows/evil.yml"; commit "$HR" evil
  evil="$(sha_of HEAD)"
  git -C "$HR" checkout -q trunk
  echo 1 >>"$HR/README.md"; commit "$HR" b1; b1="$(sha_of HEAD)"; echo 2 >>"$HR/README.md"; commit "$HR" b2; b2="$(sha_of HEAD)"
  git -C "$HR" push -q origin trunk; git -C "$HR" fetch -q origin; git -C "$HR" checkout -q feat
  cp "$(loose_path "$HR" "$b1")" "$T/b1-$tag"
  fake="$(git -C "$HR" cat-file commit "$b1" | awk -v e="$evil" '{ print } /^parent / && !d { print "parent " e; d = 1 }' | git -C "$HR" hash-object -w -t commit --stdin)"
  forge_loose "$HR" "$b1" "$fake"
  cp "$(loose_path "$HR" "$b1")" "$T/b1f-$tag"
  shim="$(git_shim "$T/shim-$tag" pack-objects "rm -f '$(loose_path "$HR" "$b1")'; cp '$T/b1-$tag' '$(loose_path "$HR" "$b1")'")"
  shim2="$(PATH="$shim:$PATH" git_shim "$T/shim2-$tag" show-index "rm -f '$(loose_path "$HR" "$b1")'; cp '$T/b1f-$tag' '$(loose_path "$HR" "$b1")'")"
  run_hook "$H" "refs/heads/spike/sb $evil refs/heads/spike/sb $ZERO${NL}" PATH="$shim2:$shim:$PATH"
  check "  #502 [$tag] (the setup): both swaps ran during the push" test -f "$shim/done" -a -f "$shim2/done"
  eq "  #502 [$tag] (the setup): after them, plain git's merge base is the evil commit" "$evil" "$(git -C "$HR" merge-base "$b2" "$evil" 2>/dev/null)"
  h_refused "#502 [$tag]: a forged ancestor commit swapped back for the re-hash is refused" "NA-IG-8: cannot trust the objects the control-path check of spike/sb reads: the history from $b2 does not reach $evil through the commits it lists"
}
for H in sh ${SHELLS[@]+"${SHELLS[@]}"}; do
  HTAG="$(printf '%s' "$H" | tr -c 'A-Za-z0-9' '_')"
  echo "3. husky pre-push [$H]"
  t_hooks "$H" "$HTAG"
  t_hooks_commit_graph "$H" "$HTAG"
  t_hooks_shallow "$H" "$HTAG"
  t_hooks_depth1 "$H" "$HTAG"
  t_hooks_forged "$H" "$HTAG"
  t_hooks_window "$H" "$HTAG"
  t_hooks_below "$H" "$HTAG"
  t_hooks_interrupt "$H" "$HTAG"
done
echo "3. husky pre-commit"
t_precommit

echo "3c. the object re-hash helper (git-verify-objects.sh)"
gvo_block() { sed -n '/^# BEGIN git-verify-objects$/,/^# END git-verify-objects$/p' "$1"; }
eq "#447: the pre-push template's copy of the re-hash block is identical to core/lib/git-verify-objects.sh" "$(gvo_block "$VERIFY_OBJ")" "$(gvo_block "$GATES_DIR/husky/pre-push")"
check "#447: ...and the block is not empty" test -n "$(gvo_block "$VERIFY_OBJ" | grep -n '^verify_diff_objects()')"
t_verify_objects() { # <runner>
  local SH="$1" R base tip blob other out rc
  R="$T/gvo-$(printf '%s' "$SH" | tr -c 'A-Za-z0-9' '_')"; git init -q "$R"; git -C "$R" checkout -q -b trunk
  mkdir -p "$R/d"; echo one >"$R/d/f"; echo keep >"$R/k"; commit "$R" base; base="$(git -C "$R" rev-parse HEAD)"
  git -C "$R" checkout -q -b side; echo two >"$R/d/f"; commit "$R" side; tip="$(git -C "$R" rev-parse HEAD)"
  out="$(cd "$R" && "$SH" "$VERIFY_OBJ" 2>&1)"; rc=$?
  eq "#447 [$SH]: no mode is a usage error (exit 2)" 2 "$rc"
  out="$(cd "$R" && "$SH" "$VERIFY_OBJ" diff "$base" "$tip" 2>&1)"; rc=$?
  eq "#447 [$SH]: diff of an untouched store exits 0" "0:" "$rc:$out"
  out="$(cd "$R" && "$SH" "$VERIFY_OBJ" ancestor "$base" "$tip" 2>&1)"; rc=$?
  eq "#447 [$SH]: ancestor <base> <tip> exits 0" "0:" "$rc:$out"
  out="$(cd "$R" && "$SH" "$VERIFY_OBJ" ancestor "$tip" "$base" 2>&1)"; rc=$?
  eq "#447 [$SH]: ancestor <tip> <base> (not an ancestor) exits 1" 1 "$rc"
  has "  …and says the history does not reach it" "does not reach $tip" "$out"
  out="$(cd "$R" && "$SH" "$VERIFY_OBJ" diff "$base" nosuchref 2>&1)"; rc=$?
  eq "#447 [$SH]: an unknown revision exits 2" 2 "$rc"
  # A forged blob: a name-only diff reads no blob, so plain diff mode passes; --blobs re-hashes it and refuses.
  blob="$(git -C "$R" rev-parse "$tip:d/f")"; other="$(git -C "$R" rev-parse "$base:k")"
  forge_loose "$R" "$blob" "$other"
  out="$(cd "$R" && "$SH" "$VERIFY_OBJ" diff "$base" "$tip" 2>&1)"; rc=$?
  eq "#447 [$SH]: a forged blob on the diff path: diff without --blobs exits 0 (no blob is read)" 0 "$rc"
  mkdir "$R.tmp"
  out="$(cd "$R" && TMPDIR="$R.tmp" "$SH" "$VERIFY_OBJ" diff --blobs "$base" "$tip" 2>&1)"; rc=$?
  eq "#447 [$SH]: ...diff --blobs exits 1" 1 "$rc"
  has "  …naming the forged blob" "the object $blob does not hash to its id" "$out"
  eq "  …and leaves no temporary directory behind" "" "$(find "$R.tmp" -mindepth 1 | head -n 1)"
  t_verify_objects_502 "$SH" "$R"
}
# #502: diff with `--` prints the diff read from the re-hashed objects; show re-hashes a file's path and prints its
# ls-tree record and bytes from them; and the answers hold when the clone's store changes between two reads.
t_verify_objects_502() { # <runner> <scratch prefix>
  local SH="$1" R="$2-502" base tip blob sub old m shim out rc pid i TAB=$'\t'
  git init -q "$R"; git -C "$R" checkout -q -b trunk
  mkdir -p "$R/docs/specs"; printf 'spec one\n' >"$R/docs/specs/a.md"; echo keep >"$R/k"; commit "$R" old; old="$(git -C "$R" rev-parse HEAD)"
  mkdir -p "$R/.github"; echo 'on: push' >"$R/.github/x.yml"; commit "$R" base; base="$(git -C "$R" rev-parse HEAD)"
  git -C "$R" checkout -q -b side; git -C "$R" rm -q .github/x.yml; printf 'spec one\nspec two\n' >"$R/docs/specs/a.md"; commit "$R" side
  tip="$(git -C "$R" rev-parse HEAD)"
  out="$(cd "$R" && "$SH" "$VERIFY_OBJ" diff "$base" "$tip" -- --name-only 2>&1)"; rc=$?
  eq "#502 [$SH]: diff <base> <tip> -- --name-only prints the diff" "0:.github/x.yml docs/specs/a.md" "$rc:$(printf '%s' "$out" | tr '\n' ' ')"
  out="$(cd "$R" && "$SH" "$VERIFY_OBJ" diff --blobs "$base" "$tip" -- -U0 --no-color 2>&1)"; rc=$?
  eq "#502 [$SH]: diff --blobs ... -- -U0 prints the added line" "0:+spec two" "$rc:$(printf '%s' "$out" | grep '^+spec')"
  out="$(cd "$R" && "$SH" "$VERIFY_OBJ" diff "$base" "$tip" -- --name-only -- --name-status 2>&1)"; rc=$?
  eq "#502 [$SH]: two groups of options print two diffs, each after its length in bytes" "0:30 .github/x.yml docs/specs/a.md 34 D${TAB}.github/x.yml M${TAB}docs/specs/a.md" "$rc:$(printf '%s' "$out" | tr '\n' ' ')"
  out="$(cd "$R" && "$SH" "$VERIFY_OBJ" diff "$base" "$tip" --name-only 2>&1)"; rc=$?
  eq "#502 [$SH]: diff options without -- are a usage error (exit 2)" 2 "$rc"
  blob="$(git -C "$R" rev-parse "$tip:docs/specs/a.md")"
  out="$(cd "$R" && "$SH" "$VERIFY_OBJ" show "$tip" docs/specs/a.md 2>&1 | tr '\0' '|')"; rc=$?
  eq "#502 [$SH]: show <rev> <path> prints the ls-tree record, a NUL and the bytes" "100644 blob $blob${TAB}docs/specs/a.md|spec one spec two" "$(printf '%s' "$out" | tr '\n' ' ')"
  out="$(cd "$R" && "$SH" "$VERIFY_OBJ" show "$tip" docs/specs/none.md 2>&1)"; rc=$?
  eq "#502 [$SH]: show of a path the commit lacks prints nothing and exits 0" "0:" "$rc:$out"
  # A forged blob, then a forged tree on the path: plain git shows the forged text; show refuses.
  forge_loose "$R" "$blob" "$(git -C "$R" rev-parse "$base:k")"
  eq "  #502 [$SH] (the setup): plain git shows the forged blob" keep "$(git -C "$R" show "$tip:docs/specs/a.md")"
  out="$(cd "$R" && "$SH" "$VERIFY_OBJ" show "$tip" docs/specs/a.md 2>&1)"; rc=$?
  eq "#502 [$SH]: show of a forged blob exits 1" 1 "$rc"
  has "  …naming the forged blob, and printing none of it" "git-verify-objects: the object $blob does not hash to its id" "$out"
  lacks "  …(no forged text)" keep "$out"
  sub="$(git -C "$R" rev-parse "$old:docs/specs")"
  forge_loose "$R" "$sub" "$(git -C "$R" rev-parse "$base:.github")"
  out="$(cd "$R" && "$SH" "$VERIFY_OBJ" show "$old" docs/specs/a.md 2>&1)"; rc=$?
  eq "#502 [$SH]: show through a forged tree on the path exits 1" 1 "$rc"
  has "  …naming the forged tree" "the object $sub does not hash to its id" "$out"
  # A merge whose second parent branches off below the first parent's own parent: the walk from the merge stops at the
  # branch point, which only the first parent's history marks as an ancestor. Read from the re-hashed objects, that
  # history below the first parent is not there, so the walk is given the branch point to stop at.
  R="$2-502m"; git init -q "$R"; git -C "$R" checkout -q -b trunk
  echo 1 >"$R/f"; commit "$R" c1; echo 2 >"$R/f"; commit "$R" c2; base="$(git -C "$R" rev-parse HEAD)"
  git -C "$R" checkout -q -b s; echo s1 >"$R/s"; commit "$R" s1; echo s2 >"$R/s"; commit "$R" s2
  git -C "$R" checkout -q trunk; echo 3 >"$R/f"; commit "$R" c3; echo 4 >"$R/f"; commit "$R" c4; old="$(git -C "$R" rev-parse HEAD)"
  git -C "$R" merge -q --no-edit s >/dev/null; tip="$(git -C "$R" rev-parse HEAD)"
  out="$(cd "$R" && "$SH" "$VERIFY_OBJ" ancestor "$old" "$tip" 2>&1)"; rc=$?
  eq "#502 [$SH]: ancestor <first parent> <merge> exits 0 when the second parent branches off below it" "0:" "$rc:$out"
  out="$(cd "$R" && "$SH" "$VERIFY_OBJ" diff "$old" "$tip" -- --name-only 2>&1)"; rc=$?
  eq "#502 [$SH]: ...and so does diff <first parent> <merge>" "0:s" "$rc:$out"
  # The merge base git gives is an older common ancestor (as a store changed mid-read could make it): the two walks
  # then share the real merge base, and the check refuses. From the old commit, the deleted .github/x.yml drops out.
  m="$T/gvo-mb-$(printf '%s' "$SH" | tr -c 'A-Za-z0-9' '_')"
  R="$2-502b"; git init -q "$R"; git -C "$R" checkout -q -b trunk
  echo r >"$R/README.md"; commit "$R" old; old="$(git -C "$R" rev-parse HEAD)"
  mkdir -p "$R/.github"; echo 'on: push' >"$R/.github/x.yml"; commit "$R" base; base="$(git -C "$R" rev-parse HEAD)"
  git -C "$R" checkout -q -b side; git -C "$R" rm -q .github/x.yml; commit "$R" side; tip="$(git -C "$R" rev-parse HEAD)"
  shim="$(git_shim "$m" merge-base "echo $old; exit 0")"
  eq "  #502 [$SH] (the setup): from the older common ancestor, plain git's diff leaves .github/x.yml out" "" "$(git -C "$R" diff --name-only "$old" "$tip")"
  out="$(cd "$R" && PATH="$shim:$PATH" "$SH" "$VERIFY_OBJ" diff "$base" "$tip" -- --name-only 2>&1)"; rc=$?
  check "  #502 [$SH] (the setup): the merge-base shim ran" test -f "$shim/done"
  eq "#502 [$SH]: a merge base below the newest common ancestor exits 1" 1 "$rc"
  has "  …and names the commit both walks share" "the commit $base is a common ancestor of $base and $tip below none of the merge bases git gave" "$out"
  # #502 review: a forged commit below the merge bases. Planted before the check, it is re-hashed and refused; read
  # only while the objects are listed and swapped back for the re-hash, the re-hashed history does not put the
  # dropped merge base M below A, so the check refuses again.
  R="$2-502c"; git init -q "$R"; crisscross "$R"
  out="$(cd "$R" && "$SH" "$VERIFY_OBJ" diff --per-base "$CC_B1" "$CC_T1" -- --name-only --no-renames 2>&1)"; rc=$?
  eq "#502 review [$SH]: --per-base on a criss-cross history gives each merge base's diff" "0:2 29 .github/workflows/ci.yml a t 2 t" "$rc:$(printf '%s' "$out" | tr '\n' ' ')"
  cp "$(loose_path "$R" "$CC_P")" "$R.p-real"
  forge_below "$R"
  cp "$(loose_path "$R" "$CC_P")" "$R.p-forged"
  out="$(cd "$R" && "$SH" "$VERIFY_OBJ" diff "$CC_B1" "$CC_T1" -- --name-only --no-renames 2>&1)"; rc=$?
  eq "#502 review [$SH]: a commit forged below the merge bases exits 1" 1 "$rc"
  has "  …naming the forged commit" "the object $CC_P does not hash to its id" "$out"
  shim="$(git_shim "$m-502c" pack-objects "rm -f '$(loose_path "$R" "$CC_P")'; cp '$R.p-real' '$(loose_path "$R" "$CC_P")'")"
  out="$(cd "$R" && PATH="$shim:$PATH" "$SH" "$VERIFY_OBJ" diff "$CC_B1" "$CC_T1" -- --name-only --no-renames 2>&1)"; rc=$?
  check "  #502 review [$SH] (the setup): the swap ran" test -f "$shim/done"
  eq "#502 review [$SH]: the same commit swapped back for the re-hash exits 1" 1 "$rc"
  has "  …and says the dropped merge base is below no merge base" "the commit $CC_M, where a walk to the merge bases stops, is not an ancestor of any merge base" "$out"
  # Commits forged while the objects are listed, and swapped back for the re-hash, that hide the newest merge base:
  # O; M on O adds .github/x.yml; X and Y on M; B merges X and O, T merges Y and O and deletes .github/x.yml. The
  # merge base is M. Forged, X and Y name O instead of M, so the listing gives O as the merge base and never lists M;
  # from the re-hashed X and Y the walks need M, which the re-hashed objects lack, and the check refuses.
  R="$2-502h"; git init -q "$R"
  CC_O="$(cc_commit "$R" "$(tree_of "$R" README=r)" O)"
  CC_M="$(cc_commit "$R" "$(tree_of "$R" README=r .github/x.yml=on)" M "$CC_O")"
  base="$(cc_commit "$R" "$(tree_of "$R" README=r .github/x.yml=on a=1)" X "$CC_M")"
  tip="$(cc_commit "$R" "$(tree_of "$R" README=r .github/x.yml=on b=1)" Y "$CC_M")"
  CC_B1="$(cc_commit "$R" "$(tree_of "$R" README=r .github/x.yml=on a=1)" B "$base" "$CC_O")"
  CC_T1="$(cc_commit "$R" "$(tree_of "$R" README=r b=1)" T "$tip" "$CC_O")"
  for c in "$base" "$tip"; do
    cp "$(loose_path "$R" "$c")" "$R.$c.real"
    forge_loose "$R" "$c" "$(git -C "$R" cat-file commit "$c" | sed "s/^parent $CC_M\$/parent $CC_O/" | git -C "$R" hash-object -w -t commit --stdin)"
  done
  eq "  #502 review [$SH] (the setup): with X and Y forged, merge-base --all gives O" "$CC_O" "$(git -C "$R" merge-base --all "$CC_B1" "$CC_T1")"
  shim="$(git_shim "$m-502h" pack-objects "for c in $base $tip; do rm -f \"$R/.git/objects/\${c:0:2}/\${c:2}\"; cp \"$R.\$c.real\" \"$R/.git/objects/\${c:0:2}/\${c:2}\"; done")"
  out="$(cd "$R" && PATH="$shim:$PATH" "$SH" "$VERIFY_OBJ" diff "$CC_B1" "$CC_T1" -- --name-only --no-renames 2>&1)"; rc=$?
  check "  #502 review [$SH] (the setup): the swap ran" test -f "$shim/done"
  eq "  #502 review [$SH] (the setup): after it, plain git's merge base is M" "$CC_M" "$(git -C "$R" merge-base --all "$CC_B1" "$CC_T1")"
  eq "#502 review [$SH]: commits that hid the newest merge base and were swapped back exit 1" 1 "$rc"
  has "  …and name the merge base the re-hashed objects lack" "the re-hashed objects do not hold the commit $CC_M that the walk from $CC_B1 reads" "$out"
  # #502 review round 2: K one-commit branches forked below the merge base and merged into trunk after it put K
  # commits on the boundary. The proof is one walk, down to their common ancestor, whatever K is: three
  # rev-list --boundary calls in all (GIT_TRACE), the main check; the time is a loose second one.
  R="$2-502k"; chain_repo "$R" 300
  out="$(cd "$R" && GIT_TRACE="$R.trace" "$SH" "$VERIFY_OBJ" diff trunk spike/x 2>&1)"; rc=$?
  eq "#502 review [$SH]: diff across 300 branches merged over the merge base exits 0" "0:" "$rc:$out"
  eq "  …with three rev-list --boundary walks, not one per boundary commit" 3 "$(grep -c 'rev-list --boundary' "$R.trace")"
  i=$SECONDS
  (cd "$R" && "$SH" "$VERIFY_OBJ" diff trunk spike/x >/dev/null 2>&1)
  check "  …in at most 5 s (whole seconds, room for a loaded runner; one walk per boundary commit took 7 s)" test $((SECONDS - i)) -le 5
  # In batches of 2 (GVO_OCTOPUS_BATCH), 7 boundary commits below the merge base take 4 octopus calls, and one more
  # combines their 4 answers; the walk goes down to that combined ancestor, so the check still passes.
  R="$2-502o"; chain_repo "$R" 7
  out="$(cd "$R" && GVO_OCTOPUS_BATCH=2 GIT_TRACE="$R.trace" "$SH" "$VERIFY_OBJ" diff trunk spike/x 2>&1)"; rc=$?
  eq "#502 review [$SH]: with octopus batches of 2, diff across 7 merged branches exits 0" "0:" "$rc:$out"
  eq "  …after 5 merge-base --octopus calls (4 batches, then their answers combined)" 5 "$(grep -c 'merge-base --octopus' "$R.trace")"
  eq "  …and still three rev-list --boundary walks" 3 "$(grep -c 'rev-list --boundary' "$R.trace")"
  # The CLI removes its temporary directory when it is terminated (a git that sleeps while packing keeps it busy).
  R="$2-502t"; git init -q "$R"; git -C "$R" checkout -q -b trunk; echo 1 >"$R/f"; commit "$R" one; echo 2 >"$R/f"; commit "$R" two
  mkdir -p "$R.tmp"
  shim="$(git_shim "$m-502t" pack-objects ": >'$R.tmp.started'; sleep 2")"
  ( cd "$R" && PATH="$shim:$PATH" TMPDIR="$R.tmp" exec "$SH" "$VERIFY_OBJ" diff HEAD~1 HEAD -- --name-only ) >/dev/null 2>&1 &
  pid=$!
  i=0; while [ ! -f "$R.tmp.started" ] && [ "$i" -lt 100 ]; do sleep 0.1; i=$((i + 1)); done
  check "  #502 review [$SH] (the setup): the helper is packing" test -f "$R.tmp.started"
  kill -TERM "$pid" 2>/dev/null
  wait "$pid"; rc=$?
  eq "#502 review [$SH]: terminated, the helper exits 143" 143 "$rc"
  eq "  …and leaves no temporary directory behind" "" "$(find "$R.tmp" -mindepth 1 | head -n 1)"
}
for SH in ${SHELLS[@]+"${SHELLS[@]}"}; do t_verify_objects "$SH"; done

# ---------------------------------------------------------------------------
# 6. workflow YAML + configs
# ---------------------------------------------------------------------------
echo "6. workflow YAML and configs"
WF_DIR="$GATES_DIR/github/workflows"
WF_FILES=("$WF_DIR/auto-draft-pr.yml" "$WF_DIR/secret-scan.yml" "$WF_DIR/required-check-skip.yml.example" "$WF_DIR/contained-branch-guard.yml")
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

# CT-IG-37 and the spec-PR amendment: parse the YAML (core/lib/yaml.cjs), never grep, so a commented-out
# line cannot pass. wf_js <file> <js expression over d, the parsed document>.
wf_js() {
  node -e '
    const { parseYaml } = require(process.argv[1]);
    const d = parseYaml(require("fs").readFileSync(process.argv[2], "utf8"));
    process.stdout.write(String(new Function("d", "return (" + process.argv[3] + ")")(d)));' "$CORE/lib/yaml.cjs" "$1" "$2" 2>&1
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

# contained-branch-guard.yml, the YAML contract (CT-IG-50). The structure is parsed (core/lib/yaml.cjs), never
# grepped, so a commented-out line cannot pass. The run: block is extracted with python3-yaml or ruby (yaml_run).
echo "6. contained-branch-guard YAML contract"
GW="$WF_DIR/contained-branch-guard.yml"
GJ='d.jobs["contained-branch-guard"]'
yaml_run() { # <file> <job> -> the job's one run: block on stdout; rc 99 with no parser, 1 unless exactly one
  if python3 -c 'import yaml' >/dev/null 2>&1; then
    python3 -c 'import sys, yaml
d = yaml.safe_load(open(sys.argv[1]))
r = [s["run"] for s in d["jobs"][sys.argv[2]]["steps"] if "run" in s]
sys.exit(1) if len(r) != 1 else sys.stdout.write(r[0])' "$1" "$2"
  elif command -v ruby >/dev/null 2>&1; then
    ruby -ryaml -e 'd = YAML.safe_load(File.read(ARGV[0]), aliases: true)
r = d["jobs"][ARGV[1]]["steps"].map { |s| s["run"] }.compact
exit 1 unless r.length == 1
print r[0]' "$1" "$2"
  else
    return 99
  fi
}
GUARD_RUN="$T/guard-run.sh"
GUARD_OK=0
yaml_run "$GW" contained-branch-guard >"$GUARD_RUN"; grc=$?
if [ "$grc" = 99 ]; then
  if [ "${CI:-}" = true ]; then
    bad "CT-IG-50: CI=true and no YAML parser (python3 yaml or ruby): the guard's run: block cannot be tested"
  else
    echo "  skip guard run: block: neither python3 yaml nor ruby available (under CI=true this fails)"
  fi
elif [ "$grc" = 0 ] && [ -s "$GUARD_RUN" ]; then
  ok "CT-IG-50: the guard job's single run: block extracts"
  GUARD_OK=1
else
  bad "CT-IG-50: the guard job must have exactly one run: step"
fi
if [ "$GUARD_OK" = 1 ]; then
  gr="$(cat "$GUARD_RUN")"
  has "CT-IG-50: the run: block holds the docs-only literal (Architecture § 5)" '^docs/specs/[^/]+\.md$' "$gr"
  has "CT-IG-50: ...and applies it with [[ =~ ]] to each path" '[[ $path =~ $DOCS_ONLY_RE ]]' "$gr"
  # Merge Monster's preflight applies the same rule from the plugin (Architecture § 5): the same literal, no drift.
  mp="$(cat "$CORE/skills/merge-monster/scripts/mm-preflight.sh")"
  has "CT-IG-50: mm-preflight.sh holds the guard's docs-only literal" "DOCS_ONLY_RE='^docs/specs/[^/]+\.md\$'" "$mp"
  # shellcheck disable=SC2016 # the script's own text, matched literally
  has "CT-IG-50: ...and applies it with [[ =~ ]] to each path" '[[ $p =~ $DOCS_ONLY_RE ]]' "$mp"
  lacks "CT-IG-50: no \${{ in the run: block" '${{' "$gr"
  if command -v shellcheck >/dev/null 2>&1; then
    if out="$(shellcheck -s bash -S warning "$GUARD_RUN" 2>&1)"; then
      ok "CT-IG-50: the run: block is shellcheck-clean (-s bash -S warning)"
    else
      bad "CT-IG-50: shellcheck on the run: block" "$out"
    fi
  else
    echo "  skip shellcheck on the guard's run: block: shellcheck not installed"
  fi
fi
if command -v node >/dev/null 2>&1; then
  eq "CT-IG-50: on: is pull_request and merge_group, nothing else" "merge_group pull_request" "$(wf_js "$GW" 'Object.keys(d.on).sort().join(" ")')"
  eq "CT-IG-50: pull_request types are opened, synchronize, reopened, ready_for_review, edited" \
    "opened synchronize reopened ready_for_review edited" "$(wf_js "$GW" 'd.on.pull_request.types.join(" ")')"
  eq "CT-IG-50: pull_request carries only types (no branches, paths or paths-ignore)" "types" "$(wf_js "$GW" 'Object.keys(d.on.pull_request).join(" ")')"
  eq "CT-IG-50: merge_group carries no filter" "null" "$(wf_js "$GW" 'JSON.stringify(d.on.merge_group)')"
  eq "CT-IG-50: never pull_request_target, anywhere in the parsed workflow" 0 "$(wf_js "$GW" '(JSON.stringify(d).match(/_target/g) || []).length')"
  eq "CT-IG-50: one job, keyed and named contained-branch-guard" "contained-branch-guard contained-branch-guard" \
    "$(wf_js "$GW" "Object.keys(d.jobs).join(',') + ' ' + $GJ.name")"
  eq "CT-IG-50: no if: on the job or any step (a skipped job satisfies a required check)" 0 \
    "$(wf_js "$GW" "[$GJ, ...$GJ.steps].filter((x) => 'if' in x).length")"
  eq "CT-IG-50: no draft gate anywhere in the job" 0 "$(wf_js "$GW" "(JSON.stringify($GJ).match(/draft/gi) || []).length")"
  eq "CT-IG-50: workflow permissions are contents: read, nothing else" '{"contents":"read"}' "$(wf_js "$GW" 'JSON.stringify(d.permissions)')"
  eq "CT-IG-50: job permissions are contents: read, nothing else" '{"contents":"read"}' "$(wf_js "$GW" "JSON.stringify($GJ.permissions)")"
  eq "CT-IG-50: exactly one uses:, actions/checkout pinned by a 40-hex SHA" "1 true" \
    "$(wf_js "$GW" "(() => { const u = $GJ.steps.filter((s) => s.uses); return u.length + ' ' + /^actions\\/checkout@[0-9a-f]{40}\$/.test(u[0].uses); })()")"
  eq "CT-IG-50: checkout with fetch-depth: 0 and persist-credentials: false" "0 false" \
    "$(wf_js "$GW" "(() => { const w = $GJ.steps.find((s) => s.uses).with; return w['fetch-depth'] + ' ' + w['persist-credentials']; })()")"
  eq "CT-IG-50: no \${{ in any run:" 0 "$(wf_js "$GW" "$GJ.steps.filter((s) => s.run && s.run.includes('\${{')).length")"
  eq "CT-IG-50: the ref and SHAs reach the run: only through env:" "BASE_SHA EVENT_NAME HEAD_REF HEAD_SHA" \
    "$(wf_js "$GW" "Object.keys($GJ.steps.find((s) => s.run).env).sort().join(' ')")"
  eq "CT-IG-50: the run: step is bash (the runner adds -eo pipefail, as 6b does)" bash "$(wf_js "$GW" "$GJ.steps.find((s) => s.run).shell")"
  n_guard=0
  for f in "$WF_DIR"/*; do
    c="$(wf_js "$f" 'Object.entries(d.jobs || {}).filter(([k, j]) => k === "contained-branch-guard" || (j && j.name === "contained-branch-guard")).length')"
    case "$c" in '' | *[!0-9]*) c=99 ;; esac
    n_guard=$((n_guard + c))
  done
  eq "CT-IG-50: the contained-branch-guard job is unique across github/workflows/" 1 "$n_guard"
fi

# ---------------------------------------------------------------------------
# 6b. contained-branch-guard: the extracted run: block, run the way the runner runs it (bash --noprofile
#     --norc -eo pipefail) in temp repos with BASE_SHA, HEAD_SHA, HEAD_REF and EVENT_NAME, under every bash.
#     Every rule has a row that would pass if the rule were removed.
# ---------------------------------------------------------------------------
MK="PRO""TO"   # the marker word, assembled: no line of this file may match the marker pattern
NL=$'\n'
G_N=0
g_new() { # [allow-file content]: a fresh repo with one base commit; sets GR and GB
  G_N=$((G_N + 1)); GR="$T/guard-$SHNAME-$G_N"
  git init -q "$GR"; mkdir -p "$GR/src" "$GR/docs/specs"
  echo 'export const a = 1;' >"$GR/src/a.ts"; echo '# old' >"$GR/docs/specs/old.md"; echo '# r' >"$GR/README.md"
  if [ $# -gt 0 ]; then mkdir -p "$GR/.github"; printf '%s\n' "$1" >"$GR/.github/contained-branch-guard.allow"; fi
  commit "$GR" base; GB="$(git -C "$GR" rev-parse HEAD)"
}
g_head() { commit "$GR" head; GH="$(git -C "$GR" rev-parse HEAD)"; }   # commit the working tree as the PR head
add_line() { printf '%s\n' "$2" >>"$GR/$1"; }
run_guard() { # <event> <head ref> [base sha] [head sha]; sets GOUT and GRC. Runs in the head's checkout.
  GOUT="$(cd "$GR" && env EVENT_NAME="$1" HEAD_REF="$2" BASE_SHA="${3-$GB}" HEAD_SHA="${4-$GH}" \
    "$SH" --noprofile --norc -eo pipefail "$GUARD_RUN" 2>&1)"
  GRC=$?
}
tail_of() { printf '%s' "$GOUT" | tail -n 8 | tr '\n' '~'; }
g_pass() { if [ "$GRC" = 0 ]; then ok "$1"; else bad "$1" "rc $GRC: $(tail_of)"; fi; }
g_fail() { # <desc> <needle>: a rule failure: rc 1, the needle printed, and the run did not fail closed
  if [ "$GRC" != 1 ]; then bad "$1" "rc $GRC (want 1): $(tail_of)"
  else case "$GOUT" in *"fail closed"*) bad "$1" "failed closed, not on the rule: $(tail_of)" ;; *) has "$1" "$2" "$GOUT" ;; esac; fi
}
g_closed() { # <desc> <reason>: a fail-closed run: rc 2 and "fail closed: <reason>" printed
  if [ "$GRC" = 2 ]; then has "$1" "fail closed: $2" "$GOUT"; else bad "$1" "rc $GRC (want 2): $(tail_of)"; fi
}
outside_block() { # the lines of $GOUT outside the ::stop-commands:: block
  printf '%s\n' "$GOUT" | awk '
    !on && /^::stop-commands::[0-9a-f]+$/ { on = 1; tok = "::" substr($0, 18) "::"; next }
    on && $0 == tok { on = 0; next }
    !on { print }'
}
foreign_outside() { outside_block | grep -vE '^(::error title=contained-branch-guard::|contained-branch-guard: (PASS|FAIL)$)'; }

t_guard() {
  local zw rlo m glob row nl_path P
  zw="$(printf '\342\200\213')"    # U+200B ZERO WIDTH SPACE (a format character)
  rlo="$(printf '\342\200\256')"   # U+202E RIGHT-TO-LEFT OVERRIDE
  m="// ${MK}(fake-auth): skip the real check"

  # CT-IG-47: docs-only heads (NA-IG-2). Of the spec's ten rows only the first passes.
  g_new; echo '# x' >"$GR/docs/specs/x.md"; g_head; run_guard pull_request spike/x
  g_pass "CT-IG-47 [$SH]: spike/x + docs/specs/x.md passes"
  g_new; add_line src/a.ts 'export const b = 2;'; g_head
  run_guard pull_request proto/x; g_fail "CT-IG-47 [$SH]: proto/x + src/a.ts fails, naming NA-IG-2" NA-IG-2
  run_guard pull_request spec/x; g_fail "CT-IG-47 [$SH]: spec/x + src/a.ts fails, naming NA-IG-2" NA-IG-2
  run_guard pull_request Proto/X; g_fail "CT-IG-47 [$SH]: Proto/X + src/a.ts fails (the prefix is case-insensitive)" NA-IG-2
  run_guard pull_request SPIKE/x; g_fail "CT-IG-47 [$SH]: SPIKE/x + src/a.ts fails" NA-IG-2
  run_guard pull_request feature/x; g_pass "CT-IG-47 control [$SH]: feature/x + src/a.ts passes (the rule follows the head name)"
  run_guard pull_request spikes/x; g_pass "CT-IG-47 control [$SH]: spikes/x is not a contained head"
  g_new; git -C "$GR" mv src/a.ts docs/specs/a.md; g_head; run_guard pull_request spike/x
  g_fail "CT-IG-47 [$SH]: renaming src/a.ts to docs/specs/a.md fails, naming NA-IG-2 (both sides count)" NA-IG-2
  has "  …and the old side, src/a.ts" "NA-IG-2: src/a.ts" "$GOUT"
  g_new; git -C "$GR" rm -q src/a.ts; g_head; run_guard pull_request proto/x
  g_fail "CT-IG-47 [$SH]: deleting src/a.ts fails, naming NA-IG-2" NA-IG-2
  g_new; mkdir -p "$GR/docs/specs/a"; echo '# b' >"$GR/docs/specs/a/b.md"; g_head; run_guard pull_request spike/x
  g_fail "CT-IG-47 [$SH]: a nested docs/specs/a/b.md fails, naming NA-IG-2" NA-IG-2
  g_new; ln -s ../../README.md "$GR/docs/specs/x.md"; g_head; run_guard pull_request spike/x
  g_fail "CT-IG-47 [$SH]: docs/specs/x.md as a symlink fails, naming NA-IG-2" NA-IG-2
  has "  …for its mode, 120000" "120000" "$GOUT"
  g_new; git -C "$GR" update-index --add --cacheinfo "160000,$GB,docs/specs/sub.md"; git -C "$GR" commit -q -m sub
  GH="$(git -C "$GR" rev-parse HEAD)"; run_guard pull_request spike/x
  g_fail "CT-IG-47 [$SH]: a submodule at docs/specs/sub.md fails, naming NA-IG-2" NA-IG-2
  has "  …for its mode, 160000" "160000" "$GOUT"
  g_new; git -C "$GR" checkout -q -b agent/5-y; echo 'export const y = 1;' >"$GR/src/y.ts"; commit "$GR" agent
  GB="$(git -C "$GR" rev-parse HEAD)"; git -C "$GR" checkout -q -b proto/x
  add_line src/a.ts 'export const p = 1;'; g_head; run_guard pull_request proto/x
  g_fail "CT-IG-47 [$SH]: proto/x into base agent/5-y fails, naming NA-IG-2 (whatever the base)" NA-IG-2
  # The diff is <base>...<head>: a base that moved on after the head forked brings none of its own changes in.
  g_new; git -C "$GR" checkout -q -b spike/x; echo '# x' >"$GR/docs/specs/x.md"; g_head
  git -C "$GR" checkout -q main; echo 'export const m = 1;' >"$GR/src/moved.ts"; commit "$GR" moved-on
  run_guard pull_request spike/x "$(git -C "$GR" rev-parse HEAD)" "$GH"
  g_pass "CT-IG-47 [$SH]: spike/x adding a spec passes against a base that changed src/ after the fork (three dots)"
  # Exactly one merge base. A criss-cross history (main merged spike/x, spike/x then merged main's older tip and
  # reverted it) has two, and a three-dot diff against either one would miss the revert: fail closed, both rules.
  g_new; echo 'const v = "c";' >"$GR/src/f.ts"; commit "$GR" R0; local r0; r0="$(git -C "$GR" rev-parse HEAD)"
  echo 'const v = "d";' >"$GR/src/f.ts"; commit "$GR" M1; local m1; m1="$(git -C "$GR" rev-parse HEAD)"
  git -C "$GR" checkout -q -b spike/x "$r0"; echo '# s' >"$GR/docs/specs/s.md"; commit "$GR" S1
  git -C "$GR" checkout -q main; git -C "$GR" merge -q --no-ff -m M2 spike/x; local m2; m2="$(git -C "$GR" rev-parse HEAD)"
  git -C "$GR" checkout -q spike/x; git -C "$GR" merge -q --no-ff --no-commit "$m1" >/dev/null 2>&1
  echo 'const v = "c";' >"$GR/src/f.ts"; echo "$m" >"$GR/src/g.ts"; commit "$GR" S2; GH="$(git -C "$GR" rev-parse HEAD)"
  eq "CT-IG-47 [$SH]: the criss-cross fixture has two merge bases" 2 "$(git -C "$GR" merge-base --all "$m2" "$GH" | wc -l | tr -d ' ')"
  run_guard pull_request spike/x "$m2" "$GH"
  g_closed "CT-IG-47 [$SH]: two merge bases fail closed on a docs-only head (a reverted src/ change cannot pass)" multiple_merge_bases
  run_guard pull_request feature/x "$m2" "$GH"
  g_closed "CT-IG-48 [$SH]: two merge bases fail closed for the marker scan too" multiple_merge_bases
  run_guard merge_group "" "$m2" "$GH"
  g_closed "CT-IG-49 [$SH]: ...and on merge_group" multiple_merge_bases

  # CT-IG-48: the marker scan on every head (feature/x, adding in src/). Fail x4 ...
  g_new; add_line src/a.ts "$m"; g_head; run_guard pull_request feature/x
  g_fail "CT-IG-48 [$SH]: the canonical marker with text after the colon fails" "marker: src/a.ts line(s) 2"
  for row in "Pro""to(x): y|the mixed-case word" "${MK} (x): y|a space before the parenthesis" \
      "PR${zw}OTO(x): y|U+200B inside the word" "${MK}(Fake-1): y|an upper-case slug"; do
    g_new; add_line src/a.ts "${row%%|*}"; g_head; run_guard pull_request feature/x
    g_fail "CT-IG-48 [$SH]: ${row#*|} fails" "marker: src/a.ts"
  done
  # ... pass x6, plus a boundary control.
  for row in "${MK}(x):|nothing after the colon" "${MK}(x):   |only spaces after the colon" "def to_proto(self):|def to_proto(self):" \
      "x = toProto(x)|toProto(x)" "${MK}(<slug>):|the doc form" "to_${MK}(x): y|a word character before the word"; do
    g_new; add_line src/a.ts "${row%%|*}"; g_head; run_guard pull_request feature/x
    g_pass "CT-IG-48 [$SH]: ${row#*|} passes"
  done
  g_new; add_line docs/specs/old.md "$m"; echo '# x' >"$GR/docs/specs/x.md"; add_line docs/specs/x.md "$m"; g_head
  run_guard pull_request feature/x; g_pass "CT-IG-48 [$SH]: a marker in docs/specs/x.md passes"
  g_new 'src/fixtures/**'; mkdir -p "$GR/src/fixtures"; echo "$m" >"$GR/src/fixtures/m.ts"; g_head
  run_guard pull_request feature/x; g_pass "CT-IG-48 [$SH]: a marker under a base allow glob (src/fixtures/**) passes"
  add_line src/a.ts "$m"; g_head; run_guard pull_request feature/x
  g_fail "CT-IG-48 control [$SH]: ...while the same marker in src/a.ts fails" "marker: src/a.ts"
  lacks "  …and the allowed file is not reported" "src/fixtures/m.ts" "$GOUT"
  # ... fail: the allow file is read from the base, so a PR cannot allow its own marker.
  g_new; mkdir -p "$GR/.github"; echo 'src/**' >"$GR/.github/contained-branch-guard.allow"; add_line src/a.ts "$m"; g_head
  run_guard pull_request feature/x; g_fail "CT-IG-48 [$SH]: an allow glob and a marker added in one PR fail" "marker: src/a.ts"
  # ... fail allow_file_too_broad, and a narrow glob is not.
  for glob in '**' '*' '**/*' '*/**'; do
    g_new "$glob"; add_line src/a.ts 'export const b = 2;'; g_head; run_guard pull_request feature/x
    g_fail "CT-IG-48 [$SH]: base allow file '$glob' fails allow_file_too_broad" allow_file_too_broad
  done
  g_new "# comment${NL}src/fixtures/**${NL}"; add_line src/a.ts 'export const b = 2;'; g_head; run_guard pull_request feature/x
  g_pass "CT-IG-48 control [$SH]: a comment and a narrow glob are not too broad"
  # ... a glob whose first segment is not a plain literal is too broad even when it misses some paths: each of
  #     these would hide the markers in src/a.ts and lib/deep/er/x.ts, and both are still reported.
  for glob in '[a-z]*/**' '[!.]*/**' '**/*.*' '**/*.ts' '../**' 'src/../**' '/src/**' 'src//**'; do
    g_new "$glob"; mkdir -p "$GR/lib/deep/er"; echo "$m" >"$GR/lib/deep/er/x.ts"; add_line src/a.ts "$m"; g_head
    run_guard pull_request feature/x
    g_fail "CT-IG-48 [$SH]: base allow glob '$glob' fails allow_file_too_broad" allow_file_too_broad
    has "  …and the markers it would hide are still found" "marker: lib/deep/er/x.ts" "$GOUT"
  done
  g_new '.github/fixtures/**'; mkdir -p "$GR/.github/fixtures"; echo "$m" >"$GR/.github/fixtures/m.ts"; g_head; run_guard pull_request feature/x
  g_pass "CT-IG-48 control [$SH]: a dotted literal first segment (.github/fixtures/**) is narrow"
  # ... fail: the allow file never relaxes the docs-only rule.
  g_new 'src/**'; add_line src/a.ts 'export const b = 2;'; g_head; run_guard pull_request proto/x
  g_fail "CT-IG-48 [$SH]: allow glob src/** on head proto/x fails the docs-only rule" NA-IG-2
  # Only added lines count, a .gitattributes in the PR cannot hide a file, a rename is all new lines, and
  # content that looks like a diff header does not desync the hunk walk.
  g_new; add_line src/a.ts "$m"; commit "$GR" base2; GB="$(git -C "$GR" rev-parse HEAD)"
  add_line src/a.ts 'export const c = 3;'; g_head; run_guard pull_request feature/x
  g_pass "CT-IG-48 [$SH]: a marker already on the base, untouched by the PR, passes (added lines only)"
  g_new; printf '*.ts -diff\n' >"$GR/.gitattributes"; add_line src/a.ts "$m"; g_head; run_guard pull_request feature/x
  g_fail "CT-IG-48 [$SH]: a PR's .gitattributes marking *.ts -diff does not hide the marker (--text)" "marker: src/a.ts"
  g_new; git -C "$GR" mv src/a.ts src/b.ts; add_line src/b.ts "$m"; g_head; run_guard pull_request feature/x
  g_fail "CT-IG-48 [$SH]: a rename that adds a marker fails" "marker: src/b.ts"
  g_new; printf '%s\r\n' "$m" >>"$GR/src/a.ts"; g_head; run_guard pull_request feature/x
  g_fail "CT-IG-48 [$SH]: a marker on a CRLF line fails" "marker: src/a.ts"
  g_new; printf '%s\n' '++ b/src/z.ts' '@@ -1 +1 @@' '-x' "$m" >>"$GR/src/a.ts"; g_head; run_guard pull_request feature/x
  g_fail "CT-IG-48 [$SH]: added lines shaped like diff headers do not hide the marker after them" "marker: src/a.ts line(s) 5"

  # CT-IG-49: nothing from the PR executes, and every untrusted path prints inside the block.
  g_new; echo '# x' >"$GR/docs/specs/x.md"; g_head
  # shellcheck disable=SC2016 # the $( ) is the payload, never expanded here
  run_guard pull_request 'proto/$(touch pwned)'
  g_pass "CT-IG-49 [$SH]: HEAD_REF proto/\$(touch pwned) with a spec-only change passes (rc from the rules alone)"
  check "CT-IG-49 [$SH]: ...and no pwned file exists" test ! -e "$GR/pwned"
  g_new; add_line src/a.ts 'export const b = 2;'; g_head
  # shellcheck disable=SC2016
  run_guard pull_request 'proto/$(touch pwned)'; g_fail "CT-IG-49 [$SH]: ...and with a src/ change fails NA-IG-2" NA-IG-2
  # shellcheck disable=SC2016
  run_guard pull_request 'feat/`id`'; g_pass "CT-IG-49 [$SH]: HEAD_REF feat/\`id\` with a src/ change passes"
  lacks "  …and id never ran" "uid=" "$GOUT"
  # shellcheck disable=SC2016
  run_guard pull_request 'feat/`touch pwned`$(touch pwned)'; g_pass "CT-IG-49 [$SH]: backticks and \$( ) together pass on a feature head"
  check "CT-IG-49 [$SH]: ...and no pwned file exists anywhere" test ! -e "$GR/pwned" -a ! -e "$T/pwned"
  nl_path="src/n${NL}::warning::nl.ts"
  g_new; echo x >"$GR/$nl_path"; echo x >"$GR/::error::x"; g_head; run_guard pull_request proto/x
  g_fail "CT-IG-49 [$SH]: a path with a newline and a path named ::error::x fail NA-IG-2 on proto/x" NA-IG-2
  has "  …the newline path is listed, escaped, inside the block" 'nl.ts' "$GOUT"
  has "  …the ::error::x path is listed inside the block" 'NA-IG-2: ::error::x' "$GOUT"
  lacks "CT-IG-49 [$SH]: neither path prints outside the ::stop-commands:: block" '::warning::nl' "$(outside_block)"
  lacks "  …nor ::error::x" '::error::x' "$(outside_block)"
  eq "  …outside the block only the guard's own lines print" "" "$(foreign_outside)"
  eq "  …the block opens once and is closed" "1 1" \
    "$(printf '%s\n' "$GOUT" | grep -c '^::stop-commands::') $(printf '%s\n' "$GOUT" | grep -cxE '::[0-9a-f]{32}::')"
  g_new; echo "$m" >"$GR/src/${rlo}evil.ts"; echo "$m" >"$GR/--output=pwned2"; g_head; run_guard pull_request feature/x
  g_fail "CT-IG-49 [$SH]: markers in src/<U+202E>evil.ts and --output=pwned2 fail" "marker: --output=pwned2"
  check "  …a leading-dash path is never an option (no pwned2 file)" test ! -e "$GR/pwned2"
  lacks "  …a format character never reaches the log raw (paths print escaped)" "$rlo" "$GOUT"
  eq "  …outside the block only the guard's own lines print" "" "$(foreign_outside)"
  g_new; printf 'package Encode; die "planted Encode.pm loaded\\n";\n' >"$GR/Encode.pm"; add_line src/a.ts "$m"; g_head
  GOUT="$(cd "$GR" && env PERL_USE_UNSAFE_INC=1 PERL5LIB=. EVENT_NAME=pull_request HEAD_REF=feature/x BASE_SHA="$GB" HEAD_SHA="$GH" \
    "$SH" --noprofile --norc -eo pipefail "$GUARD_RUN" 2>&1)"; GRC=$?
  g_fail "CT-IG-49 [$SH]: a perl module in the PR checkout is never loaded, even with PERL5LIB=. and PERL_USE_UNSAFE_INC=1" "marker: src/a.ts"
  lacks "  …it never ran" "planted Encode.pm" "$GOUT"
  # Git's own stderr goes into the block too: with GIT_TRACE on, git echoes each argv, paths included, on stderr.
  g_new; echo "$m" >"$GR/::error::trace.ts"; g_head
  GOUT="$(cd "$GR" && env GIT_TRACE=1 EVENT_NAME=pull_request HEAD_REF=feature/x BASE_SHA="$GB" HEAD_SHA="$GH" \
    "$SH" --noprofile --norc -eo pipefail "$GUARD_RUN" 2>"$T/guard-stderr-$SHNAME")"; GRC=$?
  g_fail "CT-IG-49 [$SH]: with GIT_TRACE=1 the marker in ::error::trace.ts still fails" "marker: ::error::trace.ts"
  has "  …git's trace (it names the path) was printed" "trace:" "$GOUT"
  eq "CT-IG-49 [$SH]: the guard writes nothing to stderr: git's messages stay inside the block" "" "$(cat "$T/guard-stderr-$SHNAME")"
  eq "  …and outside the block only the guard's own lines print" "" "$(foreign_outside)"
  # A truncated patch is a parse error, never a pass: a git that drops the last line of every -U0 patch.
  mkdir -p "$T/trunc-git-$SHNAME"
  printf '#!/bin/sh\ncase " $* " in *" -U0 "*) "$REAL_GIT" "$@" | sed '"'"'$d'"'"'; exit 0 ;; esac\nexec "$REAL_GIT" "$@"\n' >"$T/trunc-git-$SHNAME/git"
  chmod +x "$T/trunc-git-$SHNAME/git"
  g_new; add_line src/a.ts "$m"; add_line src/a.ts 'export const z = 9;'; g_head
  GOUT="$(cd "$GR" && env REAL_GIT="$(command -v git)" PATH="$T/trunc-git-$SHNAME:$PATH" EVENT_NAME=pull_request HEAD_REF=feature/x \
    BASE_SHA="$GB" HEAD_SHA="$GH" "$SH" --noprofile --norc -eo pipefail "$GUARD_RUN" 2>&1)"; GRC=$?
  g_closed "CT-IG-49 [$SH]: a truncated -U0 patch fails closed" scan_parse_error
  # The allow file must be a regular file on the base: a symlink whose target text reads as a glob is not one.
  g_new; mkdir -p "$GR/.github"; ln -s 'src/**' "$GR/.github/contained-branch-guard.allow"; commit "$GR" symlink-allow
  GB="$(git -C "$GR" rev-parse HEAD)"; add_line src/a.ts "$m"; g_head; run_guard pull_request feature/x
  g_closed "CT-IG-49 [$SH]: a base allow file that is a symlink fails closed" allow_file_unreadable
  g_new; mkdir -p "$GR/.github/contained-branch-guard.allow"; echo 'src/**' >"$GR/.github/contained-branch-guard.allow/x"
  commit "$GR" dir-allow; GB="$(git -C "$GR" rev-parse HEAD)"; add_line src/a.ts "$m"; g_head; run_guard pull_request feature/x
  g_closed "CT-IG-49 [$SH]: a base allow file that is a directory fails closed" allow_file_unreadable
  # fail closed
  g_new; add_line src/a.ts 'export const b = 2;'; g_head
  run_guard pull_request feature/x ""; g_closed "CT-IG-49 [$SH]: an empty BASE_SHA fails closed" bad_base_sha
  run_guard pull_request feature/x "$GB" ""; g_closed "CT-IG-49 [$SH]: an empty HEAD_SHA fails closed" bad_head_sha
  run_guard pull_request feature/x "--output=$GR/pwned3"; g_closed "CT-IG-49 [$SH]: a BASE_SHA that reads as an option fails closed" bad_base_sha
  check "  …and was never passed to git (no pwned3 file)" test ! -e "$GR/pwned3"
  run_guard pull_request feature/x "$(printf '%040d' 7)"; g_closed "CT-IG-49 [$SH]: a BASE_SHA missing from the repo fails closed" base_commit_missing
  run_guard pull_request ""; g_closed "CT-IG-49 [$SH]: a pull_request with an empty head ref fails closed" empty_head_ref
  run_guard push feature/x; g_closed "CT-IG-49 [$SH]: an unknown event fails closed" unknown_event
  git -C "$GR" checkout -q --orphan lonely; git -C "$GR" rm -rqf . >/dev/null; echo z >"$GR/z.txt"; commit "$GR" lonely
  run_guard pull_request feature/x "$GB" "$(git -C "$GR" rev-parse HEAD)"
  g_closed "CT-IG-49 [$SH]: unrelated histories (no merge base) fail closed" no_merge_base
  P="$T/noperl-$SHNAME"; mkdir -p "$P"
  for tool in git od tr mktemp rm; do ln -sf "$(command -v "$tool")" "$P/$tool"; done
  GOUT="$(cd "$GR" && env PATH="$P" EVENT_NAME=pull_request HEAD_REF=feature/x BASE_SHA="$GB" HEAD_SHA="$GH" \
    "$SH" --noprofile --norc -eo pipefail "$GUARD_RUN" 2>&1)"; GRC=$?
  g_closed "CT-IG-49 [$SH]: a missing tool (perl) fails closed" missing_tool_perl
  # merge_group: only the marker scan runs.
  g_new; add_line src/a.ts 'export const b = 2;'; g_head
  run_guard merge_group ""; g_pass "CT-IG-49 [$SH]: merge_group, empty head ref, a src/a.ts change passes (path rule skipped)"
  run_guard merge_group proto/x; g_pass "CT-IG-49 [$SH]: merge_group skips the path rule even if a head ref is set"
  add_line src/a.ts "$m"; g_head; run_guard merge_group ""
  g_fail "CT-IG-49 [$SH]: merge_group with an added marker fails" "marker: src/a.ts"

  # CT-IG-77 (NA-IG-3, harden in place): proto/x holds 3 commits and one marker. agent/9-x is cut from the default branch
  # and takes the files with git --literal-pathspecs checkout <final_sha> -- <paths> as a new commit: no proto/x commit is
  # an ancestor of its head, the guard fails while the marker remains and passes once it is removed. A branch that merges
  # proto/x instead is the control: its head does hold proto/x's history.
  local final c paths
  g_new
  git -C "$GR" checkout -q -b proto/x
  echo 'export const p = 1;' >"$GR/src/p.ts"; commit "$GR" p1
  add_line src/p.ts "$m"; commit "$GR" p2
  echo 'export const q = 3;' >"$GR/src/q.ts"; echo '# brief' >"$GR/docs/specs/x.md"; commit "$GR" p3
  final="$(git -C "$GR" rev-parse HEAD)"
  eq "CT-IG-77 [$SH]: proto/x has 3 commits" 3 "$(git -C "$GR" rev-list --count "$GB..$final")"
  git -C "$GR" checkout -q -b agent/9-x "$GB"
  paths="$(git -C "$GR" diff --name-only "$GB" "$final" -- src)"
  # shellcheck disable=SC2086 # the paths are this test's own fixed names, split on purpose
  git -C "$GR" --literal-pathspecs checkout "$final" -- $paths
  g_head
  for c in $(git -C "$GR" rev-list "$GB..$final"); do
    if git -C "$GR" merge-base --is-ancestor "$c" "$GH"; then bad "CT-IG-77 [$SH]: proto/x commit $c is an ancestor of the hardened head"; else ok "CT-IG-77 [$SH]: proto/x commit ${c:0:12} is not an ancestor of the hardened head"; fi
  done
  eq "CT-IG-77 [$SH]: the hardened head is one commit on the default branch" "$GB" "$(git -C "$GR" rev-parse "$GH^")"
  run_guard pull_request agent/9-x; g_fail "CT-IG-77 [$SH]: the hardened head fails the guard while the marker remains" "marker: src/p.ts"
  echo 'export const p = 1;' >"$GR/src/p.ts"; g_head
  run_guard pull_request agent/9-x; g_pass "CT-IG-77 [$SH]: ...and passes once the marker is removed"
  if git -C "$GR" merge-base --is-ancestor "$final" "$GH"; then bad "CT-IG-77 [$SH]: final_sha is an ancestor after the fix"; else ok "CT-IG-77 [$SH]: final_sha is still no ancestor after the fix"; fi
  git -C "$GR" checkout -q -b agent/10-x "$GB"; git -C "$GR" merge -q --no-ff -m merge proto/x
  check "CT-IG-77 control [$SH]: a branch that merges proto/x holds final_sha (the ancestry check can fail)" git -C "$GR" merge-base --is-ancestor "$final" HEAD
  # #398 review M2: harden in place removes the files the prototype deleted with git --literal-pathspecs rm, so a name
  # such as src/[id].ts never matches src/i.ts and src/d.ts as a glob. The control: a plain git rm does remove them.
  local hr
  hr="$(mktemp -d "$T/harden-rm.XXXXXX")"
  git init -q "$hr"; mkdir -p "$hr/src"
  echo a >"$hr/src/[id].ts"; echo b >"$hr/src/i.ts"; echo c >"$hr/src/d.ts"; commit "$hr" base
  git -C "$hr" --literal-pathspecs rm -q -- 'src/[id].ts'
  eq "CT-IG-77 [$SH]: git --literal-pathspecs rm removes only src/[id].ts" "src/d.ts src/i.ts" "$(git -C "$hr" ls-files | tr '\n' ' ' | sed 's/ $//')"
  git -C "$hr" reset -q --hard
  git -C "$hr" rm -q -- 'src/[id].ts'
  eq "CT-IG-77 control [$SH]: a plain git rm of the same name removes the glob's matches too" "" "$(git -C "$hr" ls-files)"
}

if [ "$GUARD_OK" = 1 ] && command -v perl >/dev/null 2>&1; then
  for SH in ${SHELLS[@]+"${SHELLS[@]}"}; do
    SHNAME="$(printf '%s' "$SH" | tr -c 'A-Za-z0-9' '_')"
    echo "6b. contained-branch-guard run: block [$SH]"
    t_guard
  done
elif [ "$GUARD_OK" = 1 ]; then
  if [ "${CI:-}" = true ]; then bad "CT-IG-47: CI=true and no perl: the guard's run: block cannot be tested"; else echo "  skip 6b: perl not installed"; fi
fi

# ---------------------------------------------------------------------------
# 6c. secret-scan.yml (CT-IG-53, NA-IG-4): the YAML contract, then the extracted range step run the way the
#     runner runs it (bash --noprofile --norc -eo pipefail) with a temp GITHUB_OUTPUT, under every bash, in a
#     clone whose origin's default branch is trunk.
# ---------------------------------------------------------------------------
echo "6c. secret-scan range"
SS="$WF_DIR/secret-scan.yml"
if command -v node >/dev/null 2>&1; then
  eq "CT-IG-53: push: carries no filter at all (no branches, branches-ignore, tags or paths)" "null" "$(wf_js "$SS" 'JSON.stringify(d.on.push)')"
  eq "CT-IG-53: pull_request keeps its branches filter (PR ranges unchanged)" '{"branches":["main"]}' "$(wf_js "$SS" 'JSON.stringify(d.on.pull_request)')"
  # shellcheck disable=SC2016 # a literal ${{ is the needle
  eq "CT-IG-53: no \${{ in any run:" 0 "$(wf_js "$SS" 'd.jobs.gitleaks.steps.filter((s) => s.run && s.run.includes("${{")).length')"
  eq "CT-IG-53: the ref, the default branch and the SHAs reach the range step only through env:" \
    "DEFAULT_BRANCH EVENT_NAME PR_BASE_SHA PR_HEAD_SHA PUSH_AFTER PUSH_BEFORE PUSH_REF" \
    "$(wf_js "$SS" 'Object.keys(d.jobs.gitleaks.steps.find((s) => s.id === "range").env).sort().join(" ")')"
  eq "CT-IG-53: the gitleaks step skips only on the range step's skip output (a deleted ref)" "\${{ steps.range.outputs.skip != 'true' }}" \
    "$(wf_js "$SS" 'd.jobs.gitleaks.steps.find((s) => s.name === "Run gitleaks").if')"
fi
yaml_step_run() { # <file> <job> <step id> -> that step's run: block; rc 99 with no parser
  if python3 -c 'import yaml' >/dev/null 2>&1; then
    python3 -c 'import sys, yaml
d = yaml.safe_load(open(sys.argv[1]))
r = [s["run"] for s in d["jobs"][sys.argv[2]]["steps"] if s.get("id") == sys.argv[3] and "run" in s]
sys.exit(1) if len(r) != 1 else sys.stdout.write(r[0])' "$1" "$2" "$3"
  elif command -v ruby >/dev/null 2>&1; then
    ruby -ryaml -e 'd = YAML.safe_load(File.read(ARGV[0]), aliases: true)
r = d["jobs"][ARGV[1]]["steps"].select { |s| s["id"] == ARGV[2] }.map { |s| s["run"] }.compact
exit 1 unless r.length == 1
print r[0]' "$1" "$2" "$3"
  else
    return 99
  fi
}
RANGE_RUN="$T/range-run.sh"
RANGE_OK=0
yaml_step_run "$SS" gitleaks range >"$RANGE_RUN"; rrc=$?
if [ "$rrc" = 99 ]; then
  if [ "${CI:-}" = true ]; then bad "CT-IG-53: CI=true and no YAML parser: the range step cannot be tested"; else echo "  skip 6c: neither python3 yaml nor ruby available"; fi
elif [ "$rrc" = 0 ] && [ -s "$RANGE_RUN" ]; then
  ok "CT-IG-53: the range step's run: block extracts"
  RANGE_OK=1
  # shellcheck disable=SC2016 # a literal ${{ is the needle
  lacks "CT-IG-53: no \${{ in the range step" '${{' "$(cat "$RANGE_RUN")"
  if command -v shellcheck >/dev/null 2>&1; then
    if out="$(shellcheck -s bash "$RANGE_RUN" 2>&1)"; then ok "CT-IG-53: the range step is shellcheck-clean (default severity)"; else bad "CT-IG-53: shellcheck on the range step" "$out"; fi
  fi
else
  bad "CT-IG-53: the gitleaks job must have exactly one run: step with id range"
fi

ZERO40="0000000000000000000000000000000000000000"
# run_range <env...>: sets ROUT, RRC and RLOG (the log_opts line written to GITHUB_OUTPUT, or "")
run_range() {
  local o="$T/ghout-$SHNAME"; : >"$o"
  ROUT="$(cd "$SR" && env -i PATH="$PATH" HOME="$HOME" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL="$GIT_CONFIG_GLOBAL" \
    GITHUB_OUTPUT="$o" "$@" "$SH" --noprofile --norc -eo pipefail "$RANGE_RUN" 2>&1)"; RRC=$?
  RLOG="$(sed -n 's/^log_opts=//p' "$o")"
  RSKIP="$(sed -n 's/^skip=//p' "$o")"
}
in_range() { # <range> -> the commits git log would read, one SHA per line
  local r="${1% --no-merges}"
  git -C "$SR" rev-list "${r}"
}
t_secret_range() {
  local O="$T/ss-origin-$SHNAME.git" W="$T/ss-work-$SHNAME" t1 t2 s1 s2 s3 old p3 lone n
  SR="$T/ss-clone-$SHNAME"
  git init -q --bare "$O"; git -C "$O" symbolic-ref HEAD refs/heads/trunk
  git init -q "$W"; git -C "$W" checkout -q -b trunk
  echo t1 >"$W/f"; commit "$W" T1; t1="$(git -C "$W" rev-parse HEAD)"
  git -C "$W" remote add origin "$O"
  # spike/x: three commits off T1, the middle one carrying the "secret"
  git -C "$W" checkout -q -b spike/x
  echo s1 >"$W/s1"; commit "$W" S1; s1="$(git -C "$W" rev-parse HEAD)"
  echo 'AWS_SECRET=fake' >"$W/s2"; commit "$W" S2; s2="$(git -C "$W" rev-parse HEAD)"
  echo old >"$W/old"; commit "$W" OLD; old="$(git -C "$W" rev-parse HEAD)"   # the tip before a force-push
  git -C "$W" reset -q --hard "$s2"; echo s3 >"$W/s3"; commit "$W" S3; s3="$(git -C "$W" rev-parse HEAD)"
  git -C "$W" checkout -q -b Proto/x "$t1"
  echo p1 >"$W/p1"; commit "$W" P1; echo p2 >"$W/p2"; commit "$W" P2; echo p3 >"$W/p3"; commit "$W" P3
  p3="$(git -C "$W" rev-parse HEAD)"
  # trunk moves on after both forked, so origin/trunk's tip is not the merge base
  git -C "$W" checkout -q trunk; echo t2 >"$W/f"; commit "$W" T2; t2="$(git -C "$W" rev-parse HEAD)"
  git -C "$W" checkout -q --orphan lonely; git -C "$W" rm -rqf . >/dev/null; echo z >"$W/z"; commit "$W" lonely
  lone="$(git -C "$W" rev-parse HEAD)"
  git -C "$W" push -q origin trunk "$old:refs/heads/old-spike" spike/x Proto/x lonely 2>/dev/null
  git clone -q "$O" "$SR"   # the runner's checkout: fetch-depth 0, every branch under refs/remotes/origin/
  eq "CT-IG-53 fixture [$SH]: the clone's origin default branch is trunk" "refs/remotes/origin/trunk" "$(git -C "$SR" symbolic-ref refs/remotes/origin/HEAD)"

  # A first push of spike/x: before is all zeros, three commits.
  run_range EVENT_NAME=push PUSH_REF=refs/heads/spike/x PUSH_BEFORE="$ZERO40" PUSH_AFTER="$s3" DEFAULT_BRANCH=trunk
  eq "CT-IG-53 [$SH]: first push of spike/x (before all zeros): rc 0" 0 "$RRC"
  eq "CT-IG-53 [$SH]: ...log_opts is <merge-base(origin/trunk, after)>..<after>" "$t1..$s3" "$RLOG"
  eq "CT-IG-53 [$SH]: ...all 3 commits are in range" 3 "$(in_range "$RLOG" | wc -l | tr -d ' ')"
  has "  …the middle commit (the secret) included" "$s2" "$(in_range "$RLOG")"
  has "  …and the first" "$s1" "$(in_range "$RLOG")"
  # A force-push of spike/x from OLD (which already held S1 and S2) to S3: before..after would read S3 alone.
  run_range EVENT_NAME=push PUSH_REF=refs/heads/spike/x PUSH_BEFORE="$old" PUSH_AFTER="$s3" DEFAULT_BRANCH=trunk
  eq "CT-IG-53 [$SH]: force-push of spike/x: log_opts is the merge-base range, not before..after" "$t1..$s3" "$RLOG"
  eq "CT-IG-53 [$SH]: ...all 3 commits in range" 3 "$(in_range "$RLOG" | wc -l | tr -d ' ')"
  has "  …the secret in the middle commit is in range" "$s2" "$(in_range "$RLOG")"
  eq "  …control: before..after would have read 1 commit" 1 "$(git -C "$SR" rev-list "$old..$s3" | wc -l | tr -d ' ')"
  # A push to Proto/x (mixed case): every non-default ref takes the merge-base range.
  run_range EVENT_NAME=push PUSH_REF=refs/heads/Proto/x PUSH_BEFORE="$ZERO40" PUSH_AFTER="$p3" DEFAULT_BRANCH=trunk
  eq "CT-IG-53 [$SH]: push to Proto/x: log_opts is <merge-base>..<after>" "$t1..$p3" "$RLOG"
  eq "CT-IG-53 [$SH]: ...all 3 commits in range" 3 "$(in_range "$RLOG" | wc -l | tr -d ' ')"

  # Unchanged ranges: the default branch and pull_request.
  run_range EVENT_NAME=push PUSH_REF=refs/heads/trunk PUSH_BEFORE="$t1" PUSH_AFTER="$t2" DEFAULT_BRANCH=trunk
  eq "CT-IG-53 [$SH]: push to the default branch: before..after, unchanged" "$t1..$t2 --no-merges" "$RLOG"
  run_range EVENT_NAME=push PUSH_REF=refs/heads/trunk PUSH_BEFORE="$ZERO40" PUSH_AFTER="$t2" DEFAULT_BRANCH=trunk
  eq "CT-IG-53 [$SH]: first push of the default branch: the tip-commit fallback, unchanged" "$t2~1..$t2 --no-merges" "$RLOG"
  run_range EVENT_NAME=pull_request PR_BASE_SHA="$t1" PR_HEAD_SHA="$s3" PUSH_REF=refs/pull/7/merge DEFAULT_BRANCH=trunk
  eq "CT-IG-53 [$SH]: pull_request: base..head, unchanged" "$t1..$s3 --no-merges" "$RLOG"

  # Fail closed: never an empty or guessed range.
  run_range EVENT_NAME=push PUSH_REF=refs/heads/lonely PUSH_BEFORE="$ZERO40" PUSH_AFTER="$lone" DEFAULT_BRANCH=trunk
  eq "CT-IG-53 [$SH]: no merge base (unrelated history): fails closed (rc 2)" 2 "$RRC"
  has "  …naming the reason" "fail closed (no_merge_base)" "$ROUT"
  eq "  …and writes no log_opts" "" "$RLOG"
  run_range EVENT_NAME=push PUSH_REF=refs/heads/spike/x PUSH_BEFORE="$ZERO40" PUSH_AFTER="$s3" DEFAULT_BRANCH=
  eq "CT-IG-53 [$SH]: an empty default branch fails closed" "2 " "$RRC $RLOG"
  run_range EVENT_NAME=push PUSH_REF=refs/heads/spike/x PUSH_BEFORE="$ZERO40" PUSH_AFTER="$s3" DEFAULT_BRANCH=nope
  eq "CT-IG-53 [$SH]: a default branch that is not fetched fails closed" "2 " "$RRC $RLOG"
  has "  …naming the reason" "default_branch_not_fetched" "$ROUT"
  run_range EVENT_NAME=push PUSH_REF=refs/heads/spike/x PUSH_BEFORE="$ZERO40" PUSH_AFTER="$s3" DEFAULT_BRANCH=--output=pwned
  eq "CT-IG-53 [$SH]: a default branch that reads as an option fails closed" "2 " "$RRC $RLOG"
  # shellcheck disable=SC2016 # the $( ) is the payload, never expanded here
  run_range EVENT_NAME=push PUSH_REF=refs/heads/spike/x PUSH_BEFORE="$ZERO40" PUSH_AFTER="$s3" DEFAULT_BRANCH='$(touch pwned)'
  eq "CT-IG-53 [$SH]: a default branch carrying \$( ) fails closed" "2 " "$RRC $RLOG"
  check "  …and nothing ran (no pwned file)" test ! -e "$SR/pwned" -a ! -e "$SR/--output=pwned"
  run_range EVENT_NAME=push PUSH_REF=refs/heads/spike/x PUSH_BEFORE="$ZERO40" PUSH_AFTER="--output=pwned" DEFAULT_BRANCH=trunk
  eq "CT-IG-53 [$SH]: an after SHA that reads as an option fails closed" "2 " "$RRC $RLOG"
  run_range EVENT_NAME=push PUSH_REF=refs/heads/spike/x PUSH_BEFORE="$ZERO40" PUSH_AFTER="$(printf '%040d' 7)" DEFAULT_BRANCH=trunk
  eq "CT-IG-53 [$SH]: an after SHA missing from the checkout fails closed" "2 " "$RRC $RLOG"
  run_range EVENT_NAME=push PUSH_REF=refs/heads/spike/x PUSH_BEFORE="$s3" PUSH_AFTER="$ZERO40" DEFAULT_BRANCH=trunk
  eq "CT-IG-53 [$SH]: a deleted ref (after all zeros) pushes nothing: skip=true, no log_opts, rc 0" "0 true " "$RRC $RSKIP $RLOG"
  # shellcheck disable=SC2016
  run_range EVENT_NAME=push PUSH_REF='refs/heads/spike/$(touch pwned)' PUSH_BEFORE="$ZERO40" PUSH_AFTER="$s3" DEFAULT_BRANCH=trunk
  eq "CT-IG-53 [$SH]: a ref carrying \$( ) is data: the merge-base range" "$t1..$s3" "$RLOG"
  check "  …and nothing ran" test ! -e "$SR/pwned"
  n="$(grep -c '' "$T/ghout-$SHNAME")"
  eq "CT-IG-53 [$SH]: one GITHUB_OUTPUT line per run" 1 "$n"
}
if [ "$RANGE_OK" = 1 ]; then
  for SH in ${SHELLS[@]+"${SHELLS[@]}"}; do
    SHNAME="$(printf '%s' "$SH" | tr -c 'A-Za-z0-9' '_')"
    echo "6c. secret-scan range step [$SH]"
    t_secret_range
  done
fi

# ---------------------------------------------------------------------------
# 7. the README upgrade block (CT-IG-51) and the public-neutrality scan
# ---------------------------------------------------------------------------
echo "7. README upgrade block"
readme="$(cat "$GATES_DIR/README.md")"
up="${readme#*"## Upgrading for SPEC-2026-INTENT-GRADIENT"}"
if [ "$up" = "$readme" ]; then
  bad "CT-IG-51: the README has an \"Upgrading for SPEC-2026-INTENT-GRADIENT\" section"
else
  ok "CT-IG-51: the README has an \"Upgrading for SPEC-2026-INTENT-GRADIENT\" section"
  up="${up%%"${NL}## "*}"
  case "$up" in
    *"Copy the guard"*"Re-diff"*"open pull requests"*"Add the ruleset"*) ok "CT-IG-51: the steps run copy, re-diff, run on open PRs, then the ruleset" ;;
    *) bad "CT-IG-51: the steps run copy, re-diff, run on open PRs, then the ruleset" ;;
  esac
  has "CT-IG-51: the ruleset requires a pull request" '"type": "pull_request"' "$up"
  has "CT-IG-51: the ruleset has no bypass" '"bypass_actors": []' "$up"
  has "CT-IG-51: .github/** needs the operators team's review" '"file_patterns": [".github/**"]' "$up"
  has "  …from a team" '"type": "Team"' "$up"
  has "CT-IG-51: the guard context is required" '"context": "contained-branch-guard"' "$up"
  has "CT-IG-51: ...pinned to GitHub Actions" '"integration_id": 15368' "$up"
  has "CT-IG-51: a read-only default GITHUB_TOKEN" "default_workflow_permissions=read" "$up"
  has "CT-IG-51: ...and Actions may not approve pull requests by default" "can_approve_pull_request_reviews=false" "$up"
  lacks "  …never set true in a command" "can_approve_pull_request_reviews=true" "$up"
  has "CT-IG-51: path-filtered required checks get the skip companion for spec PRs (Infrastructure § 2)" "required-check-skip.yml.example" "$up"
  case "$up" in
    *"Copy the guard"*"skip companion"*"Add the ruleset"*) ok "CT-IG-51: the skip companion step comes before the ruleset" ;;
    *) bad "CT-IG-51: the skip companion step comes before the ruleset" ;;
  esac
  has "CT-IG-51: the pinned context is said to mean only the GitHub Actions app" "only that the GitHub Actions app reported the context" "$up"
  has "  …a side-branch push workflow with checks: write can still forge it" "checks: write" "$up"
  has "  …and the plan-dependent hardening is named" "file_path_restriction" "$up"
  has "CT-IG-51: deploy secrets only in environments limited to the default branch" "deployment branch policy" "$up"
  has "CT-IG-51: cloud OIDC trust bound to the default branch or an environment" "OIDC" "$up"
  has "  …with the subject claims" ":environment:" "$up"
  has "CT-IG-51: un-upgraded repos keep running safely (the full precheck on proto/)" "full" "$up"
fi

echo "7. public-neutrality scan"
# Patterns are assembled from fragments so this file does not contain them itself.
pat="fee""dfrwd|key""stone|ff-eng""sys|ff""-fleet|#[0-9]{3,}|orb""start|@feed"
scan_targets=("$GATES_DIR" "$PRUNE" "$PRUNE_C" "$CORE/skills/github-actions/SKILL.md" "$CORE/skills/pre-push/SKILL.md")
hits="$(grep -rniE "$pat" "${scan_targets[@]}" 2>/dev/null | grep -v '/test/repo-gates.test.sh:' || true)"
if [ -z "$hits" ]; then ok "no product-specific names or issue numbers"; else bad "neutrality" "$hits"; fi

echo "7b. every history walk that turns off replace refs also turns off the commit-graph (#442)"
# Each site that turns off replace refs (GIT_NO_REPLACE_OBJECTS set in any language, as an assignment or as the first
# argument of a call such as setenv("GIT_NO_REPLACE_OBJECTS", ...); --no-replace-objects; core.useReplaceRefs given
# any value but true, yes or on, the empty value and a bare key included) must turn off the commit-graph in the same
# statement: core.commitGraph=false (as -c, a GIT_CONFIG_* pair or a GIT_CONFIG_PARAMETERS entry) or
# historyLockedEnv( on that line or the next three, comments removed, and nothing there that turns the graph back on:
# any mention of core.commitGraph left once each setting to false, no, off or a zero written as [-+]?0+ (so not 0x0)
# is removed. That covers true and every other value git reads as true (+1, 0x1, 1k), a bare key after -c or as an
# old-style GIT_CONFIG_PARAMETERS entry, and any --config-env for the key. Both value tests accept a short list and reject the rest, because git reads
# integers in base 0 with a sign and a k, m or g suffix, and an empty value as false.
# Every tracked text file of the repo is scanned, whatever its extension, except tests.
# In JavaScript and TypeScript files only // starts a comment (a " #" there may sit inside a string). This is a
# heuristic: a site built by indirection (a variable that holds the name, a concatenated name) is not seen, a lock in
# a /* */ comment or in no-op text (a string, `: ...`) still counts, and the window is four lines.
# Exempt by name: git-env.mjs, which defines historyLockedEnv and whose own tests pin it, and two fleet files that read
# one path at one commit (rev-parse <ref>:<path>, rev-parse HEAD^{commit}) and walk no history.
# The separator never ends inside git_config_value_<n>, so GIT_CONFIG_VALUE_11 is not read as the value 1.
CG_SEP='(["'"'"' =:,]|git_config_value_[0-9]+[^0-9])*'
# A core.useReplaceRefs set to true, yes or on is removed before a line is read for a site; any mention of the key
# left is one (a lowercased line). The key ends at anything that cannot be part of a key.
CG_URR_ON_RE="core\\.usereplacerefs${CG_SEP}(true|yes|on)([^[:alnum:]]|\$)"
CG_SITE_RE="GIT_NO_REPLACE_OBJECTS[]\"']*[[:space:]]*[=:,)]|--no-replace-objects|core\\.usereplacerefs([^[:alnum:]._-]|\$)"
CG_OK_RE="core\\.commitgraph${CG_SEP}false|historylockedenv\\("
# Back on: a core.commitGraph left once every setting to false, no, off or a zero ([-+]?0+) is removed. The separator
# reads a GIT_CONFIG_KEY_<n> 'core.commitGraph' with its GIT_CONFIG_VALUE_<n>, in shell and in JavaScript alike.
# The value ends after any closing quotes, at a character that is not alphanumeric, a quote or a backslash: the shell
# joins 0'1', 0"x1" and 0\1 into 01 and 0x1, which git reads as true.
CG_OFF_RE="core\\.commitgraph${CG_SEP}(false|no|off|[-+]?0+)[\"']*([^[:alnum:]\"'\\]|\$)"
CG_TRUE_RE="core\\.commitgraph([^[:alnum:]._-]|\$)"
cg_exempt=" core/lib/git-env.mjs core/fleet/lib/verify-wrappers.mjs core/fleet/lib/xray.mjs "
cg_uncomment() { # <rel>: stdin without its comments
  case "$1" in
    *.js | *.mjs | *.cjs | *.jsx | *.ts | *.mts | *.cts | *.tsx) sed -E 's#(^|[[:space:]])//.*$##' ;;
    *) sed -E 's#(^|[[:space:]])//.*$##; s/(^|[[:space:]])#.*$//' ;;
  esac
}
cg_site() { # stdin: one line, comments removed; succeeds when it turns off replace refs
  grep -qiE "$CG_SITE_RE" <<<"$(tr '[:upper:]' '[:lower:]' | sed -E "s#${CG_URR_ON_RE}#urr-on\\3#g")"
}
cg_true() { # stdin: a lowercased window; succeeds when something in it turns the commit-graph back on
  grep -qE "$CG_TRUE_RE" <<<"$(sed -E "s#${CG_OFF_RE}#cg-off\\3#g")"
}
cg_scan() { # <root>: prints "SITE <rel>" for each file with a site and "BAD <rel>:<line>" for each site without the lock
  local root="$1" rel n win seen
  while IFS= read -r rel; do
    case "$rel" in tests/*|*/test/*|*.test.*|node_modules/*|*/node_modules/*) continue ;; esac
    grep -IqiE "$CG_SITE_RE" "$root/$rel" 2>/dev/null || continue
    seen=0
    while IFS=: read -r n _; do
      # A mention inside a comment is no site; a lock inside a comment is no lock.
      sed -n "${n}p" "$root/$rel" | cg_uncomment "$rel" | cg_site || continue
      [ "$seen" = 1 ] || { echo "SITE $rel"; seen=1; }
      case "$cg_exempt" in *" $rel "*) continue ;; esac
      win="$(sed -n "${n},$((n + 3))p" "$root/$rel" | cg_uncomment "$rel" | tr '[:upper:]' '[:lower:]')"
      if ! grep -qE "$CG_OK_RE" <<<"$win" || cg_true <<<"$win"; then echo "BAD $rel:$n"; fi
    done < <(grep -niE "$CG_SITE_RE" "$root/$rel")
  done < <(if git -C "$root" rev-parse --is-inside-work-tree >/dev/null 2>&1; then git -C "$root" ls-files; else (cd "$root" && find . -type f | sed 's#^\./##'); fi)
}
ROOT_DIR="$(cd "$CORE/.." && pwd -P)"
cg_out="$(cg_scan "$ROOT_DIR")"
eq "#442: no site in the repo turns off replace refs without the commit-graph" "" "$(grep '^BAD ' <<<"$cg_out" || true)"
for want in core/templates/repo-gates/husky/pre-push core/scripts/git-prune-contained-branches.sh core/skills/merge-monster/scripts/mm-preflight.sh core/agents/nyx.md core/workflows/explore-workflow.md; do
  has "#442 (the positive control): the scan sees $want" "SITE $want" "$cg_out"
done
# The scan against evaders (review M2): any extension, a comment-only lock, a lock set to true, a removed append.
CGE="$T/cg-evaders"; mkdir -p "$CGE/bin"
printf '#!/bin/sh\nGIT_NO_REPLACE_OBJECTS=1 git merge-base a b\n' >"$CGE/bin/install"
printf 'GIT_NO_REPLACE_OBJECTS=1 git merge-base a b\n' >"$CGE/x.bash"
printf 'env["GIT_NO_REPLACE_OBJECTS"] = "1"\nsubprocess.run(["git", "merge-base", a, b], env=env)\n' >"$CGE/y.py"
printf 'env:\n  GIT_NO_REPLACE_OBJECTS: "1"\nrun: git merge-base a b\n' >"$CGE/z.yaml"
printf 'GIT_NO_REPLACE_OBJECTS=1 git merge-base a b  # core.commitGraph=false\n' >"$CGE/comment.sh"
printf 'const env = { GIT_NO_REPLACE_OBJECTS: "1" }; // historyLockedEnv( is not called\n' >"$CGE/comment.mjs"
printf 'GIT_NO_REPLACE_OBJECTS=1 git -c core.commitGraph=true merge-base a b\n' >"$CGE/true.sh"
printf 'GIT_NO_REPLACE_OBJECTS=1 git -c core.commitGraph=false -c core.commitGraph=true merge-base a b\n' >"$CGE/both.sh"
grep -v '^export GIT_CONFIG_PARAMETERS=' "$GATES_DIR/husky/pre-push" >"$CGE/pp-no-append-with-comment"
printf 'GIT_NO_REPLACE_OBJECTS=1 git -c core.commitGraph=false merge-base a b\n' >"$CGE/ok.sh"
printf '# GIT_NO_REPLACE_OBJECTS=1 is mentioned here only\n' >"$CGE/mention.sh"
# Review round 2: call-style sites, core.useReplaceRefs=false, the graph turned back on by yes, 1 or a bare -c, and a
# " #" inside a JavaScript string, which is no comment there.
printf 'setenv("GIT_NO_REPLACE_OBJECTS", "1", 1);\nexeclp("git", "git", "merge-base", a, b, NULL);\n' >"$CGE/setenv.c"
printf 'os.environ.setdefault("GIT_NO_REPLACE_OBJECTS", "1")\nsubprocess.run(["git", "merge-base", a, b])\n' >"$CGE/pyset.py"
printf 'os.putenv("GIT_NO_REPLACE_OBJECTS")\nsubprocess.run(["git", "merge-base", a, b])\n' >"$CGE/putenv.py"
printf 'git -c core.useReplaceRefs=false merge-base a b\n' >"$CGE/userepl.sh"
printf 'GIT_NO_REPLACE_OBJECTS=1 git -c core.commitGraph=false -c core.commitGraph=yes merge-base a b\n' >"$CGE/yes.sh"
printf 'GIT_NO_REPLACE_OBJECTS=1 git -c core.commitGraph=false -c core.commitGraph=1 merge-base a b\n' >"$CGE/one.sh"
printf 'GIT_NO_REPLACE_OBJECTS=1 git -c core.commitGraph=false -c CORE.COMMITGRAPH=On merge-base a b\n' >"$CGE/on.sh"
printf 'GIT_NO_REPLACE_OBJECTS=1 git -c core.commitGraph=false -c core.commitGraph merge-base a b\n' >"$CGE/bare.sh"
printf "execFileSync('git', ['-c', 'core.commitGraph=false', '-c', 'core.commitGraph', 'merge-base', a, b], { env: { GIT_NO_REPLACE_OBJECTS: '1' } });\n" >"$CGE/bare.mjs"
printf "const s = ' #'; process.env.GIT_NO_REPLACE_OBJECTS = '1'; execFileSync('git', ['merge-base', a, b]);\n" >"$CGE/hashstr.mjs"
# ...and their controls: a lock that core.useReplaceRefs=false carries too, a GIT_CONFIG_VALUE_<n> with two digits.
printf 'git -c core.useReplaceRefs=false -c core.commitGraph=false merge-base a b\n' >"$CGE/userepl-ok.sh"
# Review round 3: other false spellings of core.useReplaceRefs, other true spellings of core.commitGraph, --config-env,
# a bare key in a Python list and in GIT_CONFIG_PARAMETERS; " #" in .mts and .tsx strings.
printf 'git -c core.useReplaceRefs=0 merge-base a b\n' >"$CGE/r3-urr0.sh"
printf 'git -c core.useReplaceRefs=no merge-base a b\n' >"$CGE/r3-urrno.sh"
printf 'GIT_NO_REPLACE_OBJECTS=1 git -c core.commitGraph=false -c core.commitGraph=2 merge-base a b\n' >"$CGE/r3-two.sh"
printf 'GIT_NO_REPLACE_OBJECTS=1 git -c core.commitGraph=false -c core.commitGraph=10 merge-base a b\n' >"$CGE/r3-ten.sh"
printf 'GIT_NO_REPLACE_OBJECTS=1 git -c core.commitGraph=false -c core.commitGraph=-1 merge-base a b\n' >"$CGE/r3-minus1.sh"
printf 'GIT_NO_REPLACE_OBJECTS=1 CG=true git -c core.commitGraph=false --config-env=core.commitGraph=CG merge-base a b\n' >"$CGE/r3-configenv.sh"
printf 'env["GIT_NO_REPLACE_OBJECTS"] = "1"\nsubprocess.run(["git", "-c", "core.commitGraph=false", "-c", "core.commitGraph"] + args, env=env)\n' >"$CGE/r3-pybare.py"
printf '%s\n' "GIT_NO_REPLACE_OBJECTS=1 GIT_CONFIG_PARAMETERS=\"'core.commitGraph=false' 'core.commitGraph'\" git merge-base a b" >"$CGE/r3-gcpbare.sh"
printf "const s = ' #'; process.env.GIT_NO_REPLACE_OBJECTS = '1'; execFileSync('git', ['merge-base', a, b]);\n" >"$CGE/r3-hash.mts"
printf "const s = ' #'; process.env.GIT_NO_REPLACE_OBJECTS = '1'; execFileSync('git', ['merge-base', a, b]);\n" >"$CGE/r3-hash.tsx"
# ...and controls: a locked call in JavaScript; GIT_CONFIG_KEY_0 'core.commitGraph' as a JavaScript property; the
# trailing GIT_CONFIG_PARAMETERS entry historyLockedEnv writes; core.useReplaceRefs=nothing-false is no site.
printf "process.env.GIT_NO_REPLACE_OBJECTS = '1'; execFileSync('git', ['-c', 'core.commitGraph=false', 'merge-base', a, b]);\n" >"$CGE/r3-ok-ctrl.mjs"
printf "const env = { GIT_NO_REPLACE_OBJECTS: '1', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.commitGraph', GIT_CONFIG_VALUE_0: 'false' };\n" >"$CGE/r3-key-ok.mjs"
printf '%s\n' "GIT_NO_REPLACE_OBJECTS=1 GIT_CONFIG_PARAMETERS=\"'core.commitgraph'='false'\" git merge-base a b" >"$CGE/r3-gcp-ok.sh"
printf 'git -c core.useReplaceRefs=true merge-base a b\n' >"$CGE/r3-urr-true.sh"
printf 'GIT_NO_REPLACE_OBJECTS=1 GIT_CONFIG_COUNT=12 GIT_CONFIG_KEY_11=core.commitGraph GIT_CONFIG_VALUE_11=false git merge-base a b\n' >"$CGE/count11-ok.sh"
# #463: true spellings git reads in base 0 with a sign or a suffix; false spellings of core.useReplaceRefs, the empty
# value included; a GIT_CONFIG_KEY_<n> 'core.commitGraph' in shell, read with its value.
for v in +1 0x1 1k; do
  printf 'GIT_NO_REPLACE_OBJECTS=1 git -c core.commitGraph=false -c core.commitGraph=%s merge-base a b\n' "$v" >"$CGE/i463-cg$v.sh"
done
for v in "" +0 0x0 0k; do
  printf 'git -c core.useReplaceRefs=%s merge-base a b\n' "$v" >"$CGE/i463-urr$v.sh"
done
printf '%s\n' "GIT_NO_REPLACE_OBJECTS=1 GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0='core.commitGraph' GIT_CONFIG_VALUE_0=false git merge-base a b" >"$CGE/i463-key-ok.sh"
printf '%s\n' "GIT_NO_REPLACE_OBJECTS=1 GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0='core.commitGraph' GIT_CONFIG_VALUE_0=true git merge-base a b" >"$CGE/i463-key-true.sh"
# A zero the shell joins to more digits after a quote or a backslash: 0'1' and 0\1 are 01, 0"x1" is 0x1.
printf '%s\n' "GIT_NO_REPLACE_OBJECTS=1 git -c core.commitGraph=false -c core.commitGraph=0'1' merge-base a b" >"$CGE/i463-q-squote.sh"
printf '%s\n' 'GIT_NO_REPLACE_OBJECTS=1 git -c core.commitGraph=false -c core.commitGraph=0"x1" merge-base a b' >"$CGE/i463-q-dquote.sh"
printf '%s\n' 'GIT_NO_REPLACE_OBJECTS=1 git -c core.commitGraph=false -c core.commitGraph=0\1 merge-base a b' >"$CGE/i463-q-backslash.sh"
cge_out="$(cg_scan "$CGE")"
for f in bin/install x.bash y.py z.yaml comment.sh comment.mjs true.sh both.sh pp-no-append-with-comment; do
  has "#442 review M2: the scan flags the evader $f" "BAD $f:" "$cge_out"
done
for f in setenv.c pyset.py putenv.py userepl.sh yes.sh one.sh on.sh bare.sh bare.mjs hashstr.mjs; do
  has "#442 review round 2: the scan flags the evader $f" "BAD $f:" "$cge_out"
done
for f in r3-urr0.sh r3-urrno.sh r3-two.sh r3-ten.sh r3-minus1.sh r3-configenv.sh r3-pybare.py r3-gcpbare.sh r3-hash.mts r3-hash.tsx; do
  has "#442 review round 3: the scan flags the evader $f" "BAD $f:" "$cge_out"
done
for f in r3-ok-ctrl.mjs r3-key-ok.mjs r3-gcp-ok.sh; do
  has "#442 review round 3 (the control): the scan sees $f" "SITE $f" "$cge_out"
  lacks "  …and passes it" "BAD $f:" "$cge_out"
done
lacks "#442 review round 3 (the control): core.useReplaceRefs=true is no site" "r3-urr-true.sh" "$cge_out"
lacks "#442 review M2 (the control): a site with the lock passes" "BAD ok.sh" "$cge_out"
lacks "#442 review M2 (the control): a mention inside a comment is no site" "mention.sh" "$cge_out"
for f in userepl-ok.sh count11-ok.sh; do
  has "#442 review round 2 (the control): the scan sees $f" "SITE $f" "$cge_out"
  lacks "  …and passes it" "BAD $f:" "$cge_out"
done
for v in +1 0x1 1k; do
  has "#463: core.commitGraph=$v turns the commit-graph back on" "BAD i463-cg$v.sh:" "$cge_out"
done
for v in "" +0 0x0 0k; do
  has "#463: core.useReplaceRefs=$v is a site, and without the lock it is flagged" "BAD i463-urr$v.sh:" "$cge_out"
done
has "#463 (the control): the shell form GIT_CONFIG_KEY_0='core.commitGraph' GIT_CONFIG_VALUE_0=false is a site" "SITE i463-key-ok.sh" "$cge_out"
lacks "  …and passes it" "BAD i463-key-ok.sh:" "$cge_out"
has "#463: the same form with GIT_CONFIG_VALUE_0=true is flagged" "BAD i463-key-true.sh:" "$cge_out"
for f in i463-q-squote.sh i463-q-dquote.sh i463-q-backslash.sh; do
  has "#463 review: a zero followed by a quote or a backslash and more digits is flagged ($f)" "BAD $f:" "$cge_out"
done
for f in "$GATES_DIR/husky/pre-push" "$PRUNE_C" "$CORE/agents/nyx.md" "$CORE/workflows/explore-workflow.md"; do
  check "#442: $(basename "$f") turns off the commit-graph" grep -qi 'core.commitGraph=false' "$f"
done

echo
echo "repo-gates tests: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
