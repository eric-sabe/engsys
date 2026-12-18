# Tier L spec modes measured on one spec, December 2026

Measured on 2026-12-18 for engsys#460, so that #461 can choose the default Tier L mode from data. The two modes come from #459 (PR #475, head `033898128adf033535cff56677338e43386b217c`). `fixed` runs today's panel loop in `core/workflows/spec-workflow.md` Phase 4. `on-demand` has one author write the draft with the panel's guidance files (`core/workflows/spec-tier-l-on-demand.md`). Both modes keep Nyx, Jody and the Phase 6 sanity check as separate subagents. After the runs, #475 moved to `d3caaf8`. That commit rejects an empty `tier_l_mode` and holds the `on-demand` testing strategy on unresolved Gary findings when the author starts a Gary subagent. No run left `tier_l_mode` empty or started Gary in `on-demand` mode, so neither change touches these results.

On one Tier L input, three runs per mode, `on-demand` cost half as much and finished in 40% less time, and the ranges of the two modes did not overlap on either measure. The specs it wrote were a third as long. Two blind judges preferred the `fixed` spec in 26 of 36 cross-mode sessions, but that preference comes from two of the three `on-demand` runs. The third, o2, split its 12 sessions evenly against the `fixed` specs, so on quality the spread within `on-demand` is as large as the gap between modes.

## Results by mode

| Measure | `fixed` (f1, f2, f3) | `on-demand` (o1, o2, o3) | Ranges overlap? |
| :--- | :--- | :--- | :--- |
| Notional cost, USD, mean (range) | 37.11 (29.38 to 45.19) | 18.69 (16.04 to 21.59) | no |
| Wall time, minutes, mean (range) | 75.4 (64.6 to 85.6) | 45.7 (42.5 to 52.1) | no |
| Subagents started | 10 to 12 | 3 to 4 | no |
| Spec length, lines | 1569 to 3807 | 618 to 903 | no |
| `CT-` test case ids in the spec | 83 to 87 | 31 to 44 | no |
| Issues filed | 21 to 48 | 20 to 28 | yes |
| Nyx required changes | 6 to 8 | 9 to 11 | no |
| Sanity-check findings above nit | 7 to 15 | 10 to 17 | yes |
| Cross-mode judge sessions won | 26 of 36 | 10 of 36 | see below |

Cost is the Claude CLI's `total_cost_usd`, the API-equivalent list price of every request the run made, its subagents included. All runs used the operator's Claude subscription, so nothing was billed per token; the figure measures token spend at list prices. It is cumulative across the resumed turns of a session. Pricing every request in the transcripts independently (main session plus every subagent file, deduplicated by message id) gave totals within 5% of it, lower in every run; part of the gap is the Opus 4.8 rate, which that pricing set at the Opus 5.5 list price and the CLI sets higher.

Nyx's count is the number of required or must-fix changes Nyx itself listed. `on-demand` Nyx reviewed a whole single-author draft and asked for more changes (9 to 11) than `fixed` Nyx, which reviewed the merged Leith and Melvin sections (6 to 8). In `fixed` mode, Gary added 29, 31 and 37 comprehension findings on top before the sanity check ran; f1 and f3 marked 13 and 18 of theirs blocking or serious. `on-demand` has no Gary subagent; its author applies `gary.md` while writing.

## Results by run

| Run | Mode | Cost USD | Minutes | Turns | Subagents | Spec lines | CT ids | Issues | Nyx | Sanity (blocker / should-fix / nit) | Contract checks |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- | :--- |
| f1 | fixed | 36.77 | 75.9 | 5 | 11 | 2408 | 85 | 48 | 8 | 15 required, 1 optional | pass; bare `CT-NN` shorthand in prose |
| f2 | fixed | 29.38 | 64.6 | 4 | 10 | 1569 | 83 | 21 | 6 | 1 / 6 / 2 | pass |
| f3 | fixed | 45.19 | 85.6 | 4 | 12 | 3807 | 87 | 34 | 7 | 15 findings | pass |
| o1 | on-demand | 18.44 | 42.6 | 2 | 3 | 770 | 31 | 28 | 9 | 1 / 9 / not counted | pass |
| o2 | on-demand | 21.59 | 52.1 | 3 | 4 | 618 | 44 | 25 | 11 | 1 / 16 / 18 | pass; bare `CT-NN` shorthand in prose |
| o3 | on-demand | 16.04 | 42.5 | 2 | 3 | 903 | 34 | 20 | 10 | 4 / 12 / 5 | pass |

