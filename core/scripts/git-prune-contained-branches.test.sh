#!/usr/bin/env bash
# git-prune-contained-branches.test.sh: the prune script reads history as the commits hold it (#442).
#
# A concluded proto/ branch is deleted only when its tip is one spec-only commit on the spec's final_sha. Here the
# branch is not contained: a commit with code (src/extra.ts) sits between final_sha and the tip, and the tip removes
# that code again, so the tip against final_sha changes only the spec. A forged commit-graph, a grafts file or replace
# refs can make the tip's parent read as final_sha, which would make the branch look contained and get it deleted.
# Each case first checks that plain git is fooled, then that the script keeps the branch (tip_not_conclusion). A
# contained branch beside it is the positive control. Runs offline: a bare origin, a gh shim, dry runs only.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
PRUNE_C="$HERE/git-prune-contained-branches.sh"
FORGE="$HERE/../../tests/fixtures/start-gate/forge-commit-graph.mjs"

unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_PREFIX GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
unset GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT GIT_TEST_COMMIT_GRAPH
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
export HOME="$T/home"; mkdir -p "$HOME"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL="$T/gitconfig"
git config --global user.name T; git config --global user.email t@example.com; git config --global commit.gpgsign false
git config --global init.defaultBranch trunk

PASS=0 FAIL=0
ok() { PASS=$((PASS + 1)); printf '  ok   %s\n' "$1"; }
bad() { FAIL=$((FAIL + 1)); printf '  FAIL %s\n       %s\n' "$1" "${2:-}"; }
eq() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "want [$2] got [$3]"; fi; }
has() { case "$3" in *"$2"*) ok "$1" ;; *) bad "$1" "no [$2] in: $(printf '%s' "$3" | tail -n 6 | tr '\n' '~')" ;; esac; }

