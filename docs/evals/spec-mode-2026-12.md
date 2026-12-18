# Tier L spec modes measured on one spec, December 2026

Measured on 2026-12-18 for engsys#460, so that #461 can choose the default Tier L mode from data. The two modes come from #459 (PR #475, head `033898128adf033535cff56677338e43386b217c`). `fixed` runs today's panel loop in `core/workflows/spec-workflow.md` Phase 4. `on-demand` has one author write the draft with the panel's guidance files (`core/workflows/spec-tier-l-on-demand.md`). Both modes keep Nyx, Jody and the Phase 6 sanity check as separate subagents. After the runs, #475 moved to `d3caaf8`. That commit rejects an empty `tier_l_mode` and holds the `on-demand` testing strategy on unresolved Gary findings when the author starts a Gary subagent. No run left `tier_l_mode` empty or started Gary in `on-demand` mode, so neither change touches these results.

On one Tier L input, three runs per mode, `on-demand` cost half as much and finished in 40% less time, and the ranges of the two modes did not overlap on either measure. The specs it wrote were a third as long. On quality the two blind judges disagree. Gemini preferred the `fixed` spec in 14 of 18 cross-mode sessions. GPT preferred `fixed` in 8 of 18: it preferred o2 to the `fixed` specs in 5 of 6 sessions and o3 in 4 of 6, while o1 lost to them in 5 of 6. Together the judges preferred `fixed` in 22 of 36 sessions, and the spread within `on-demand`, from o1 to o2, is as large as the gap between modes.

## Results by mode

| Measure | `fixed` (f1, f2, f3) | `on-demand` (o1, o2, o3) | Ranges overlap? |
| :--- | :--- | :--- | :--- |
| Notional cost, USD, mean (range) | 37.11 (29.38 to 45.19) | 18.69 (16.04 to 21.59) | no |
| Wall time, minutes, mean (range) | 75.4 (64.6 to 85.6) | 45.7 (42.5 to 52.1) | no |
| Subagents started | 10 to 12 | 3 to 4 | no |
| Spec length, lines | 1569 to 3807 | 618 to 903 | no |
| The spec's own `CT-` test case ids | 80 to 139 | 31 to 44 | no |
| Issues filed | 21 to 48 | 20 to 28 | yes |
| Nyx required changes | 6 to 8 | 9 to 11 | no |
| Sanity-check findings above nit | 7 to 15 | 10 to 17 | yes |
| Cross-mode judge sessions won, Gemini | 14 of 18 | 4 of 18 | see below |
| Cross-mode judge sessions won, GPT | 8 of 18 | 10 of 18 | see below |

Cost is the Claude CLI's `total_cost_usd`, the API-equivalent list price of every request the run made, its subagents included. All runs used the operator's Claude subscription, so nothing was billed per token; the figure measures token spend at list prices. It is cumulative across the resumed turns of a session. Pricing every request in the transcripts independently (main session plus every subagent file, deduplicated by message id) gave totals within 4% of it: 3.8% lower for f1 and within 1.4% for the other five runs. That cross-check prices Opus 5.5 and Sonnet 5.5 at list and Opus 4.8 at the rates that reproduce the CLI's own per-model figure; every cost in this document is the CLI's `total_cost_usd`.

Nyx's count is the number of required or must-fix changes Nyx itself listed. `on-demand` Nyx reviewed a whole single-author draft and asked for more changes (9 to 11) than `fixed` Nyx, which reviewed the merged Leith and Melvin sections (6 to 8). In `fixed` mode, Gary added 29, 31 and 37 comprehension findings on top before the sanity check ran; f1 and f3 marked 13 and 18 of theirs blocking or serious. `on-demand` has no Gary subagent; its author applies `gary.md` while writing.

## Results by run

