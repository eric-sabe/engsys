# Harness review, December 2026 (engsys#461)

On 2026-12-18 (UTC), in chat, the operator closed the harness phase of project 41 with three decisions, each taken from a measurement run the same day. Tier L keeps both spec modes, with `fixed` as the default. The build role's effort, the worker time-limit line and the monster rotation threshold stay as #457, #458 and #456 set them. The prompt audit and the harness audit run again when the fleet next adopts a model for any role after this review.

This record is for whoever runs those audits next. It assumes the reader knows the fleet's roles and the Tier L spec workflow (`core/workflows/spec-workflow.md`), but has not seen the four measurements. Each section gives the decision, the figures it rests on and the caveats its measurement states; the full method and per-run data are in the linked eval documents.

The phase began with two audits run after Anthropic's "Unhobbling agent harnesses" (https://claude.dev/blog/unhobbling-agent-harnesses/): a prompt audit on 2026-12-09 and a harness audit on 2026-12-17. Issues #456 to #460 turned their findings into changes and measured them.

| Decision | Setting | PR | Measurement |
| --- | --- | --- | --- |
| Tier L spec modes | both kept; `spec.tier_l_mode` defaults to `fixed` | #475 (modes), #477 (measurement) | [spec-mode-2026-12.md](spec-mode-2026-12.md) |
| Effort per role | build role `high` (was `medium`); implement and review workers keep `high` | #476 | [effort-sweep-2026-12.md](effort-sweep-2026-12.md) |
| Worker time-limit line | kept in the worker frame | #473 | [worker-time-limit-2026-12.md](worker-time-limit-2026-12.md) |
| Monster rotation threshold | 200,000 tokens by default | #468 | [monster-wake-cost-2026-12.md](monster-wake-cost-2026-12.md) |
| Re-audit trigger | the next model the fleet adopts for any role after 2026-12-18 | #461 | none |

All four measurements ran on 2026-12-18. Their model runs used the operator's Claude subscription through the `claude` CLI, with no API key, and their blind judges ran through the `agy` (Gemini) and `codex exec` (GPT) CLIs. The costs are the `claude` CLI's `total_cost_usd` for the model runs, the list price of the tokens used; nothing was billed per token, so the figures rank options by token spend and say nothing about subscription quota.

## Tier L keeps both spec modes, with `fixed` as the default