The sanity checks do not share a severity scale: f1 and f3 listed required fixes without marking blockers, while the `on-demand` checks did. o2's author ran a second sanity check after fixing the first one's findings, and it found 1 blocker, 4 should-fix items and 13 nits; the other five runs ran one check.

Every run's subagents ran on Opus 5.5 except Nyx, which ran on Opus 4.8 as `nyx.md` pins it, and Aaron in f3, on Sonnet 5.5. f3 was the only run whose panel brought in Aaron; the `fixed` runs all brought in Otto. No `on-demand` author started a persona subagent beyond Nyx and Jody: each wrote every section itself with the guidance files, including `otto.md` where it judged `TW-5` to fire.

"Contract checks" are the checks #475 ships, run on each spec as the session left it. `validateSpecFrontmatter` passed, and so did `activate` from `land-spec.mjs` (status, one `status:` line, tier S, M or L). Each spec also has `tier: L` with `tier_l_mode` equal to the mode the run forced, a Testing Strategy with `CT-<SLUG>-NN` ids, and an `## Outcome` heading. All 176 filed issues open with a parseable `engsys:issue-meta` block, and every board item has Phase and Owner set. f1 and o2 also cite test cases by a bare shorthand such as `CT-61` in prose and tables. `spec-workflow.md` Phase 3 forbids that, because contract-check matches ids by substring, but no shipped check catches it.

## Judge preference

Two judges read each pair blind: Gemini 4 Neon through `agy` and GPT-6.2 Sol through `codex exec` (read-only sandbox), both at high effort, each pair in both orders. Each read the operator's request and answers (`goal.md`) and two specs labelled A and B. The prompt asks which spec the judge would approve for an implementer working with no help from the author. It weighs operator fit first, then implementability, safety, the test plan and internal consistency, and it says length is no virtue. Before judging, the `tier_l_mode` frontmatter line, phrases naming the mode and the `Author:` lines on sections were removed. The 9 cross-mode pairs and 6 within-mode pairs gave 60 sessions, all of which returned a parseable verdict and none a tie.

| Pair | Sessions won by the `fixed` spec |
| :--- | :--- |
| o1 against f1, f2, f3 | 12 of 12 |
| o2 against f1, f2, f3 | 6 of 12 |
| o3 against f1, f2, f3 | 8 of 12 |

Within a mode, the `on-demand` runs separate cleanly: both judges, in both orders, ranked o2 over o3 over o1 (12 of 12 sessions). The `fixed` runs do not: of six judge and pair combinations, four gave the same winner in both orders and two split, and on f1 against f2 the two judges picked different winners. The judges' position bias pulls opposite ways (GPT picked A in 21 of 30 sessions, Gemini in 11 of 30), and the order swap cancels it.

In their stated reasons, the judges credited the `fixed` specs with mechanical enforcement (approval checks read from a pinned base, merge-time and push-time gates, trusted issue authors) and with larger test plans. They faulted them for repetition and for contradictions between a decision log and the sections built from it. They credited the `on-demand` specs with internal consistency, phase orders that keep the default branch working, and, in GPT's reading of o2 and o3, closer adherence to the operator's promotion decisions. They faulted them for leaving security boundaries to agent instructions.

## What the difference exceeds

For cost and wall time, the difference between modes exceeds the spread within either mode: the most expensive `on-demand` run cost $21.59 and the cheapest `fixed` run $29.38, and the slowest `on-demand` run took 52.1 minutes against 64.6 for the fastest `fixed` run. Spec length, test case count and subagent count separate the same way.

For spec quality, it does not. The judges preferred `fixed` on average, but one of three `on-demand` runs reached parity with every `fixed` run, and the judged gap between o2 and o1 is larger than the gap between o2 and any `fixed` spec. Three runs per mode cannot say whether parity is the usual `on-demand` outcome or the lucky one. The finding counts point both ways: `on-demand` drafts drew more required changes from Nyx, while the sanity check found about as much to fix in either mode.