| Run | Mode | Cost USD | Minutes | Turns | Subagents | Spec lines | CT ids | Issues | Nyx | Sanity (blocker / should-fix / nit) | Contract checks |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- | :--- |
| f1 | fixed | 36.77 | 75.9 | 5 | 11 | 2408 | 80 | 48 | 8 | 15 required, 1 optional | pass; bare `CT-NN` shorthand in prose |
| f2 | fixed | 29.38 | 64.6 | 4 | 10 | 1569 | 114 | 21 | 6 | 1 / 6 / 2 | pass |
| f3 | fixed | 45.19 | 85.6 | 4 | 12 | 3807 | 139 | 34 | 7 | 15 findings | pass |
| o1 | on-demand | 18.44 | 42.6 | 2 | 3 | 770 | 31 | 28 | 9 | 1 / 9 / not counted | pass |
| o2 | on-demand | 21.59 | 52.1 | 3 | 4 | 618 | 44 | 25 | 11 | 1 / 16 / 18 | pass; bare `CT-NN` shorthand in prose |
| o3 | on-demand | 16.04 | 42.5 | 2 | 3 | 903 | 33 | 20 | 10 | 4 / 12 / 5 | pass |

"CT ids" counts the distinct case ids under the spec's own prefix (`CT-GRADIENT-`, `CT-GRAD-`, `CT-LADDER-`, `CT-DGRAD-`, `CT-RIGOR-`), sub-prefixed ids such as `CT-GRAD-SEC-03` included and other specs' ids such as `CT-SDD-` excluded.

The sanity checks do not share a severity scale: f1 and f3 listed required fixes without marking blockers, while the `on-demand` checks did. o2's author ran a second sanity check after fixing the first one's findings, and it found 1 blocker, 4 should-fix items and 13 nits; the other five runs ran one check.

Every run's subagents ran on Opus 5.5 except Nyx, which ran on Opus 4.8 as `nyx.md` pins it, and Aaron in f3, on Sonnet 5.5. f3 was the only run whose panel brought in Aaron; the `fixed` runs all brought in Otto. No `on-demand` author started a persona subagent beyond Nyx and Jody: each wrote every section itself with the guidance files, including `otto.md` where it judged `TW-5` to fire.

"Contract checks" are the checks #475 ships, run on each spec as the session left it. `validateSpecFrontmatter` passed, and so did `activate` from `land-spec.mjs` (status, one `status:` line, tier S, M or L). Each spec also has `tier: L` with `tier_l_mode` equal to the mode the run forced, a Testing Strategy with `CT-<SLUG>-NN` ids, and an `## Outcome` heading. All 176 filed issues open with a parseable `engsys:issue-meta` block, and every board item has Phase and Owner set. f1 and o2 also cite test cases by a bare shorthand such as `CT-61` in prose and tables. `spec-workflow.md` Phase 3 forbids that, because contract-check matches ids by substring, but no shipped check catches it.

## Judge preference

Two judges read each pair blind: Gemini 4 Neon through `agy` and GPT-6.2 Sol through `codex exec` (read-only sandbox), both at high effort, each pair in both orders. Each read the operator's request and answers (`goal.md`) and two specs labelled A and B. The prompt asks which spec the judge would approve for an implementer working with no help from the author. It weighs operator fit first, then implementability, safety, the test plan and internal consistency, and it says length is no virtue. The 9 cross-mode pairs and 6 within-mode pairs gave 60 sessions, all of which returned a parseable verdict and none a tie. This is the third round of judging, run 2026-12-18 from 15:15Z; the first two are excluded below.

