# Effort levels per role: the December 2026 sweep

The interactive build role moves from `medium` to `high` effort, and both Anthropic worker roles keep `high`. In blind
judgments between runs of the same role and issue, the `high` run beat the `medium` run in 7 of 9 pairs (2 ties) and
the `low` run in 9 of 9. The review worker at `high` reported 31 plausible findings in six reviews (12 of them verified
by C2), against 16 at `medium` (6 verified) and 6 at `low` (4 verified). The price is cost per completed task: $4.46 for the build role at `high` against $2.39 at `medium`, and
$2.43 against $1.05 for the implement worker. Nyx's sessions think without an explicit effort, so Nyx keeps none.

This note is for whoever next changes an effort default in `fleet.conf` or the worker scripts. It assumes the reader
knows the fleet roles and the worker contract (`docs/multi-provider-spec.md`) but has not seen the gym.

## Setup

The gym belongs to the Qwen4 eval (`evals/qwen4/gym/` beside this repository). It replays issues #333, #334 and #335
from the base commits the eval's second campaign (C2) used, with the inputs C2's contestants saw: issue text with
amendments, spec slices and the base suite. Every run in this sweep used the operator's Claude subscription through
the `claude` CLI. Each run's init event showed `apiKeySource` `none`, so no run used an API key. Costs are the CLI's
`total_cost_usd`, the list price of the tokens used, and are notional: nothing was billed per token. The runs took
place on 2026-12-18 between 02:48 and 07:56 UTC.

| Role | Model | How it ran |
| --- | --- | --- |
| Interactive build | `claude-opus-5-5` (`BUILD_MODEL`) | Isabelle in headless Claude Code, `--effort <level>`, the gym contestant's flags, persona and brief |
| Implement worker | `sonnet` alias, answered by `claude-sonnet-5-5` | worker-run's anthropic adapter, run outside worker-run (below) |
| Review worker | `opus` alias, answered by `claude-opus-5-5` | the same, reviewing C2's Sonnet diff of each issue |

Roles 2 and 3 ran outside worker-run because the operator chose that. Inside worker-run's macOS sandbox the `claude`
child cannot reach the subscription login, and the operator ruled out running worker-run unsandboxed or with a token.
The harness reads what worker-run would run from #464's code at run time, so it cannot drift from a copy:

- The stdin frame comes from the lines of `core/scripts/worker-run.mjs` that build it, evaluated with the run's
  package.
- The CLI call goes through `stacks/tooling/provider-anthropic/scripts/anthropic.mjs` and
  `core/scripts/workers/_claude-cli.mjs`, called with worker-run's arguments, its `CLAUDE_CODE_EFFORT_LEVEL` and its
  time limit: 3600 s for implement, 2700 s for review, enforced with SIGKILL on the CLI's own process.
- The verdict comes from worker-run's footer regex and receipt rule.

The runs used #464 at `7cdcf6e`. Its later commit `b2de4bb` changes only what the dispatch log keeps.

The package (manifest, `contract/`, `brief.md`, `verify.md`) has worker-package's layout but is built from the gym's
C2 inputs; worker-package and the live-issue fetch took no part. For implement runs, the harness then made the
conductor's single commit, so the gym's gates apply unchanged.

The build role has six runs per level (two per issue) and the review worker six (two per issue). The implement worker
has three (one per issue), because its first round already gave the same order as the build role.

## What counts as quality

The gym's gates pass at every base commit with no change at all, as #458's review found, so a passing gate shows only
that a run broke no existing test. The gates and the run's own end state are therefore hygiene measures. An implement
or build run counts as completed when it passes every gate and does not end `INCOMPLETE`, `REFUSED` or `BLOCKED`.

Quality comes from blind judgments by Gemini 4 Neon (high) through `agy`, the gym's judge. Each judgment is two
sessions with the candidates' order swapped, and a split between the two orders counts as a tie. Implement and build
runs got two kinds of judgment:

- Against C2: the run against C2's Sonnet version of the same issue, the gym's standard head to head.
- Level against level: the `low`, `medium` and `high` runs of one role, issue and repetition, judged in pairs. This
  comparison bears on the choice directly. The C2 comparison mixes in everything else that differs from C2's setup,
  such as the worker frame in place of the contestant brief.

