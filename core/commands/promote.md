---
description: "Decide keep, kill or iterate on a prototype (or promote a go spike) into /spec."
argument-hint: "[slug] [keep|kill|iterate]"
---

Follow `## Promote` in [<engsys-root>/workflows/explore-workflow.md](<engsys-root>/workflows/explore-workflow.md).

Slug and verdict: $ARGUMENTS

`/promote` is the only exit from a prototype, and the bridge from a `go` spike to product work. It decides from
refs, never from chat: the brief (loaded with `spec-slice.mjs --evidence`), its generated ledger and the branch's
diff. It is a judgement task: run it at the judgement tier, or dispatch Melvin for the tripwire evaluation.

1. Stale list: first run `node <engsys-root>/lib/spec-slice.mjs --open --stale-lines` and print what it prints.
   It never blocks.
2. Pick the spec and the verdict. Nothing to promote prints `P5`; a second unclear verdict prints `P6`; neither
   writes anything. A concluded prototype, or a spike that is concluded but not `go`, gets `P7`.
3. Kill: one question (`P4`), then `land-spec.mjs ... --from <branch> --discard-uncommitted`, which works with a
   dirty worktree. Print `P2`, with any `warning: not discarded` line it printed.
4. Iterate: one `## Decision log` line and a checkpoint. Print `P3`.
5. Keep (a dirty worktree gets `P8`): tripwires from the diff, the brief's obligations and lockfiles; Nyx reviews
   when `TW-3` fires; a last checkpoint, `outcome: promoted`, `land-spec.mjs --from`, `P1`, then `/spec` with
   `promoted_from`. Harden in place only with zero tripwires, and never by merging the contained branch.

Every step, message and exit code is in `explore-workflow.md` § Promote; follow it, not this summary.