Before judging, each spec was redacted in place (`bin/redact.mjs`). Mode names became `[mode]` ("Tier: **L, mode [mode]**", `tier L [mode]`) and `tier_l_mode` became `tier_mode`, so every mention of the modes reads the same in both modes' specs. An attribution that opens a paragraph, such as `Author: Melvin (4B, revision 2 after Nyx and Gary).`, `_(Marcelo. ...` or `*(Guidance: \`melvin.md\`. ...`, lost that sentence; the rest of the paragraph stayed. The match is case-sensitive and only at a paragraph's start. Panel persona names (Leith, Melvin, Gary, Marcelo, Otto, Aaron, Jody) became the part of the spec each covers ("Melvin" became "architecture", `leith.md` became `product.md`), in prose, code spans and code blocks alike. Gary's finding ids became `UXR-NN`, and panel step ids (4A to 4G) became "Phase 4". A handful of sentences that describe the loop itself were reworded: "The orchestrator settled these where the panel sections disagreed", "The parent reconciled the three 4A/4B sections", f3's "Panel: Leith, Melvin, Otto, then Nyx and Gary, ..." and the process checklist items that list who enriched the draft. Nyx stays, because both modes run Nyx as a subagent.

`bin/redact-audit.mjs` writes the diff of each original against its redacted copy to `audit/<run>.diff`, and I read every changed line. Removed lines are only the frontmatter `tier_l_mode:` line and lines that held nothing but an attribution: 1 in f1, 4 in f2 (two "Revised after Nyx (4C) and Gary (4D)" notes and one "Parent applied the outside-section patches" note), 1 in f3, 1 in o1, 1 in o2, 2 in o3 (one `*(Guidance: ...)*` line). Changed lines: f1 117, f2 93, f3 125, o1 21, o2 12, o3 14, almost all persona renames (108, 89 and 116 in the `fixed` specs; 17, 7 and 10 in the `on-demand` specs), the rest mode words, attribution sentences and step ids. No test case, acceptance criterion, eval, anchor or ruling row was removed. Besides the removed attribution lines, which cite decision ranges, two process checklist items (in f1 and f2) lost the decision range they cite. `bin/leak-check.mjs` then found no mode word, panel persona name (including in code), Gary finding id, step id or opening attribution in the six redacted specs. Made case-insensitive after judging, it finds two upper-case `GARY` references left in f2 (see Limitations).

| Pair | `fixed` won, Gemini | `fixed` won, GPT | `fixed` won, both |
| :--- | :--- | :--- | :--- |
| o1 against f1, f2, f3 | 6 of 6 | 5 of 6 | 11 of 12 |
| o2 against f1, f2, f3 | 4 of 6 | 1 of 6 | 5 of 12 |
| o3 against f1, f2, f3 | 4 of 6 | 2 of 6 | 6 of 12 |
| All cross-mode | 14 of 18 | 8 of 18 | 22 of 36 |

The judges split on o2 and o3. Gemini preferred the `fixed` specs to them in 8 of 12 sessions, while GPT preferred o2 and o3 in 9 of 12. Neither is parity under one judge; the even overall split on o3 comes from the two judges disagreeing. Four of GPT's nine cross-mode pairs split by order, and in each it picked position A both times: f1 against o1 and o3, f2 against o3, f3 against o2. Gemini also split four of nine: o2 against f2 and f3, and o3 against f2 and f3. Leaving o1 aside, each judge's preference rests on few pairs it held in both orders: for Gemini, f1 over o2 and f1 over o3; for GPT, o2 over f1, o2 over f2 and o3 over f3. Given the same folder (same pair, same order), the two judges picked the same winner in 16 of 30 folders, and in 8 of the 18 cross-mode folders.

Within a mode, both judges, in both orders, ranked the `on-demand` runs o2 over o3 over o1 (12 of 12 sessions). The `fixed` runs have no consistent order: of six judge and pair combinations, four gave the same winner in both orders and two split, and on f1 against f2 the two judges picked different winners. The judges' position bias pulls opposite ways (GPT picked A in 20 of 30 sessions, Gemini in 10 of 30), and the order swap cancels it. No round-3 verdict mentions a truncated or cut-off section.