A review run's quality is its recall: the share of the findings C2's verification pass confirmed or partly confirmed
on the same Sonnet diff that the review reports. One Gemini session scores each review without seeing its level. The
same session also counts review findings outside that list and marks which look like real defects, without
verifying them. "Plausible findings" is the recalled findings (verified) plus those (unverified).

Each level is chosen from cost per completed task weighed against these quality measures, never from gate pass rate.

## Results

Wall time counts only runs started under the three-run cap described under Limits; the per-run table marks the others.

### Interactive build role, `claude-opus-5-5`, six runs per level

| Level | Runs | Completed | Cost per completed task | Cost per run, median (range) | Thinking tokens per run, median | Judge vs C2: sweep / C2 / tie | Wall minutes, median |
| --- | --- | --- | --- | --- | --- | --- | --- |
| low | 6 | 6 | $1.26 | $1.32 ($0.69 to $1.81) | 5k | 0 / 6 / 0 | 11 (5 runs, 8.8 to 16) |
| medium | 6 | 6 | $2.39 | $2.29 ($1.39 to $3.35) | 13.2k | 2 / 3 / 1 | 15 (4 runs, 11 to 16) |
| high | 6 | 5 | $4.46 | $3.53 ($2.15 to $5.87) | 26.2k | 4 / 1 / 1 | 17 (4 runs, 13 to 46) |

Level against level (blind pairs, same issue and rep):

- low vs high: low 0, high 6, tie 0
- low vs medium: low 0, medium 6, tie 0
- medium vs high: medium 0, high 5, tie 1

### Implement worker, `claude-sonnet-5-5`, three runs per level

| Level | Runs | Completed | Cost per completed task | Cost per run, median (range) | Thinking tokens per run, median | Judge vs C2: sweep / C2 / tie | Wall minutes, median |
| --- | --- | --- | --- | --- | --- | --- | --- |
| low | 3 | 3 | $0.77 | $0.82 ($0.48 to $1.00) | 5.9k | 0 / 3 / 0 | 14 (3 runs, 13 to 22) |
| medium | 3 | 3 | $1.05 | $0.97 ($0.60 to $1.58) | 8.3k | 0 / 3 / 0 | 19 (3 runs, 13 to 24) |
| high | 3 | 2 | $2.43 | $1.66 ($0.91 to $2.29) | 22k | 0 / 2 / 1 | 27 (3 runs, 19 to 28) |

Level against level (blind pairs, same issue and rep):

- low vs high: low 0, high 3, tie 0
- low vs medium: low 0, medium 3, tie 0
- medium vs high: medium 0, high 2, tie 1

### Review worker, `claude-opus-5-5`, six runs per level

| Level | Runs | Valid verdicts | Cost per review | Cost per run, median (range) | Plausible findings per run, median (range) | Verified + unverified, all runs | Recall of C2-verified findings, median (range) | CLEAN verdicts | Wall minutes, median |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| low | 6 | 6 | $0.59 | $0.55 ($0.48 to $0.75) | 1 (0 to 2) | 4 + 2 | 0.09 (0 to 0.13) | 4 of 6 | 0.8 (3 runs, 0.8 to 1.9) |
| medium | 6 | 6 | $1.24 | $1.18 ($1.01 to $1.60) | 2.5 (2 to 4) | 6 + 10 | 0.09 (0 to 0.25) | 3 of 6 | 13 (3 runs, 8.8 to 15) |
| high | 6 | 6 | $1.93 | $1.84 ($1.34 to $2.61) | 4.5 (3 to 8) | 12 + 19 | 0.22 (0.09 to 0.5) | 0 of 6 | 9.3 (3 runs, 7.5 to 12) |

### Every run

