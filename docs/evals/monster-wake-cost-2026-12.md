# Monster wake cost by context size (engsys#456)

An idle merge or maintenance monster wakes every `heartbeat_minutes` (default 10) and resends its whole context. A 10-minute wake reads that context from the prompt cache. On Claude Opus 4.8 it costs $0.50 per million context tokens: $0.025 at 50k tokens and $0.35 at 700k. Cost per wake is linear in context size, and a 4-minute wake, inside the 5-minute cache lifetime, costs the same as a 10-minute one. In these runs (`claude -p` on a subscription login, Claude Code 2.1.348, Opus 4.8) Claude Code wrote its cache entries with the 1-hour lifetime, so a 10-minute gap did not expire them. The threshold rests on that observation: the rotation trades the per-wake read cost against the cache write a relaunch pays, and that trade puts the cheapest threshold near 200000 tokens. Under 5-minute caching every 10-minute wake would re-write the whole context at 12.5 times the read price, and the threshold would need to be much lower.

## The data is synthetic

These numbers come from `claude -p` sessions run on the operator's Mac on the operator's Claude subscription. They are not fleet transcripts: no merge or maintenance monster transcript exists on that machine (the fleet runs on another host). Each session held inert padding that the model was told to ignore, so a wake carried a one-line prompt and a one-word answer. A real wake adds its tool calls and their output on top of the context read measured here.

