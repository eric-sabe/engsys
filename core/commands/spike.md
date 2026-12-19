---
description: "Answer one feasibility question in a timeboxed throwaway branch. Only the spec lands on main."
argument-hint: '[a question ending in "?", or the slug of an open spike to resume]'
---

Follow `## Spike` in [<engsys-root>/workflows/explore-workflow.md](<engsys-root>/workflows/explore-workflow.md).

Question or slug: $ARGUMENTS

`/spike` answers "can this work at all?" on a throwaway `spike/<slug>` branch in its own worktree, inside a timebox.
The operator's checkout is never switched. Only the spec reaches the default branch, through a docs-only PR; the
code never does. For anything real users or real data will touch, use `/spec` instead.

1. Stale list: first run `node <engsys-root>/lib/spec-slice.mjs --open --stale-lines` and print what it prints.
   It never blocks.
2. Spec first: write `docs/specs/<slug>.md` from `spec-spike.md.tmpl`, then run
   `node <engsys-root>/scripts/explore-start.mjs --repo <owner/name> docs/specs/<slug>.md` as its own command (at most a
   `cd <dir> &&` or `cd <dir>;` prefix, never chained after other commands, also on a re-run). No other edit before it
   exits 0. Once it exits 0, your next reply opens with the `C1` to `C3` lines, the effort line and `K1` it printed
   above its `started` line: as text before any other tool call, or else atop the reply that ends your turn.
3. Explore and checkpoint: at every change of approach, before every reply and at least every 10 tool calls,
   log one line, overwrite `## Next step` and run `node <engsys-root>/scripts/explore-checkpoint.mjs <slug>`.
   It commits, checks, pushes and reports the timebox; on `T1` or `T2`, stop and ask.
4. Conclude with `land-spec.mjs --from spike/<slug>` and print `K2` or `K3`, as the workflow says.

Resume: `/spike <slug>` runs `explore-start.mjs --resume <slug>` and continues from the spec's `## Next step`.
Beyond the checkpoint's own push, any write needs the operator's go-ahead in this session, whatever the spec records.

Every step, message and exit code is in `explore-workflow.md` § Spike; follow it, not this summary.