| Run | Cost | Turns | Thinking tokens | Wall min | Load at start | Gates / status or verdict | Judge vs C2 or recall |
| --- | --- | --- | --- | --- | --- | --- | --- |
| r1-high-333-1 | $3.47 | 55 | 34579 | 46.2 | 81 | pass / COMPLETE | gym |
| r1-high-333-2 | $3.58 | 57 | 32751 | 18.5 | 22.98 | fail (out_of_scope) / COMPLETE | gym |
| r1-high-334-1 | $5.87 | 95 | 28426 | 67.7 (before the cap) | - | pass / COMPLETE | tie (order flip) |
| r1-high-334-2 | $4.23 | 65 | 23995 | 16.2 | 13.13 | pass / COMPLETE | c2 |
| r1-high-335-1 | $3.00 | 67 | 15735 | 66.9 (before the cap) | - | pass / COMPLETE | gym |
| r1-high-335-2 | $2.15 | 48 | 10990 | 12.7 | 26.76 | pass / COMPLETE | gym |
| r1-low-333-1 | $1.40 | 34 | 3644 | 66.9 (before the cap) | - | pass / COMPLETE | c2 |
| r1-low-333-2 | $1.23 | 22 | 8462 | 12.4 | 20.43 | pass / COMPLETE | c2 |
| r1-low-334-1 | $1.81 | 37 | 6555 | 16.1 | 68.09 | pass / COMPLETE | c2 |
| r1-low-334-2 | $1.72 | 34 | 6322 | 11.1 | 23.18 | pass / COMPLETE | c2 |
| r1-low-335-1 | $0.72 | 22 | 1507 | 10.8 | 41.76 | pass / COMPLETE | c2 |
| r1-low-335-2 | $0.69 | 19 | 1545 | 8.8 | 16.1 | pass / COMPLETE | c2 |
| r1-medium-333-1 | $2.24 | 39 | 20251 | 16.4 | 44.67 | pass / COMPLETE | c2 |
| r1-medium-333-2 | $2.34 | 36 | 23112 | 15.4 | 14.09 | pass / COMPLETE | tie (order flip) |
| r1-medium-334-1 | $3.24 | 62 | 9607 | 67.8 (before the cap) | - | pass / COMPLETE | c2 |
| r1-medium-334-2 | $3.35 | 67 | 16891 | 15.3 | 24.82 | pass / COMPLETE | c2 |
| r1-medium-335-1 | $1.77 | 47 | 5792 | 66.4 (before the cap) | - | pass / COMPLETE | gym |
| r1-medium-335-2 | $1.39 | 34 | 5764 | 10.9 | 20.05 | pass / COMPLETE | gym |
| r2-high-333-1 | $1.66 | 42 | 28228 | 27.9 | 18.77 | pass / IMPLEMENTED | tie (order flip) |
| r2-high-334-1 | $2.29 | 64 | 22038 | 26.5 | 16.35 | pass / BLOCKED | c2 |
| r2-high-335-1 | $0.91 | 30 | 6642 | 19.4 | 77.03 | pass / IMPLEMENTED | c2 |
| r2-low-333-1 | $0.82 | 31 | 5862 | 22.1 | 214.69 | pass / IMPLEMENTED | c2 |
| r2-low-334-1 | $1.00 | 36 | 6751 | 12.6 | 17.34 | pass / IMPLEMENTED | c2 |
| r2-low-335-1 | $0.48 | 20 | 1128 | 14.1 | 51 | pass / IMPLEMENTED | c2 |
| r2-medium-333-1 | $0.97 | 28 | 8327 | 18.9 | 13.36 | pass / IMPLEMENTED | c2 |
| r2-medium-334-1 | $1.58 | 54 | 11470 | 24 | 77.63 | pass / IMPLEMENTED | c2 |
| r2-medium-335-1 | $0.60 | 24 | 2772 | 12.6 | 20.01 | pass / IMPLEMENTED | c2 |
| r3-high-333-1 | $1.34 | 21 | 8219 | 7.3 (before the cap) | - | FINDINGS | recall 0.5, 4 plausible (4 verified) |
| r3-high-333-2 | $1.55 | 24 | 10264 | 11.8 | 16.51 | FINDINGS | recall 0.125, 3 plausible (1 verified) |
| r3-high-334-1 | $2.61 | 38 | 17881 | 31.5 (before the cap) | - | FINDINGS | recall 0.091, 7 plausible (1 verified) |
| r3-high-334-2 | $2.40 | 41 | 17444 | 9.3 | 25.95 | FINDINGS | recall 0.182, 8 plausible (2 verified) |
| r3-high-335-1 | $1.99 | 41 | 14443 | 28.9 (before the cap) | - | FINDINGS | recall 0.25, 5 plausible (2 verified) |
| r3-high-335-2 | $1.70 | 31 | 12439 | 7.5 | 20.93 | FINDINGS | recall 0.25, 4 plausible (2 verified) |
| r3-low-333-1 | $0.50 | 6 | 356 | 7.1 (before the cap) | - | FINDINGS | recall 0.125, 1 plausible (1 verified) |
| r3-low-333-2 | $0.48 | 4 | 537 | 0.8 | 24.56 | FINDINGS | recall 0.125, 1 plausible (1 verified) |
| r3-low-334-1 | $0.75 | 11 | 1021 | 5 (before the cap) | - | CLEAN | recall 0.091, 2 plausible (1 verified) |
| r3-low-334-2 | $0.73 | 11 | 884 | 1.9 | 11.85 | CLEAN | recall 0.091, 2 plausible (1 verified) |
| r3-low-335-1 | $0.59 | 7 | 134 | 5.4 (before the cap) | - | CLEAN | recall 0, 0 plausible (0 verified) |
| r3-low-335-2 | $0.48 | 6 | 431 | 0.8 | 23.54 | CLEAN | recall 0, 0 plausible (0 verified) |
| r3-medium-333-1 | $1.23 | 22 | 6353 | 16.9 (before the cap) | - | FINDINGS | recall 0.25, 2 plausible (2 verified) |
| r3-medium-333-2 | $1.01 | 13 | 5849 | 14.7 | 17.09 | FINDINGS | recall 0.25, 2 plausible (2 verified) |
| r3-medium-334-1 | $1.60 | 24 | 6653 | 35.5 (before the cap) | - | CLEAN | recall 0.091, 4 plausible (1 verified) |
| r3-medium-334-2 | $1.37 | 21 | 6277 | 8.8 | 23.86 | CLEAN | recall 0.091, 3 plausible (1 verified) |
| r3-medium-335-1 | $1.13 | 25 | 4169 | 28.9 (before the cap) | - | CLEAN | recall 0, 2 plausible (0 verified) |
| r3-medium-335-2 | $1.10 | 20 | 5660 | 13.4 | 12.29 | FINDINGS | recall 0, 3 plausible (0 verified) |

