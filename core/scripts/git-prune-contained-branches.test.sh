#!/usr/bin/env bash
# git-prune-contained-branches.test.sh: the prune script reads history as the commits hold it (#442).
#
# A concluded proto/ branch is deleted only when its tip is one spec-only commit on the spec's final_sha. Here the
# branch is not contained: a commit with code (src/extra.ts) sits between final_sha and the tip, and the tip removes
# that code again, so the tip against final_sha changes only the spec. A forged commit-graph, a grafts file or replace
# refs can make the tip's parent read as final_sha, which would make the branch look contained and get it deleted.
# A forged loose object under the tip's name, or one in an alternates directory, does the same (review I1). Each case
# first checks that plain git is fooled, then that the script keeps the branch (tip_not_conclusion): it decides in a
# fresh bare store fetched from origin. A contained branch beside it is the positive control. The specs are read from
# that store too: a forged copy of a trunk spec in the clone's objects does not conclude proto/young. Then (review
# round 2) a branch gone from origin but still in the clone's remote-tracking refs is kept, a branch that moves on
# origin after its tip was read is kept, and the store is removed at exit. Runs offline: a bare origin, a gh shim;
# dry runs, then --apply runs that must delete only the contained branch.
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
# forge_obj <objects dir>: a loose commit object named for $TIP but holding the tip's tree with parent $F (zlib, as git
# writes loose objects); its content does not hash to its name, which only a reader that hashes would notice.
# forge_obj <objects dir> [<name> <parent> <tree>] (defaults: proto/hidden's tip, final_sha and tree)
forge_obj() {
  # shellcheck disable=SC2016 # JavaScript: the ${...} are template literals
  node -e '
    const [dir, tip, f, tree] = process.argv.slice(1);
    const fs = require("fs"), zlib = require("zlib"), path = require("path");
    const body = Buffer.from(`tree ${tree}\nparent ${f}\nauthor T <t@example.com> 1700000000 +0000\ncommitter T <t@example.com> 1700000000 +0000\n\nforged\n`);
    const out = path.join(dir, tip.slice(0, 2), tip.slice(2));
    fs.mkdirSync(path.dirname(out), { recursive: true });
    try { fs.chmodSync(out, 0o644); fs.unlinkSync(out); } catch {}
    fs.writeFileSync(out, zlib.deflateSync(Buffer.concat([Buffer.from(`commit ${body.length}\0`), body])));
  ' "$1" "${2:-$TIP}" "${3:-$F}" "${4:-$TIP_TREE}"
}
# forge_blob <objects dir> <name> <file>: a loose blob object named <name> holding the bytes of <file>.
forge_blob() {
  # shellcheck disable=SC2016 # JavaScript: the ${...} are template literals
  node -e '
    const [dir, name, file] = process.argv.slice(1);
    const fs = require("fs"), zlib = require("zlib"), path = require("path");
    const body = fs.readFileSync(file);
    const out = path.join(dir, name.slice(0, 2), name.slice(2));
    fs.mkdirSync(path.dirname(out), { recursive: true });
    try { fs.chmodSync(out, 0o644); fs.unlinkSync(out); } catch {}
    fs.writeFileSync(out, zlib.deflateSync(Buffer.concat([Buffer.from(`blob ${body.length}\0`), body])));
  ' "$1" "$2" "$3"
}
gh_shim() { printf '#!/bin/sh\n%s\necho "[]"\n' "${1:-}" >"$T/bin/gh"; chmod +x "$T/bin/gh"; }