| Item | Value |
| --- | --- |
| Runs (UTC, from `date -u`) | 2026-12-18T02:45:34Z to 2026-12-18T03:08:19Z |
| Model | `claude-opus-4-8`, effort `high` (the fleet's `MERGE_MODEL` / `MAINTAIN_MODEL` and `MERGE_EFFORT` / `MAINTAIN_EFFORT` in `ff-engsys-fleet/fleet/fleet.conf`) |
| CLI | Claude Code 2.1.348, `--tools "" --strict-mcp-config --setting-sources project --disable-slash-commands`, no API key or auth token in the environment |
| Sessions | 12: three per context size (about 50k, 150k, 400k and 700k tokens) |
| Excluded | none. All 12 first requests and 24 wakes succeeded on their first attempt, and each wake began its full 600 s (or 240 s) after the previous call returned. None failed or stalled, so none was rerun for this Mac's network outage (which ended at 03:51Z) |
| Wakes | 24: per size, two sessions woken twice at 10-minute gaps (4 wakes) and one control session woken twice at 4-minute gaps (2 wakes) |
| Wake timing | each `claude -p --resume` began 600 s (or 240 s for the control) after the previous call returned; measured start-to-start gaps were 602 to 667 s and 242 to 280 s |
| Prices | Anthropic's published table, https://platform.claude.com/docs/en/about-claude/pricing, read 2026-12-18. Opus 4.8 per million tokens: input $5, 5-minute cache write $6.25, 1-hour cache write $10, cache read $0.50, output $25. The repo has no price table (the `llm-structured-outputs` references list none) |

Each wake's cost was computed from its usage and the prices above. It matches the increase in the CLI's own `total_cost_usd` for the session to four decimal places on every wake.

## Results

Every wake read the whole prior context from the cache and wrote only its own 51 new tokens, at the 1-hour price. No wake, at either gap, wrote a 5-minute cache entry or re-wrote the context.

| Context (tokens) | Wakes | Cache read (tokens) | Cache write, 1 h (tokens) | Cost per 10-minute wake | Cost per 4-minute wake |
| --- | --- | --- | --- | --- | --- |
| 49,761 to 50,090 | 4 + 2 | 49,708 to 50,037 | 51 | $0.0255 to $0.0256 | $0.0255 |
| 149,675 to 149,952 | 4 + 2 | 149,622 to 149,899 | 51 | $0.0754 to $0.0755 | $0.0755 to $0.0756 |
| 399,709 to 400,290 | 4 + 2 | 399,656 to 400,237 | 51 | $0.2004 to $0.2005 | $0.2007 |
| 699,912 to 700,335 | 4 + 2 | 699,859 to 700,282 | 51 | $0.3505 to $0.3506 | $0.3507 to $0.3508 |

The spread within each size is under 0.1% and comes from the padding's token count, which differs slightly between sessions. Output was 4 tokens on every wake. Each session's first request wrote its whole context at the 1-hour price: $0.50, $1.50, $4.00 and $7.00 for the four sizes. That first-request cost is also what each wake would cost if the cache had expired.

At the default 10-minute heartbeat an idle monster wakes 144 times a day. Reading 200k tokens on each wake costs $14.40 a day at list price; reading 700k costs $50.40.

## Threshold

A rotation is worth its cost when the cache reads it saves exceed the cache write it causes. Take a monster whose context starts at B tokens after a relaunch and grows by g tokens per idle wake, with a rotation at T tokens. Rotation costs about c x r x B, where r is the cache-read price. Here c is the write-to-read price ratio (20 for Opus 4.8) plus about 10 for the reads of the startup turns, so 30. The average cost per wake over one cycle is r x ((B + T) / 2 + c x B x g / (T - B)), which is lowest at T = B + sqrt(2 x c x B x g).

Neither B nor g was measured, because the fleet's transcripts are on another host. The merge monster's startup reads its `SKILL.md` and `references/runbook-details.md` (about 126,000 characters, roughly 35k tokens) on top of the harness prompt, its config, `state.md` and a GitHub snapshot. B is therefore taken as 50k to 100k. An idle wake that re-arms a Monitor or runs one `NOOP` tick adds about 1k to 3k tokens; an acting wake adds more. g is taken as 1k to 10k.

| B | g | Cheapest T | Extra cost per wake at 200k | at 140k | at 700k |
| --- | --- | --- | --- | --- | --- |
| 50k | 1k | 104k | 29% | 7% | 260% |
| 50k | 3k | 144k | 7% | 0% | 164% |
| 50k | 10k | 223k | 1% | 17% | 78% |
| 100k | 1k | 177k | 1% | 10% | 128% |
| 100k | 3k | 234k | 2% | 47% | 77% |
| 100k | 10k | 344k | 30% | 152% | 30% |

Of the thresholds from 150k to 350k in 25k steps, 200k has the smallest worst case on this grid: at most 30% above the cheapest threshold, and at most 7% in four of the six cases. The cost curve is flat near its minimum, so the choice matters less than avoiding the extremes. The old window-based default of 700k for `[1m]` models costs 30% to 260% more per wake than the cheapest threshold.

For Claude Opus 5.5 the same table gives input $4, 1-hour write $8 and cache read $0.20 per million tokens, a ratio of 40 and c of about 50. The cheapest T moves up (120k to 416k across the grid), and 200k stays within 17% of it except where B is 100k and g is 10k (56%).

That matters because `fleet.conf` plans to move `MERGE_MODEL` to Opus 5.5 after a week of clean journals. On Opus 5.5 prices the threshold with the smallest worst case on this grid is 225k or 250k, each at most 35% above the cheapest, against 56% for 200k. If the merge monster moves to Opus 5.5, raising its `rotate_context_tokens` to 250000 in its config is the matching change; the default stays at 200000 while both monsters run on Opus 4.8.

## Limitations

- The sessions were `claude -p` sessions; the fleet runs interactive sessions with `--remote-control`. The 1-hour cache lifetime was observed for this CLI version on a subscription login. A monster whose cache writes used the 5-minute lifetime would re-write its context on every 10-minute wake at $6.25 per million tokens, 12.5 times the read cost, and would want a much lower threshold.
- B, g and the startup-read term in c are estimates, not fleet measurements. A run of the same summary over real monster transcripts (per-wake usage from the main thread) would replace them.
- The model's quality at large context sizes was not measured. A lower threshold also keeps the monster's working context smaller, which this cost model does not count.