In their stated reasons, the judges credited the `fixed` specs with mechanical enforcement (approval checks read from a pinned base, merge-time and push-time gates, trusted issue authors) and with larger test plans. They faulted them for repetition and for contradictions between a decision log and the sections built from it. They credited the `on-demand` specs with internal consistency, phase orders that keep the default branch working, and, in GPT's reading of o2 and o3, closer adherence to the operator's promotion decisions, the prompt's first criterion. GPT called several of those choices close and named the `fixed` spec's stronger contract enforcement and tests as the case for the other side. They faulted them for leaving security boundaries to agent instructions.

## What the difference exceeds

For cost and wall time, the difference between modes exceeds the spread within either mode: the most expensive `on-demand` run cost $21.59 and the cheapest `fixed` run $29.38, and the slowest `on-demand` run took 52.1 minutes against 64.6 for the fastest `fixed` run. Spec length, test case count and subagent count separate the same way.

For spec quality, it does not. The direction depends on the judge: Gemini preferred `fixed` against each `on-demand` run (6, 4 and 4 of 6), and GPT preferred o2 and o3 to the `fixed` specs (5 and 4 of 6) but not o1 (1 of 6). The two judges agree on the `on-demand` order: o2 beat o1 in all four of their sessions, while o2 against the `fixed` specs won 7 of 12 (Gemini 2 of 6, GPT 5 of 6). So the best and worst `on-demand` runs sit on either side of the `fixed` specs, and three runs per mode with two judges that disagree cannot say which mode writes the better spec.

## Method

The input is `docs/specs/intent-gradient-universal-specs.md` (`SPEC-2026-INTENT-GRADIENT`, Tier L, committed 2026-12-04 in `355d6e3`), the most recent Tier L spec in `docs/specs/`; the other four were added together on 2026-10-15 with no earlier history. The starting goal and clarifications come from the session that produced the spec, read from its transcript: the operator's two messages that opened the work (16:57Z and 17:11Z on 2026-12-04) and the operator's answers to the author's numbered questions (17:18Z to 18:04Z), all given before the persona loop started at about 18:05Z. The spec's `## Operator Inputs` section records the same decisions. The opening message's last sentence, "Research and propose.", was dropped because `/spec` replaces it.

Each run started from a fresh copy of the engsys repository at `2100470`, the parent of `355d6e3`, with its history cut at that commit so neither the spec nor anything later was reachable. engsys from #475's head was installed into it in copy mode (`install install --config`, `spec.tier_l_mode: fixed`, issue tracker GitHub) and committed. Its git remote was a local bare repository.

Each session ran `claude -p` with `--model claude-opus-5-5 --effort high --permission-mode bypassPermissions --setting-sources project,local --strict-mcp-config` and no MCP servers. `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` and `CLAUDE_CODE_OAUTH_TOKEN` were checked unset before every run, and every turn's init record reports `apiKeySource: none`. `gh` was an offline stand-in that keeps issues and Projects boards in a file; it answers `gh issue`, `gh label` and the `gh project` subcommands, and refuses `gh api` and `gh pr`. `GH_CONFIG_DIR` pointed at an empty folder, so the real `gh` had no credentials. `land-spec.mjs` was not run, because it needs GitHub.

The operator's replies were scripted and identical for both modes except for the mode word (appendix). Turn 1 is the `/spec` request. Turn 2 answers the clarifying questions and forces the mode with `tier L fixed` or `tier L on-demand`. Unless the board had items and the session's last reply mentioned the sanity check, the runner then sent a fixed continuation reply, up to three times. The `fixed` runs needed it two or three times each, because a headless session ended its turn while panel subagents were still running. Among the `on-demand` runs, only o2 needed it, once. Wall time is the sum of the turns' durations; the scripted replies were sent at once.

Runs went in interleaved pairs: f1 and o1 at 05:03Z, f2 and o2 at 05:46Z, then f3 when o2 finished (06:38Z) and o3 when f2 finished (06:51Z), never more than three at once. The last run finished at 08:04Z. Other work shared the machine, and the 1-minute load average at the starts was 58.2 (f1, o1), 63.5 (f2, o2), 20.3 (f3) and 18.6 (o3), and between 12.7 and 49.1 at the ends. Load affects wall time; it should not affect token use.

