#!/usr/bin/env bash
# gate-check.sh — READ-ONLY. Has a human on the operators team approved this gate in GitHub?
# Thin wrapper over <engsys-root>/lib/gate-check.mjs (`check`); full rules in docs/gate-check.md.
#
# Usage: gate-check.sh --repo owner/name (--pr N | --issue N) --gate ID
#                      [--operators-team org/slug] [--operators login:id,login:id]
#                      --requester LOGIN --target T --kind K
#   Who counts as an operator comes from the repo's operator config, the source merge preflight uses: the
#   default branch's .claude/merge-monster.yml or .claude/engsys-operators.yml read through the GitHub API,
#   plus the host Merge Monster config (engsys#370). An unreadable or empty source → exit 1 (fail closed).
#   --operators-team / --operators   optional, and they only narrow who may approve: an entry not in the
#                     source is ignored and reported (operator_flags_ignored), never added; a deny is still
#                     judged against the whole source. The verdict's operator_source says where it came from.
#   --requester       REQUIRED: the identity that posted the request (look-alike requests are ignored)
#   --target / --kind REQUIRED: what you are about to act on; a request naming anything else → exit 1
#
# Prints one JSON verdict. Exit: 0 approved, 3 waiting, 4 denied, 1 error (incl. stale/ambiguous).
# A waiting merge gate whose head an operator already approved BEFORE the request (or the latest push) carries
# `early_approvals` {count, actors, floor_source, note}: those never count (engsys#240); relay the note so the
# operator approves once more.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
lib="$here/../../../lib/gate-check.mjs"
command -v node >/dev/null || { echo "gate-check: node not found" >&2; exit 1; }
[ -f "$lib" ] || { echo "gate-check: $lib not found (engsys core lib/ missing from this install)" >&2; exit 1; }
exec node "$lib" check "$@"
