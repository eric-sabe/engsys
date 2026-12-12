#!/usr/bin/env bash
# pre-push-hooks.test.sh — the platform pre-push gates (stacks/platform/{android,ios}/hooks) run their build when a
# pushed diff touches the platform path, however long the diff is (engsys#385).
#
# Each hook asks `git diff --name-only` whether a pushed path starts with its prefix. Read through a pipe into grep -q
# under pipefail, a long diff that lists a matching path early let git die of SIGPIPE after the match, and the hook
# then skipped its build (SC2337). A stub git prints a matching path and then 200,000 more lines, which makes that
# race certain on the old code.
set -u
here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ANDROID_HOOK="$here/stacks/platform/android/hooks/pre-push-gradle.sh"
IOS_HOOK="$here/stacks/platform/ios/hooks/pre-push-xcodebuild.sh"
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY

T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
pass=0 fail=0
ok() { pass=$((pass + 1)); echo "  ok   $1"; }
bad() { fail=$((fail + 1)); echo "  FAIL $1"; [ -z "${2:-}" ] || printf '%s\n' "$2" | head -20 | sed 's/^/       /'; }

# A stub git: `git diff --name-only` prints $DIFF_FIRST (when set) and then $DIFF_MORE filler lines.
mkdir -p "$T/bin"
cat >"$T/bin/git" <<'EOF'
#!/bin/bash
case "$1" in
  diff)
    [ -z "${DIFF_FIRST:-}" ] || printf '%s\n' "$DIFF_FIRST"
    [ "${DIFF_MORE:-0}" -eq 0 ] || yes 'zz/unrelated/path/to/a/file/that/is/not/on/the/platform.txt' | head -n "$DIFF_MORE"
    ;;
  hash-object) echo 4b825dc642cb6eb9a060e54bf8d69288fbe4904b ;;
  *) exit 1 ;;
esac
EOF
printf '#!/bin/sh\necho GRADLE-RAN\n' >"$T/bin/gradlew-stub"
printf '#!/bin/sh\necho SWIFTLINT-RAN\n' >"$T/bin/swiftlint"
printf '#!/bin/sh\necho XCODEBUILD-RAN\n' >"$T/bin/xcodebuild"
chmod +x "$T/bin/git" "$T/bin/gradlew-stub" "$T/bin/swiftlint" "$T/bin/xcodebuild"
mkdir -p "$T/work/packages/android" "$T/work/packages/ios/App"
cp "$T/bin/gradlew-stub" "$T/work/packages/android/gradlew"

PUSH_LINE="refs/heads/topic 1111111111111111111111111111111111111111 refs/heads/topic 2222222222222222222222222222222222222222"
run_hook() { # run_hook <hook> <first path or ''> <filler lines> → RC, OUT
  RC=0
  OUT="$(cd "$T/work" && printf '%s\n' "$PUSH_LINE" | env PATH="$T/bin:$PATH" DIFF_FIRST="$2" DIFF_MORE="$3" bash "$1" origin url 2>&1)" || RC=$?
}

echo "== android: pre-push-gradle.sh"
run_hook "$ANDROID_HOOK" packages/android/app/Main.kt 0
case "$OUT" in *GRADLE-RAN*) ok "a short diff that touches the Android path runs the Gradle gate" ;; *) bad "short diff: the gate did not run" "$OUT" ;; esac
run_hook "$ANDROID_HOOK" packages/android/app/Main.kt 200000
case "$OUT" in *GRADLE-RAN*) ok "…and so does a 200,000-line diff that lists the Android path first" ;; *) bad "long diff: the gate was skipped (rc $RC)" "$OUT" ;; esac
run_hook "$ANDROID_HOOK" "" 200000
if [ "$RC" = 0 ] && [ -z "$OUT" ]; then ok "a long diff that never touches the Android path skips the gate"; else bad "long unrelated diff: expected a silent skip (rc $RC)" "$OUT"; fi

echo "== ios: pre-push-xcodebuild.sh"
run_hook "$IOS_HOOK" packages/ios/App/AppDelegate.swift 0
case "$OUT" in *XCODEBUILD-RAN*) ok "a short diff that touches the iOS path runs the build" ;; *) bad "short diff: the build did not run" "$OUT" ;; esac
run_hook "$IOS_HOOK" packages/ios/App/AppDelegate.swift 200000
case "$OUT" in *XCODEBUILD-RAN*) ok "…and so does a 200,000-line diff that lists the iOS path first" ;; *) bad "long diff: the build was skipped (rc $RC)" "$OUT" ;; esac
run_hook "$IOS_HOOK" "" 200000
if [ "$RC" = 0 ] && [ -z "$OUT" ]; then ok "a long diff that never touches the iOS path skips the build"; else bad "long unrelated diff: expected a silent skip (rc $RC)" "$OUT"; fi

echo
echo "pre-push-hooks.test: $pass passed, $fail failed"
[ "$fail" = 0 ]