The operator approved these runs in chat on 2026-12-18 at 02:42Z, on the condition that every run use the subscription CLIs (`claude`, `agy`, `codex exec`), with no pricing step first.

## Excluded runs

Two pilot runs were stopped during turn 2 and are excluded. In turn 1 both found that the copy of engsys installed under `.claude/` already contains the design this spec asked for, and both proposed porting it instead of designing it. All six counted runs got one added line in the sandbox instructions, telling the session to treat the installed copy as the tool it runs and not as a design reference. The pilots used $2.48 (fixed) and $1.71 (on-demand), priced from their transcripts. No counted run failed on a network or harness error.

Two earlier rounds of judging are excluded; their verdicts and the reason are kept in `excluded/judge-v1/` and `excluded/judge-v2/`. The first round of judging (60 sessions, 06:22Z to 08:42Z on 2026-12-18) is excluded, because its redaction left mode and authorship signals. f1's blind copy kept "Tier: **L, mode fixed**." in all 20 of its sessions, and `> Author:` blockquote lines survived in f2 (4) and f3 (1) while o1's plain `Author:` lines were removed. That round gave `fixed` 26 of 36 cross-mode sessions: Gemini 15 of 18 (against o2, 4 of 6) and GPT 11 of 18 (against o2, 2 of 6). The second round (60 sessions from 14:11Z) fixed that leak but deleted real content. Its attribution pattern was case-insensitive and matched continuation lines such as "  author can later edit", then skipped the rest of the paragraph: 18 lines of f2's Security § 2 (the end of the OQ-5 ruling, MUST-FIX-6, the OQ-6 and OQ-7 rulings) and 18 lines of f3 (NYX-REQ-01 and the OQ-5 envelope ruling). Its line filter on `on-demand` and `tier_l_mode` dropped design rows in both modes, among them f1's CT-GRADIENT-07, AC-ARCH-02 and E-07, f2's CT-GRAD-10, o2's CT-DGRAD-01 and -03 and o3's CT-RIGOR-02. Gemini cited a truncation in all 18 round-2 sessions that included f2 or f3. That round gave `fixed` 23 of 36: Gemini 15 of 18, GPT 8 of 18.

Across the three rounds, Gemini's preference for `fixed` held at 14 or 15 of 18, and GPT's moved from 11 to 8 of 18, the change coming from o2 and o3. In round 1 both judges favoured `fixed` overall; in rounds 2 and 3, GPT favours `on-demand` overall while Gemini still favours `fixed`. The conclusion stands: cost and time separate the modes, and quality does not.

## Limitations