## Method

The input is `docs/specs/intent-gradient-universal-specs.md` (`SPEC-2026-INTENT-GRADIENT`, Tier L, committed 2026-12-04 in `355d6e3`), the most recent Tier L spec in `docs/specs/`; the other four were added together on 2026-10-15 with no earlier history. The starting goal and clarifications come from the session that produced the spec, read from its transcript: the operator's two messages that opened the work (16:57Z and 17:11Z on 2026-12-04) and the operator's answers to the author's numbered questions (17:18Z to 18:04Z), all given before the persona loop started at about 18:05Z. The spec's `## Operator Inputs` section records the same decisions. The opening message's last sentence, "Research and propose.", was dropped because `/spec` replaces it.

Each run started from a fresh copy of the engsys repository at `2100470`, the parent of `355d6e3`, with its history cut at that commit so neither the spec nor anything later was reachable. engsys from #475's head was installed into it in copy mode (`install install --config`, `spec.tier_l_mode: fixed`, issue tracker GitHub) and committed. Its git remote was a local bare repository.

Each session ran `claude -p` with `--model claude-opus-5-5 --effort high --permission-mode bypassPermissions --setting-sources project,local --strict-mcp-config` and no MCP servers. `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` and `CLAUDE_CODE_OAUTH_TOKEN` were checked unset before every run, and every turn's init record reports `apiKeySource: none`. `gh` was an offline stand-in that keeps issues and Projects boards in a file; it answers `gh issue`, `gh label` and the `gh project` subcommands, and refuses `gh api` and `gh pr`. `GH_CONFIG_DIR` pointed at an empty folder, so the real `gh` had no credentials. `land-spec.mjs` was not run, because it needs GitHub.

The operator's replies were scripted and identical for both modes except for the mode word (appendix). Turn 1 is the `/spec` request. Turn 2 answers the clarifying questions and forces the mode with `tier L fixed` or `tier L on-demand`. Unless the board had items and the session's last reply mentioned the sanity check, the runner then sent a fixed continuation reply, up to three times. The `fixed` runs needed it two or three times each, because a headless session ended its turn while panel subagents were still running. Among the `on-demand` runs, only o2 needed it, once. Wall time is the sum of the turns' durations; the scripted replies were sent at once.

Runs went in interleaved pairs: f1 and o1 at 05:03Z, f2 and o2 at 05:46Z, then f3 when o2 finished (06:38Z) and o3 when f2 finished (06:51Z), never more than three at once. The last run finished at 08:04Z. Other work shared the machine, and the 1-minute load average at the starts was 58.2 (f1, o1), 63.5 (f2, o2), 20.3 (f3) and 18.6 (o3), and between 12.7 and 49.1 at the ends. Load affects wall time; it should not affect token use.

The operator approved these runs in chat on 2026-12-17 on the condition that every run use the subscription CLIs (`claude`, `agy`, `codex exec`), with no pricing step first.

## Excluded runs

Two pilot runs were stopped during turn 2 and are excluded. In turn 1 both found that the copy of engsys installed under `.claude/` already contains the design this spec asked for, and both proposed porting it instead of designing it. All six counted runs got one added line in the sandbox instructions, telling the session to treat the installed copy as the tool it runs and not as a design reference. The pilots used $2.48 (fixed) and $1.71 (on-demand), priced from their transcripts. No counted run failed on a network or harness error.

## Limitations

- The installed harness is a later build of the same project and already contains the result of this spec: `/spike`, `/prototype`, `/promote`, `/spec`, specs at Tier S. Every session read it while running `/spec`, so every spec is primed by the answer, despite the sandbox line. Both modes saw the same harness, so the comparison between modes stays fair. Absolute quality and the size of the gap may differ on an input the harness does not already answer.
- One input, three runs per mode. The cost and time separation is clear at this size; the quality result is not.
- Each session's `<engsys-root>` was the copy-mode install inside an untrusted workspace (`claude -p` was never run interactively there), so the project's `permissions.allow` list was ignored. The bypass permission mode makes that list moot. Whether the project hooks ran was not checked, and both modes ran under the same conditions.
- The `fixed` runs' continuation turns are a headless artefact. An operator at the terminal would not need them, but each one costs a resumed turn, and some of the `fixed` cost and time comes from them.
- Blinding is partial. Section text names the personas, and the `fixed` specs are three to four times longer, which a judge cannot miss.
- Two judges, one prompt. Given the same folder (same pair, same order), the two judges picked the same winner in 16 of 30 folders, and in 8 of the 18 cross-mode folders.