days_ago() { node -e 'process.stdout.write(new Date(Date.now() - Number(process.argv[1]) * 864e5).toISOString().slice(0, 10))' "$1"; }
spec() { # <slug> <branch> <status> [<final_sha>]
  printf -- '---\nspec_id: SPEC-2026-%s\nstatus: %s\ntier: P\nowners: [t]\ngenerated: 2026-01-01\nbranch: %s\n' \
    "$(printf '%s' "$1" | tr '[:lower:]' '[:upper:]')" "$3" "$2"
  [ -z "${4:-}" ] || printf 'outcome: killed\nconcluded_on: %s\nfinal_sha: %s\n' "$(days_ago 15)" "$4"
  printf -- '---\n# %s\n\n## Outcome\n\nx\n' "$1"
}
commit() {
  if ! { git -C "$R" add -A && git -C "$R" commit -q -m "$1"; }; then echo "setup: commit '$1' failed" >&2; exit 1; fi
}
forge_parent() { # <commit> <parent>: the clone's commit-graph says <commit>'s parent is <parent>
  node --input-type=module -e '
    const [forge, repo, commit, parent] = process.argv.slice(1);
    const { forgeFirstParent } = await import(forge);
    const { execFileSync } = await import("node:child_process");
    forgeFirstParent(repo, (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8" }), { commit, parent });
  ' -- "$FORGE" "$R" "$@"
}
run_prune() { OUT="$(cd "$R" && env "$@" PATH="$T/bin:$PATH" bash "$PRUNE_C" --repo acme/app 2>&1)"; RC=$?; }

O="$T/origin.git" R="$T/clone"
git init -q --bare "$O"
git init -q "$R"; git -C "$R" remote add origin "$O"
echo app >"$R/README.md"; commit base; git -C "$R" push -q origin trunk
BASE="$(git -C "$R" rev-parse HEAD)"
mkdir -p "$T/bin"; printf '#!/bin/sh\necho "[]"\n' >"$T/bin/gh"; chmod +x "$T/bin/gh"

# proto/ok: contained (spec, code = final_sha, then a spec-only conclusion on it).
git -C "$R" checkout -q --detach "$BASE"; mkdir -p "$R/docs/specs" "$R/src"
spec ok proto/ok active >"$R/docs/specs/ok.md"; commit "spec(ok): open"
echo 'export const ok = 1;' >"$R/src/ok.ts"; commit "code ok"; F_OK="$(git -C "$R" rev-parse HEAD)"
spec ok proto/ok concluded "$F_OK" >"$R/docs/specs/ok.md"; commit "spec(ok): conclude"
git -C "$R" push -q origin HEAD:refs/heads/proto/ok
# proto/hidden: final_sha, then code in src/extra.ts, then a tip that removes it and concludes the spec.
git -C "$R" checkout -q --detach "$BASE"; mkdir -p "$R/docs/specs" "$R/src"
spec hidden proto/hidden active >"$R/docs/specs/hidden.md"; commit "spec(hidden): open"
echo 'export const h = 1;' >"$R/src/hidden.ts"; commit "code hidden"; F="$(git -C "$R" rev-parse HEAD)"
echo 'export const leak = 1;' >"$R/src/extra.ts"; commit "the code the branch must keep"; MID="$(git -C "$R" rev-parse HEAD)"
rm "$R/src/extra.ts"; spec hidden proto/hidden concluded "$F" >"$R/docs/specs/hidden.md"; commit "spec(hidden): conclude"
TIP="$(git -C "$R" rev-parse HEAD)"
git -C "$R" push -q origin HEAD:refs/heads/proto/hidden
# Both specs on trunk.
git -C "$R" checkout -q trunk; mkdir -p "$R/docs/specs"
spec ok proto/ok concluded "$F_OK" >"$R/docs/specs/ok.md"; spec hidden proto/hidden concluded "$F" >"$R/docs/specs/hidden.md"
commit "specs"; git -C "$R" push -q origin trunk
git -C "$R" fetch -q origin

KEEP="keep    proto/hidden: tip_not_conclusion (the tip is not one commit on final_sha $F)"
WOULD_OK="would push refs/engsys/contained/$F_OK, then delete proto/ok"
echo "git-prune-contained-branches: history as the commits hold it"
run_prune
eq "control: the real history keeps proto/hidden (rc)" 0 "$RC"
has "control: the real history keeps proto/hidden" "$KEEP" "$OUT"
has "control: proto/ok is contained" "$WOULD_OK" "$OUT"

# A forged commit-graph.
forge_parent "$TIP" "$F"
eq "  (the setup) the forged graph makes plain git read the tip's parent as final_sha" "$TIP $F" "$(git -C "$R" rev-list --parents -n 1 "$TIP")"
eq "  (the setup) ...and the tip then changes only its spec" "docs/specs/hidden.md" "$(git -C "$R" diff-tree --no-commit-id --name-only -r "$TIP")"
run_prune
has "a forged commit-graph does not make proto/hidden look contained" "$KEEP" "$OUT"
has "  ...and proto/ok is still contained" "$WOULD_OK" "$OUT"
run_prune GIT_TEST_COMMIT_GRAPH=1 GIT_CONFIG_PARAMETERS="'core.commitGraph'='true'" GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.commitGraph GIT_CONFIG_VALUE_0=true
has "...nor when the environment asks for the graph (GIT_TEST_COMMIT_GRAPH, git -c, GIT_CONFIG_COUNT)" "$KEEP" "$OUT"
rm -f "$R/.git/objects/info/commit-graph"

# A grafts file.
mkdir -p "$R/.git/info"; printf '%s %s\n' "$TIP" "$F" >"$R/.git/info/grafts"
eq "  (the setup) the grafts file makes plain git read the tip's parent as final_sha" "$TIP $F" "$(git -C "$R" rev-list --parents -n 1 "$TIP" 2>/dev/null)"
run_prune
has "a grafts file does not make proto/hidden look contained" "$KEEP" "$OUT"
rm -f "$R/.git/info/grafts"

# Replace refs.
git -C "$R" replace --graft "$TIP" "$F"
eq "  (the setup) the replace ref makes plain git read the tip's parent as final_sha" "$TIP $F" "$(git -C "$R" rev-list --parents -n 1 "$TIP")"
run_prune
has "replace refs do not make proto/hidden look contained" "$KEEP" "$OUT"
git -C "$R" replace -d "$TIP" >/dev/null
eq "  (the cleanup) the middle commit is the real parent again" "$TIP $MID" "$(git -C "$R" rev-list --parents -n 1 "$TIP")"

echo "$PASS/$((PASS + FAIL)) passed."
[ "$FAIL" -eq 0 ]