- The installed harness is a later build of the same project and already contains the result of this spec: `/spike`, `/prototype`, `/promote`, `/spec`, specs at Tier S. Every session read it while running `/spec`, so every spec is primed by the answer, despite the sandbox line. Both modes saw the same harness, so the comparison between modes stays fair. Absolute quality and the size of the gap may differ on an input the harness does not already answer.
- Turn 2 is a reconstruction, not the operator's words. In the original session the operator answered with short assents ("docs only PR is fine", "Agreed", "Agree", "I like /spec and the aliaes"). The script spells out the decision each assent accepted, worded after the spec's `## Operator Inputs`. It answers the questions the original session asked, whatever each run asked, and every run got the same answers.
- GitHub was simulated. Jody's board and issues, and the sanity check's queries, went to the offline `gh` stand-in, and `land-spec.mjs` did not run, so no spec PR was opened and the landing path was checked only through `activate()`.
- Cost is notional. On a subscription, `total_cost_usd` is the list price the same tokens would cost on the API, not a charge; it ranks the modes by token spend and says nothing about subscription quota.
- Length bias favours `fixed`. The `fixed` specs are 3.4 times longer on average (1569 to 3807 lines against 618 to 903), and LLM judges tend to prefer longer answers even when told length is no virtue, as this judge prompt does. The judge preference for `fixed` may be partly length.
- One input, three runs per mode. The cost and time separation is clear at this size; the quality result is not.
- Each session's `<engsys-root>` was the copy-mode install inside an untrusted workspace (`claude -p` was never run interactively there), so the project's `permissions.allow` list was ignored. The bypass permission mode makes that list moot. Whether the project hooks ran was not checked, and both modes ran under the same conditions.
- The `fixed` runs' continuation turns are a headless artefact. An operator at the terminal would not need them, but each one costs a resumed turn, and some of the `fixed` cost and time comes from them.
- Blinding is partial, and tells survive in both modes. The `fixed` specs keep their reconciliation and decision tables, their renamed UX finding ids (13 to 53 `UXR-` references in each `fixed` spec, none in the `on-demand` specs) and their length. The `on-demand` specs keep sentences such as "Written after the Nyx review resolved" and "Nyx reviewed the full draft as a separate subagent". Renaming also left odd text, mostly in the `fixed` specs, which held far more persona names: 163 in f1 and 169 in f3 (49 in f2) against 21, 4 and 7 in the `on-demand` specs, so phrases such as "testing testing strategy" or "the architecture recommends" appear mostly on the `fixed` side. f2 also keeps two upper-case `GARY` references ("the listed GARY items are applied" and a `GARY:` row in a code block), which the round-3 leak check missed because it matched names in title and lower case only. They are a `fixed`-mode tell of the same kind as the `UXR-` ids. The renaming also rewrote real agent identifiers in design content, such as o1's `core/agents/jody.md`, which became `core/agents/planning.md`. That happened in both modes, at 25 to 31 lower-case persona identifiers per `fixed` spec and 8 to 15 per `on-demand` spec.
- Two judges, one prompt, and they disagree on two of the three `on-demand` runs. A third judge, or the operator, would break the tie.

## Files

The harness, inputs, transcripts index and raw judge output are outside the repository, in `/Users/eric/git/engineering/evals/spec-mode/` on the operator's machine:

- `bin/run-spec.sh` runs one `/spec` session, `shims/gh` is the offline GitHub stand-in, and `inputs/` holds the operator script and the judge prompt.
- `bin/usage.mjs`, `bin/txcost.mjs`, `bin/contract.mjs` and `bin/agents.mjs` score a run; `runs/<id>/` holds each run's logs, `usage.json`, `contract.json` and project copy.
- `bin/redact.mjs`, `bin/redact-audit.mjs` and `bin/leak-check.mjs` blind the specs, write the line-by-line audit to `audit/<run>.diff` and check the result; `bin/judge-prep.mjs`, `bin/run-judge.sh` and `bin/judge-summary.mjs` run the judging. `judge-map.json` maps the blind folders to runs, and `judge/summary.json` holds every verdict.
- `excluded/` holds the two pilot runs and, in `excluded/judge-v1/` and `excluded/judge-v2/`, the first two judging rounds, each with `REASON.txt`.

## Appendix: the operator script

Turn 1, sent as the first prompt (the operator's words, verbatim, typos kept):

```text
/spec In this engineering harness, our workflows were built around great user experience, high performance, security/privacy, and Grade A testing.  This is perfect when you know what you want to take to market.  It's ultra overkill when you want to try out an idea or prototype a thing.  Let's consider workflows that would give us gradient of the design slash commands that give us some flexibility.

I think every path needs to build a spec, so that we're never relying on context to know what we're doing/what we've done.  I was suprised to read that S didn't create a spec!  Consider and then build a spec for this work :)
```

Turn 2, with `<mode>` set to `fixed` or `on-demand` (reconstructed from the operator's assents; see Limitations):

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