O="$T/origin.git" R="$T/clone"
git init -q --bare "$O"
git init -q "$R"; git -C "$R" remote add origin "$O"
echo app >"$R/README.md"; commit base; git -C "$R" push -q origin trunk
BASE="$(git -C "$R" rev-parse HEAD)"
mkdir -p "$T/bin"; gh_shim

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
TIP="$(git -C "$R" rev-parse HEAD)" TIP_TREE="$(git -C "$R" rev-parse "HEAD^{tree}")"
git -C "$R" push -q origin HEAD:refs/heads/proto/hidden
# proto/codetip: its tip sits on final_sha but changes code as well as the spec (not contained). SPEC_TREE is the tree a
# spec-only conclusion would have had, which a forged object under the tip's name can claim.
git -C "$R" checkout -q --detach "$BASE"; mkdir -p "$R/docs/specs" "$R/src"
spec codetip proto/codetip active >"$R/docs/specs/codetip.md"; commit "spec(codetip): open"
echo 'export const c = 1;' >"$R/src/codetip.ts"; commit "code codetip"; F2="$(git -C "$R" rev-parse HEAD)"
spec codetip proto/codetip concluded "$F2" >"$R/docs/specs/codetip.md"; commit "spec only"; SPEC_TREE="$(git -C "$R" rev-parse "HEAD^{tree}")"
git -C "$R" reset -q --hard "$F2"
spec codetip proto/codetip concluded "$F2" >"$R/docs/specs/codetip.md"; echo 'export const more = 1;' >>"$R/src/codetip.ts"; commit "spec(codetip): conclude, and code"
TIP2="$(git -C "$R" rev-parse HEAD)"
git -C "$R" push -q origin HEAD:refs/heads/proto/codetip
# proto/young: shaped like proto/ok, but trunk's spec for it is still active, so it is not concluded.
git -C "$R" checkout -q --detach "$BASE"; mkdir -p "$R/docs/specs" "$R/src"
spec young proto/young active >"$R/docs/specs/young.md"; commit "spec(young): open"
echo 'export const y = 1;' >"$R/src/young.ts"; commit "code young"; F3="$(git -C "$R" rev-parse HEAD)"
spec young proto/young concluded "$F3" >"$R/docs/specs/young.md"; commit "spec(young): conclude"
git -C "$R" push -q origin HEAD:refs/heads/proto/young
# The specs on trunk.
git -C "$R" checkout -q trunk; mkdir -p "$R/docs/specs"
spec ok proto/ok concluded "$F_OK" >"$R/docs/specs/ok.md"; spec hidden proto/hidden concluded "$F" >"$R/docs/specs/hidden.md"
spec codetip proto/codetip concluded "$F2" >"$R/docs/specs/codetip.md"; spec young proto/young active >"$R/docs/specs/young.md"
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

# A forged loose object under the tip's name, in the clone's own object store.
cp -R "$R/.git/objects" "$T/objects.saved"
forge_obj "$R/.git/objects"
eq "  (the setup) the forged loose object makes plain git read the tip's parent as final_sha" "$TIP $F" "$(git -C "$R" rev-list --parents -n 1 "$TIP")"
run_prune
has "review I1: a forged loose tip object does not make proto/hidden look contained" "$KEEP" "$OUT"
has "  ...and proto/ok is still contained" "$WOULD_OK" "$OUT"
rm -rf "$R/.git/objects"; cp -R "$T/objects.saved" "$R/.git/objects"

# A forged loose object under proto/codetip's tip: the real parent (final_sha), but the spec-only tree. rev-list agrees
# with origin; only a tree read from the clone would see a spec-only tip.
KEEP2="keep    proto/codetip: tip_not_conclusion (the tip changes more than specs)"
run_prune
has "control: proto/codetip is kept, its tip changes code" "$KEEP2" "$OUT"
o2="$R/.git/objects/${TIP2:0:2}/${TIP2:2}"; chmod 644 "$o2"; rm -f "$o2"
forge_obj "$R/.git/objects" "$TIP2" "$F2" "$SPEC_TREE"
eq "  (the setup) the forged object makes plain git see a spec-only tip" "docs/specs/codetip.md" "$(git -C "$R" diff-tree --no-commit-id --name-only -r "$TIP2")"
run_prune
has "review I1: a forged tip object with a spec-only tree does not make proto/codetip look contained" "$KEEP2" "$OUT"
rm -rf "$R/.git/objects"; cp -R "$T/objects.saved" "$R/.git/objects"

# Review round 2 (P-d): the specs are read from the run's store, never the clone. A forged loose blob under the name
# of trunk's young.md, in the clone's own objects, says proto/young is concluded on final_sha F3, which its tip is
# one spec-only commit on; a reader of the clone would delete it.
KEEP3="keep    proto/young: not_concluded (docs/specs/young.md is active on trunk)"
run_prune
has "control: proto/young is kept, trunk's spec is active" "$KEEP3" "$OUT"
YB="$(git -C "$R" rev-parse "trunk:docs/specs/young.md")"
spec young proto/young concluded "$F3" >"$T/young-forged.md"
forge_blob "$R/.git/objects" "$YB" "$T/young-forged.md"
has "  (the setup) the clone's trunk now reads young.md as concluded" "status: concluded" "$(git -C "$R" cat-file blob "trunk:docs/specs/young.md")"
run_prune
has "review round 2: a forged trunk spec blob in the clone does not conclude proto/young" "$KEEP3" "$OUT"
eq "  ...and nothing would delete it" 0 "$(printf '%s\n' "$OUT" | grep -c 'delete proto/young')"
rm -rf "$R/.git/objects"; cp -R "$T/objects.saved" "$R/.git/objects"

