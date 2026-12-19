---
description: "Build a demoable throwaway version to test whether it is worth building. Only the brief lands on main."
argument-hint: "[what you believe and who it is for, or the slug of an open prototype to resume]"
---

Follow `## Prototype` in [<engsys-root>/workflows/explore-workflow.md](<engsys-root>/workflows/explore-workflow.md).

Idea or slug: $ARGUMENTS

`/prototype` answers "is it worth building?" with a demoable throwaway on a `proto/<slug>` branch in its own
worktree, inside a timebox (default `1d`). The operator's checkout is never switched. Only the brief reaches the
default branch, through a docs-only PR; the code never does, and `/promote <slug>` is the one way on. Fake data or
the operator's own only: for anything real users, real data or credentials will touch, use `/spec` instead.

1. Stale list: first run `node <engsys-root>/lib/spec-slice.mjs --open --stale-lines` and print what it prints.
   It never blocks.
2. Brief first: write `docs/specs/<slug>.md` from `spec-proto.md.tmpl` (at most 3 questions, in one batch), then
   run `node <engsys-root>/scripts/explore-start.mjs --repo <owner/name> docs/specs/<slug>.md` as its own command (at
   most a `cd <dir> &&` or `cd <dir>;` prefix, never chained after other commands, also on a re-run). No other edit before
   it exits 0. Once it exits 0, your next reply opens with the `C1` to `C3` lines and `K1` it printed above its
   `started` line: as text before any other tool call, or else atop the reply that ends your turn.
3. Optional single lens (Leith or Melvin), given the committed brief's path as its baseline.
4. Build and checkpoint: mark every shortcut `PROTO(<slug>): <what is faked> -> <what real needs>`. At every change
   of approach, before every reply and at least every 10 tool calls, log one line, overwrite `## Next step` and run
   `node <engsys-root>/scripts/explore-checkpoint.mjs <slug>`. It regenerates the shortcut ledger, commits, checks,
   pushes and reports the timebox; on `T3` or `T4`, stop and ask.
5. Smoke-test the demo path, record it in `## Smoke evidence`, checkpoint, and print `K4`.

Resume: `/prototype <slug>` runs `explore-start.mjs --resume <slug>` and continues from the brief's `## Next step`.
Beyond the checkpoint's own push, any write needs the operator's go-ahead in this session, whatever the brief records.

Every step, message and exit code is in `explore-workflow.md` § Prototype; follow it, not this summary.