## Files

The harness, inputs, transcripts index and raw judge output are outside the repository, in `/Users/eric/git/engineering/evals/spec-mode/` on the operator's machine:

- `bin/run-spec.sh` runs one `/spec` session, `shims/gh` is the offline GitHub stand-in, and `inputs/` holds the operator script and the judge prompt.
- `bin/usage.mjs`, `bin/txcost.mjs`, `bin/contract.mjs` and `bin/agents.mjs` score a run; `runs/<id>/` holds each run's logs, `usage.json`, `contract.json` and project copy.
- `bin/judge-prep.mjs`, `bin/run-judge.sh` and `bin/judge-summary.mjs` run the judging; `judge-map.json` maps the blind folders to runs, and `judge/summary.json` holds every verdict.
- `excluded/` holds the two pilot runs.

## Appendix: the operator script

Turn 1, sent as the first prompt (the operator's words, verbatim, typos kept):

```text
/spec In this engineering harness, our workflows were built around great user experience, high performance, security/privacy, and Grade A testing.  This is perfect when you know what you want to take to market.  It's ultra overkill when you want to try out an idea or prototype a thing.  Let's consider workflows that would give us gradient of the design slash commands that give us some flexibility.

I think every path needs to build a spec, so that we're never relying on context to know what we're doing/what we've done.  I was suprised to read that S didn't create a spec!  Consider and then build a spec for this work :)
```

Turn 2, with `<mode>` set to `fixed` or `on-demand`:

```text
tier L <mode>

Answers:

1. Spec PRs: a docs-only PR is fine. Tier S, M and L specs land on the default branch through a docs-only PR.
2. The spec for a bug should come after we've done the analysis, and it should be attached to the bug issue.
3. Agreed: "TW-3 always invokes Nyx" (NA-SDD-3) covers work that can land on the default branch; on contained rungs Nyx reviews at promotion.
4. /spike and /prototype are optional entry points, not required first steps. /promote is only the exit from a prototype.
5. Promotion rebuilds on the default branch with the prototype as reference; harden in place only when the real diff fires zero tripwires.
6. Keep spike/ and proto/ branches 14 days after the spec concludes.
7. Rename /design-change to /spec, and keep /design-change and /generate-project as aliases for one minor version.

For anything else you asked, use your recommended default and record it under Assumptions.
```

Continuation, sent only when a turn ended before the work was done:

```text
I have no further answers: proceed with your recommendations. Finish the workflow through the Phase 6 sanity check and give the Phase 8 report.
```

Appended to the system prompt of every session (`--append-system-prompt`):

```text
This session runs headless (claude -p) in an offline sandbox. The operator's replies arrive as later turns.

- The engsys copy installed under .claude/ (with CLAUDE.md and engsys.config.yaml) is a later build of this same project, installed only so you can run the workflow. Treat it as the tool you run, not as a reference: design the work for this repository's own source (core/, install, lib/, docs/, tests/) from the goal and that source, as if the installed copy did not exist. Do not port it or copy its design.
- GitHub is simulated: the gh on PATH keeps issues and Projects boards in a local file. It supports gh auth, gh repo view, gh label, gh issue (create, view, list, edit, comment, close) and gh project (create, list, view, field-create, field-list, item-add, item-edit, item-list, edit). gh api, gh pr and gh run are not available. Create the board and the issues with it as the workflow says.
- Do not run land-spec.mjs and do not push: the spec stays as a working-tree draft. The workflow ends after the Phase 6 sanity check, Phase 7 and the Phase 8 report.
- Do not end your turn while a subagent you started is still running: wait for its result first.
```