# The same forged object, only in an alternates directory (the clone's own copy removed).
o="$R/.git/objects/${TIP:0:2}/${TIP:2}"; chmod 644 "$o"; rm -f "$o"
mkdir -p "$T/alt"; forge_obj "$T/alt"; echo "$T/alt" >"$R/.git/objects/info/alternates"
eq "  (the setup) the alternate makes plain git read the tip's parent as final_sha" "$TIP $F" "$(git -C "$R" rev-list --parents -n 1 "$TIP")"
run_prune
has "review I1: a forged tip object in an alternate does not make proto/hidden look contained" "$KEEP" "$OUT"

# --apply with the alternate still in place: only the contained branch goes.
cp -R "$O" "$T/origin.saved"
OUT="$(cd "$R" && PATH="$T/bin:$PATH" bash "$PRUNE_C" --repo acme/app --apply 2>&1)"; RC=$?
eq "review I1: --apply exits 0" 0 "$RC"
has "  ...keeps proto/hidden" "$KEEP" "$OUT"
eq "  ...which origin still holds at its tip" "$TIP" "$(git --git-dir="$O" rev-parse -q --verify refs/heads/proto/hidden)"
eq "  ...and deletes only proto/ok" "proto/codetip proto/hidden proto/young trunk" "$(git --git-dir="$O" for-each-ref --format='%(refname:short)' refs/heads/ | sort | tr '\n' ' ' | sed 's/ $//')"
rm -f "$R/.git/objects/info/alternates"; rm -rf "$R/.git/objects"; cp -R "$T/objects.saved" "$R/.git/objects"
eq "  (the cleanup) the clone reads the real parent again" "$TIP $MID" "$(git -C "$R" rev-list --parents -n 1 "$TIP")"
reset_origin() { rm -rf "$O"; cp -R "$T/origin.saved" "$O"; git -C "$R" fetch -q --prune origin; }
reset_origin

# Review round 2 (P-c): a branch gone from origin but still in the clone's remote-tracking refs (the dry run does not
# prune them) is kept as not_on_origin: the tip is read from the run's store, never from the clone.
OK_TIP="$(git --git-dir="$O" rev-parse refs/heads/proto/ok)"
git --git-dir="$O" update-ref -d refs/heads/proto/ok
eq "  (the setup) the clone still tracks proto/ok" "$OK_TIP" "$(git -C "$R" rev-parse -q --verify refs/remotes/origin/proto/ok)"
run_prune
eq "review round 2: a dry run with proto/ok gone from origin exits 0" 0 "$RC"
has "review round 2: proto/ok, gone from origin, is kept as not_on_origin" "keep    proto/ok: not_on_origin (origin has no such branch now)" "$OUT"
eq "  ...and the clone's remote-tracking ref is still there (the dry run prunes nothing)" "$OK_TIP" "$(git -C "$R" rev-parse -q --verify refs/remotes/origin/proto/ok)"
reset_origin

# Review round 2 (P-i): origin's proto/ok moves to an uncontained commit between the tip read and the compare-and-swap
# delete (the gh shim moves it during proto/ok's pull-request lookup). The delete's lease fails and the branch is kept.
git -C "$R" checkout -q --detach refs/remotes/origin/proto/ok; echo 'export const late = 1;' >"$R/src/late.ts"; commit "late code"
LATE="$(git -C "$R" rev-parse HEAD)"; git -C "$R" checkout -q trunk
git -C "$R" push -q origin "$LATE:refs/heads/side/late"   # carries the objects; the shim only moves the ref
gh_shim "case \"\$*\" in *proto/ok*) git --git-dir='$O' update-ref refs/heads/proto/ok $LATE ;; esac"
OUT="$(cd "$R" && PATH="$T/bin:$PATH" bash "$PRUNE_C" --repo acme/app --apply 2>&1)"; RC=$?
eq "review round 2: --apply with a racing push exits 0" 0 "$RC"
has "review round 2: proto/ok, moved on origin after its tip was read, is kept as tip_moved" "keep    proto/ok: tip_moved (origin no longer holds" "$OUT"
eq "  ...and origin still holds the late commit" "$LATE" "$(git --git-dir="$O" rev-parse -q --verify refs/heads/proto/ok)"
gh_shim; reset_origin

# Review round 2 (P-g): the run's store is removed at exit. The gh shim lists TMPDIR while the run is going, which shows
# the store was made there.
mkdir -p "$T/tmpdir"
gh_shim "ls '$T/tmpdir' >>'$T/during'"
run_prune TMPDIR="$T/tmpdir"
gh_shim
has "  (the setup) the store was in TMPDIR during the run" "prune-contained." "$(cat "$T/during" 2>/dev/null)"
eq "review round 2: the run's store is removed at exit" "" "$(ls -A "$T/tmpdir")"

echo "$PASS/$((PASS + FAIL)) passed."
[ "$FAIL" -eq 0 ]