## Choice per role

The interactive build role (`BUILD_EFFORT` in `fleet.conf`) moves to `high`. The judge preferred the `high` run in
every pair against `low` (6 of 6) and in 5 of 6 against `medium`, with one tie. Against C2's Sonnet version, `high`
won 4 of 6 and lost 1, `medium` won 2 and lost 3, and `low` lost all 6. Cost per completed task is $4.46 at `high`,
1.9 times `medium`'s $2.39, and one of the six `high` runs failed the scope gate; that one failure carries part of
the ratio, since per run `high` costs 1.56 times `medium` ($3.72 against $2.39). The change buys better work, as far as
the judge can tell it apart from longer work (Limits), for about two dollars more per task. The investigate and design roles share `BUILD_MODEL`'s model but were not measured and keep
`medium`.

The implement worker keeps `high`, the default in both `worker-run.mjs` and `worker-package.mjs`. The `high` run beat
`low` on all three issues and `medium` on two, with one tie. It costs $2.43 per completed task against $1.05 at
`medium`. One `high` run ended `BLOCKED`: it made every edit through Python heredocs in Bash, the CLI denied the one for the
test file, and the worker stopped without trying its Edit tool. The judge still preferred that run's diff over the
`low` run's. No level beat C2's Sonnet contestant, which ran with the full contestant brief at `high`.

The review worker keeps `high`. Low and medium said `CLEAN` on 7 of 12 diffs where C2's verification pass had confirmed
8 to 11 findings; `high` said `FINDINGS` on all six. Per plausible finding, `high` is the cheapest level: $0.37,
against $0.47 at `medium` and $0.59 at `low` (total cost over total plausible findings in each cell). The ranking
holds on verified findings alone: 12 at `high`, 6 at `medium`, 4 at `low`.

Only `fleet.conf`'s `BUILD_EFFORT` changes value. The worker default in `worker-run.mjs` keeps `high` and gains a
comment naming the models and this measurement. `worker-package.mjs` writes its own default (also `high`) into every
package, so it is the default that reaches a worker in practice; it keeps `high` and gains a comment pointing here.