Tier L has two modes (#459). `fixed` runs each persona of the design panel as its own subagent. `on-demand` has one author write the whole draft with the panel's guidance files, and keeps Nyx's review, Jody's planning and the sanity check as separate subagents. The operator kept both because each wins on something the other does not. The judges credited the `fixed` specs with mechanical enforcement and larger test plans, and the operator judged `fixed` the better fit for audited or regulated work, where a predictable process matters; the measurement did not test predictability or audit fit. `on-demand` cost about half as much and took about 40% less time. Spec quality did not separate the modes. `fixed` stays the default (`spec.tier_l_mode: fixed` in `engsys.config.example.yaml`, and `fixed` when the key is unset), and a project or a single spec opts into `on-demand`. No mode was retired, so the workflow, the template, the config example and the tests keep both.

The measurement ran `/spec` three times in each mode on one input: the goal and clarifications behind `SPEC-2026-INTENT-GRADIENT`, the most recent Tier L spec, from a copy of the repository at that spec's parent commit. Cost and wall time separate the modes with no overlap between the ranges:

| Measure | `fixed` (3 runs) | `on-demand` (3 runs) |
| --- | --- | --- |
| Notional cost per spec, USD, mean (range) | 37.11 (29.38 to 45.19) | 18.69 (16.04 to 21.59) |
| Wall time, minutes, mean (range) | 75.4 (64.6 to 85.6) | 45.7 (42.5 to 52.1) |
| Subagents started | 10 to 12 | 3 to 4 |

Spec quality does not separate the modes beyond the spread between runs of one mode. Two blind judges compared each cross-mode pair in both orders, and they disagree: Gemini 4 Neon preferred the `fixed` spec in 14 of 18 sessions and GPT-6.2 Sol in 8 of 18, so together they preferred `fixed` in 22 of 36. By `on-demand` run, `fixed` won 11 of 12 sessions against o1, 5 of 12 against o2 and 6 of 12 against o3. Both judges ranked the `on-demand` runs o2 over o3 over o1 in all 12 within-mode sessions, so the best and worst `on-demand` runs fall on either side of the `fixed` specs. In their stated reasons the judges credited the `fixed` specs with mechanical enforcement (approval checks read from a pinned base, merge-time and push-time gates) and larger test plans, and faulted them for repetition and for contradictions between a decision log and the sections built from it. They credited the `on-demand` specs with internal consistency and faulted them for leaving security boundaries to agent instructions. These tallies come from the third judging round; the first two were excluded because their redaction leaked the mode or deleted spec content.

The measurement states these caveats:

- One input spec and three runs per mode. The cost and time separation is clear at that size; a quality result is not.
- Cost is notional, as above.
- Some of `fixed`'s cost and time comes from continuation turns: a headless session ended its turn while panel subagents were still running and needed a scripted reply to go on. An operator at the terminal would not need them.
- The installed harness already contained the design this input asked for, so every run was primed by the answer. Both modes saw the same harness, so the comparison between them stays fair, but absolute quality and the size of the gap may differ on another input.
- The operator's second turn was reconstructed from short assents in the original session, and GitHub was an offline stand-in.
- The `fixed` specs are about 3.4 times longer, and LLM judges tend to prefer longer answers, so a judge preference for `fixed` may be partly length.
- Blinding is partial, with tells left in both modes: the `fixed` specs keep their reconciliation tables and renamed UX finding ids, one `fixed` spec keeps two upper-case references to the UX persona, and the `on-demand` specs keep sentences saying Nyx reviewed the full draft.
- GPT showed a position bias (it picked the first spec in 20 of 30 sessions); swapping the order cancels it. Each judge split 4 of its 9 cross-mode pairs by order, so each judge's preference rests on few pairs it held in both orders.

## The build role runs at `high` effort; the worker defaults stay `high`

The interactive build role (`BUILD_EFFORT` in `fleet.conf`, model `claude-opus-5-5`) moves from `medium` to `high`. The implement worker (`claude-sonnet-5-5`) and the review worker (`claude-opus-5-5`) keep `high`, the default in `worker-run.mjs` and `worker-package.mjs`. The investigate and design roles were not measured and keep `medium`. Nyx's sessions think with no explicit effort, so Nyx gets none.

The sweep replayed issues #333, #334 and #335 on the Qwen4 eval's gym at `low`, `medium` and `high`, six runs per level for the build role and the review worker and three for the implement worker. A blind Gemini judge compared runs of the same role, issue and repetition at different levels.

| Role | `high` against `medium` (judge pairs) | Cost per completed task, `high` / `medium` |
| --- | --- | --- |
| Build | `high` 5, `medium` 0, tie 1 | $4.46 / $2.39 |
| Implement worker | `high` 2, `medium` 0, tie 1 | $2.43 / $1.05 |

`high` beat `low` in every pair for both roles. Per run the build role at `high` costs 1.56 times `medium` ($3.72 against $2.39); one of its six `high` runs failed the scope gate, which raises the per-task ratio to 1.9. The review worker at `high` reported 31 plausible findings in six reviews, 12 of them verified by the Qwen4 eval's second campaign, against 16 (6 verified) at `medium` and 6 (4 verified) at `low`. Per plausible finding, `high` was the cheapest level: $0.37 against $0.47 at `medium`.

The measurement states these caveats:

- Three short issues, three to six runs per cell and one judge model. The direction is consistent (the lower level never won a pair), but a margin of one or two runs would not survive this sample.
- The judge may prefer longer patches. It picked the larger patch in 24 of the 25 level-against-level pairs it decided, so the size of the `high` advantage is uncertain even where its direction is consistent.
- The two worker roles ran outside worker-run's sandbox, so the measurement covers the model's response to the frame and not the sandbox.
- The first runs shared the machine with other work at high load and through a network outage; wall time from before a concurrency cap is left out of the medians.
- Other providers' workers were not measured.

## The worker time-limit line stays

The worker frame states the run's time limit in minutes and tells the worker to stop with `STATUS: BLOCKED` (or a review `VERDICT`) and say what remains if the work will not fit. The line stays by #458's decision rule. The eval amended its design three times on 2026-12-18 (at about 04:16, 04:42 and 04:56 UTC), and each amendment tightened the rule. The last added the judge condition after the first 300 s run had started (04:55:47 UTC) but before any binding result was read. The rule as amended: at the 300 s limit, the only one that bound, the with-line arm must complete at least as many tasks as the arm without it, pooled over all limits as well, and the judge must not prefer the arm without it on balance.

| Condition | With the line | Without the line |
| --- | --- | --- |
| Completed tasks at 300 s | 5 of 6 | 2 of 6 |
| Completed tasks, pooled over 300 s, 900 s and 3,600 s | 14 of 15 | 10 of 15 |
| Judge pairs won at 300 s (1 tie) | 7 | 4 |

The operator confirmed the line knowing its trade-off. At the production limit of 3,600 s the limit never bound (0 of 6 runs), and at 900 s it bound once (1 of 12). All 7 of the with-line arm's judge wins at 300 s were against runs that timed out, which count as no change. Where both runs of a pair finished, the judge preferred the run without the line in 11 of 16 pairs, and in 11 of 13 at 300 s and 900 s. The rule does not use that split and it was not planned before the results were read, so the measurement treats it as a signal to watch: it suggests the line makes a finished run less thorough. No run ended `BLOCKED` in either arm, so the line did not make workers stop and report what remained. With it, runs finished sooner (pooled median 246 s against 322.5 s among finished runs), and none of the 12 runs at 300 s and 900 s started the full test suite, against 4 of 12 without it, which points the same way.

The measurement states these caveats:

- The runs were simulated outside worker-run, with one model (Sonnet at `high`) on three gym issues and 3 to 6 runs per cell, so they measure the model's response to the frame and not the sandbox or the receipt checks.
- The judge is one model family (Gemini) reading diffs without running them, and pairs share runs.
- The 900 s and 3,600 s cells were killed 60 s after the limit, slightly understating the time-out share; both arms got the same extra time.
- Each worktree's path, which the frame names, contained the arm label, so a worker could have read its own arm.
- Load on the shared machine ranged from about 15 to above 200.

## Monsters rotate at 200,000 tokens

An idle merge or maintenance monster is relaunched once its context passes `rotate_context_tokens`, which now defaults to 200,000 tokens for every model. The old default took 70% of an assumed compaction window, 700,000 tokens for a `[1m]` model. The threshold bounds cost per wake: an idle monster resends its whole context every 10-minute heartbeat.

The measurement woke 12 `claude -p` sessions on Claude Opus 4.8 at four context sizes. Every wake, at 10-minute and 4-minute gaps, read its whole context from the prompt cache, because Claude Code wrote 1-hour cache entries. Cost per wake is linear in context size: $0.0255 at 50k tokens, $0.0755 at 150k, $0.2005 at 400k and $0.3506 at 700k. At 144 wakes a day, reading 200k tokens costs $14.40 a day and reading 700k costs $50.40.

A cost model trades those reads against the cache write a relaunch pays. Over a grid of estimated startup sizes (50k to 100k tokens) and growth per idle wake (1k to 10k), 200,000 had the smallest worst case of the thresholds from 150k to 350k: at most 30% above the cheapest threshold for each case, and at most 7% in four of the six. The old 700k default cost 30% to 260% more per wake than the cheapest. On Claude Opus 5.5 prices, 225k or 250k has the smallest worst case (at most 35% above the cheapest, against 56% for 200k). The operator's decision (2026-12-18) keeps the single 200,000 default, which suits Opus 4.8, the maintenance monster's model. engsys's own fleet scaffold already runs the merge monster on Opus 5.5 (`MM_MODEL=claude-opus-5-5` in `core/fleet/scaffold/fleet/fleet.conf`). For Opus 5.5 the eval favours 225k to 250k, so a merge monster on Opus 5.5 should set `rotate_context_tokens: 250000` in its config.

The measurement states these caveats:

- The data is synthetic: `claude -p` sessions holding inert padding, on the operator's Mac, not fleet transcripts. A real wake adds tool calls and their output on top of the context read.
- The startup size, the growth per wake and the startup-read term of the cost model are estimates, not fleet measurements.
- The 1-hour cache lifetime was observed for one CLI version (2.1.348) on a subscription login. A monster whose writes used the 5-minute lifetime would re-write its context on every wake at 12.5 times the read price and would want a much lower threshold.
- Quality at large context sizes was not measured.

## The next model the fleet adopts triggers a re-audit

When the fleet adopts a new model for any role after this review (2026-12-18), the prompt audit and the harness audit run again, and so do the #457 effort sweep and the #458 time-limit measurement, on the new model. Each decision above was measured on the models the fleet ran in December 2026 (Opus 5.5, Sonnet 5.5 and, for the monsters, Opus 4.8), and the effort levels in particular are calibrated per model. The move of the fleet's `fable` tier to Claude Fable 5.2 (#455) does not count: it happened inside this phase, before the audits and measurements that the trigger re-runs. A re-run can start from the method sections of the four eval documents.