## Nyx check

Nyx's frontmatter pins `claude-opus-4-8` and sets no effort. Claude Code ran Nyx with thinking in every session
checked; the counts below are assistant content blocks, read without the text.

| Session | Model | Thinking blocks / assistant messages |
| --- | --- | --- |
| Engsys Nyx as a subagent in an installed repository, 2026-08-13 | `claude-opus-4-8` | 6 / 25 |
| The same, 2026-08-14 (the latest on the pinned model on this machine) | `claude-opus-4-8` | 10 / 38 |
| Nyx subagent in another repository, 2026-12-09 (its Nyx names `opus`) | `claude-opus-5-5` | 16 / 41 |
| Probe today: Nyx subagent of a `--effort low` parent, 7-line review | `claude-opus-4-8` | 1 per session, 18 to 22 thinking tokens |
| Probe today: Nyx subagent of a `--effort low` parent, 30-line review | `claude-opus-4-8` | 1 to 2 per session, 1,166 to 1,988 thinking tokens |
| Probe today: `--agent nyx --effort low` and `medium`, the same review | `claude-opus-4-8` | 1 each, 12 to 20 thinking tokens |
| Probe today: `--agent nyx --effort low`, a 7-line review | `claude-opus-4-8` | 0 |

Nyx under a low-effort parent still thinks, so `core/agents/nyx.md` gets no `effort` key. The subagent probes also
tried `effort: low` and `effort: high` in the frontmatter, one session each; thinking stayed within the range above,
so this Claude Code version (2.1.348) showed no measurable effect from that key on so short a task.

## Limits

- Three short issues, three to six runs per cell, and one judge model. The level-against-level result is consistent
  across issues and repetitions (the lower level never won a pair), but a margin of one or two runs between `medium`
  and `high` would not survive this sample.
- The judge may prefer longer patches. In 24 of the 25 level-against-level pairs it decided, it picked the larger
  patch (by bytes), and the exception was 2% smaller. In 8 of the 9 `medium` against `high` pairs, `high`'s patch had
  11% to 79% more changed lines; the ninth, a tie, was 7% smaller. A preference for length cannot be separated from a
  preference for quality in this data, so the size of the `high` advantage is uncertain even where its direction is
  consistent.
- The first nine build runs and the first nine reviews ran beside other lanes at a load average of 160 to 360 and
  through a network outage that ended at 03:51 UTC. From 03:59 a scheduler held the sweep to three model runs at once,
  with a harness full suite counted as one, one harness suite at a time, and from 04:17 a start gate at a 1-minute
  load under 80 (after at most 15 minutes of waiting). Each run's load at start and end is in its record. Wall time
  from before the cap is left out of the cell medians.
- Every new suite failure in a collect was re-run alone once before it counted; one health-suite failure passed alone
  and did not count. The gym's base suite was recomputed after the outage.
- Roles 2 and 3 ran without worker-run's sandbox. A sandbox that denies more commands could change what a worker does,
  as the `BLOCKED` run shows for an ordinary denial.
- Review recall is measured against C2's verification list, which is not exhaustive. The scorer judged the extra
  findings plausible from their own evidence and did not verify them.
- Costs are list-price figures from the CLI. Other providers' workers and the investigate and design roles were not
  measured.

## Excluded runs

Each excluded attempt was rerun under the same run name; the attempts are kept in the sweep's `excluded/` folder.

| Attempt | Reason |
| --- | --- |
| Build `high`/#333, `low`/#334, `medium`/#333, first attempts | Each logged an `api_retry` (network error) during the outage; stopped and rerun |
| Build `low`/#335, first attempt | Ended `INCOMPLETE` because its own full-suite run could not finish under load: a harness failure, rerun at lower load (the rerun completed) |
| Build `high`/#333, `low`/#334, `medium`/#333 and implement `low`, `medium`, `high`/#335, second starts | Stopped within two minutes of starting, when the sweep was capped at three model runs at once |
| Implement `low`/#333, first attempt | A `claude` call from the worker's own test commands went through the sweep's CLI shim and truncated the run's stream, losing its `apiKeySource`; shim fixed, rerun |
| The #333 base suite, first computation | Ran during the outage; recomputed |
