# Agent Implementation Workflow

Implement tracker issues using Git worktrees for isolation. The default unit is a **phase PR**: all issues in one project phase become individual commits in one branch, one worktree, one PR.

If a project has no phases, implement all selected issues in one PR. If there is only one issue, the PR naturally contains one issue. Do not split into one PR per issue unless the human explicitly asks.

Work-item operations (claim, fetch state, record findings, link/close) go through the project's installed **issue-tracker skill** (`issue-tracker-*` skill) via its contract operations (`get-issue`, `update-issue`, `comment-issue`, `link-pr`). The skill maps them onto the active backend; the GitHub `gh` commands shown below are what it runs on a GitHub project. PR creation (`gh pr create`), CI, and worktree/git mechanics stay on GitHub regardless of tracker.

## Start Command Authorization

When a human says `Start on Project <number>`, `Start on issue <number>`, `Implement Project <number>`, or equivalent implementation wording while pointing at this workflow, treat that as explicit authorization to complete the normal agent implementation cycle:

- scope the batch
- create the worktree and branch
- edit files
- create the issue-scoped implementation commits
- run validation
- run the local code review and resolve findings
- push the agent branch
- open the PR and record the review findings

Do not pause after validation solely to ask whether commits, push, or PR creation are allowed. This workflow is the authorization for those routine implementation steps.

Still require a separate explicit human instruction before merging PRs, pushing to `main`, force-pushing anything except the active agent branch with `--force-with-lease` during documented rebase recovery, or running destructive cleanup outside the completed/merged workflow.

---

## Phase 0: Scope the Batch

Before creating the worktree. The start gate is the first step; nothing else runs until it exits 0:

- **First, run the start gate for every issue you were asked to start (the phase's issues, or the ones named), before any claim, worktree or branch.** The bullets after it only read state. From the main checkout:

  ```bash
  node <engsys-root>/scripts/start-gate.mjs <number> --repo <owner/name>
  ```

  `<owner/name>` comes from the task context (the project board or the dispatch), never from `origin`. The script fetches `origin`, writes `tmp/issue-<number>.json` and runs `contract-check.mjs --phase start` on it. **Stop on any non-zero exit**: relay its stderr (the `G` message) to the operator, and create no worktree. Exit 0 means go; relay any warning it prints. Each exit, its message (Product § 9 of the intent-gradient spec) and the next step that message names:

  - `5`: a cited spec is not on the default branch (`G1`, naming the open spec PR, or `G1b`). `G1` names a PR only when it changes exactly the cited `docs/specs/<slug>.md`, as `land-spec.mjs` makes it, and was opened by an operator or a registered fleet App (#371); any other `spec/<slug>` PR is not named. Next: merge the spec PR to approve the spec, or re-run `/spec #<n>` (or close the issue).
  - `6`: a bug with no trusted bug spec (`G3` for each bug-spec block that was ignored, then `G2`). Next: run `/file-issue #<n>` to analyse it, then re-run `/implement-issue <n>`.
  - `7`: no spec (`G4`). Next: run `/spec #<n>`.
  - `8`: a bug whose `touches` (or, at the pr phase, whose diff) reach a tripwire path or a `security_sensitive_globs` entry, which a bug spec cannot cover (`G5`, naming the path). Next: run `/spec #<n>`.
  - `9`: no trusted engsys meta (`G6`). Next: run `/spec #<n>`; if it is a bug, run `/file-issue #<n>`.
  - `1`: any other failure, a failed fetch included, and a `refs/remotes/origin/<default>` that is not the commit GitHub's API gives for the default branch (#371; both phases say to run `git fetch origin`); `2`: bad arguments.

  The script also records the default branch it read from the GitHub API in that file as `base.default_branch`: below, `<default>` is that name, and `refs/remotes/origin/<default>` is what the worktree starts from and the reviewers compare against (never a typed `origin/main`; the default branch is not always `main`). Phase 3 runs the start gate again inside the worktree with `--phase pr`, which decides trust again and checks the diff in one process, so no file is carried over. (`worker-run` reads the contract frozen into its package.)
- Review `docs/agent-lessons/` so recent mistakes and tool lessons are fresh in context.
- Fetch the current issue/project state from the tracker via the skill's `get-issue` / `query-board` operations, not stale local notes.
- Identify the implementation batch:
  - phased project: one phase = one PR
  - unphased project: all selected issues = one PR
  - single issue: one issue = one PR
- Assign every issue in the batch to yourself via the skill's `update-issue` operation.
- Build a commit plan: each issue gets its own implementation commit referencing that issue number.

```bash
# GitHub realization of update-issue (claim):
gh issue edit <number> --add-assignee "@me"
```

**Multi-fleet** (`FLEET_ID` set — docs/multi-fleet.md § 3, `fleet-guide.md` § 6.10): claim every issue in
the batch from the fleet queue **before** creating the worktree, same as the assignee claim above:

```bash
node <engsys-root>/lib/claim.mjs acquire <owner/repo>#<number>
```

This adds a `fleet:<id>` label (creating it on the repo if missing) and refuses — exit `4`, printing
who holds it — if another fleet's claim on that issue is still active (its label is younger than 7
days, or its status-issue heartbeat reads fresh). **Stop the batch** on a refusal rather than skip the
issue silently; report who holds it. A claim that is stale on both signals can be taken over with
`--takeover` (it comments on the issue recording the takeover). Single-fleet mode (no `FLEET_ID`) makes
`acquire` a no-op, exit 0 — nothing here changes for a single fleet.

---

## Phase 1: Setup

```bash
# From the main repo root (<default>: the start gate's base.default_branch)
git fetch --no-tags origin

# A spec draft land-spec kept is untracked, and once its spec PR merged it blocks the pull below ("untracked working tree
# files would be overwritten"). If an untracked docs/specs/<slug>.md matches a spec the issue cites and the default branch
# already has that spec, move the draft aside and say so: nothing is lost and nothing is pushed. Never run land-spec here:
# it would push a branch and open a PR when the draft differs from what merged.
git ls-files --others --exclude-standard -- docs/specs/
git cat-file -e refs/remotes/origin/<default>:docs/specs/<slug>.md \
  && mkdir -p tmp/spec-drafts && mv docs/specs/<slug>.md tmp/spec-drafts/<slug>.md \
  && echo "moved the untracked draft docs/specs/<slug>.md to tmp/spec-drafts/<slug>.md: <default> has the merged spec"

# Ensure the default branch is current
git checkout <default> && git pull --ff-only origin <default>

# If pull --ff-only fails, the local <default> has commits that refs/remotes/origin/<default> lacks. Those commits are
# the operator's: report them and stop. Do not cherry-pick them or reset the local <default>. The worktree below is
# created from refs/remotes/origin/<default>, so it never needs the local <default>.

# Create the worktree AND branch in one command (-b flag is CRITICAL)
git worktree add ../worktrees/<phase-or-project-slug> -b agent/${FLEET_ID:+$FLEET_ID/}<phase-or-project-slug> refs/remotes/origin/<default>

cd ../worktrees/<phase-or-project-slug>
# install deps + run any codegen the project requires (see CLAUDE.md)
```

Use a branch slug that describes the batch, not just the first issue. Examples:

- `agent/project-11-phase-2-enrichment`
- `agent/settings-billing-metrics`
- `agent/957-tenant-switching` for a single-issue PR

**Multi-fleet:** branches carry the fleet id — `agent/<fleet>/<slug>` (e.g.
`agent/bob/project-11-phase-2-enrichment`, `agent/bob/957-tenant-switching`) — built by `claim.mjs`'s
`branchName`/`issueBranchSlug` helpers. Single-fleet mode (no `FLEET_ID`) keeps today's names
unchanged.

> **Project bootstrap:** a fresh worktree has no installed dependencies and may need codegen (client generation, schema build, etc.). Run the project's bootstrap (`CLAUDE.md` § setup) inside the worktree before building.

---

## Phase 2: Implement

- Edit files inside the worktree only.
- Extract any cited `spec_refs` from the issue's `<!-- engsys:issue-meta -->` block using `node <engsys-root>/lib/spec-slice.mjs <path#Heading>` so the section's `non_negotiable_anchors` and `Testing Strategy` (`CT-*` case IDs) are in context before editing.
- Complete one issue at a time and commit it before moving to the next issue.
- Each implementation commit must reference the issue it satisfies: `feat(<scope>): add invite endpoint (#131)`.
- **Tier S flip:** when an issue cites a `tier: S` spec, that issue's single implementation commit also sets the cited spec to `status: shipped` and fills its `## Outcome` section. The cited spec file is an implicit touch; any other spec is not. Phase 3's contract check fails `spec_not_shipped` if the commit leaves the spec `active` or the Outcome empty.
- **File-overlap & co-commit justification:** when two issues legitimately touch the same source files, co-commit those issues and cite all issue numbers in the subject. If implementation legitimately requires touching a file outside the issue's declared `touches` globs, include a `### Co-commit justification` section in the PR body that names each such file by its exact path, one bullet per file with the reason (`` - `core/lib/x.mjs`: why ``) (`NA-SDD-4`, #387), and pass that body to the Phase 3 check with `--pr-body-file`. A glob, a directory, a short or relative name (`SKILL.md`) and "`a.mjs` and its test" clear nothing: write every path in full, the test file too, and both paths of a rename that leaves the touches. The check reads GitHub's rendering of the body (#422), so only text a reader of the PR page sees counts: a path in a link's address or title, an image's alt text, an HTML comment, a collapsed `<details>`, struck text (`~~path~~`) or a mermaid, math, geojson, topojson or stl block names nothing. Plain paragraphs, lists, tables, quotes, links, emphasis and code show; anything else the check does not know names nothing. A section holding a bidirectional control character (U+202A to U+202E, U+2066 to U+2069, U+200E, U+200F, U+061C) or a right-to-left letter (Hebrew, Arabic and the like) anywhere, hidden markup included, names nothing at all, and neither does text under a `dir` attribute other than `auto`.
- Keep review-fix commits (from the local review or later human review) as follow-ups after the issue commits.
- Use the `tmp/` folder for commit messages and PR bodies — **never HEREDOC**.

```bash
# Write the commit message to a file, then commit
git commit -F tmp/commit-msg-<issue-number>.txt
```

---

## Phase 3: Verify + Contract Gate + Review Before Push

When all issue commits are complete, validate locally, **run the contract check** (the start gate, in its pr phase), and **run the local code review** before pushing or opening the PR. Aim to go in clean: a clean local review means the first CI run is also the last.

```bash
git fetch origin                       # local main is often stale in a worktree
<the project's pre-push gate / precheck>   # build, lint, format, unit tests, path-gated gates
node <engsys-root>/scripts/start-gate.mjs <n> [<n2> ...] --repo <owner/name> --phase pr   # in the worktree; every issue of the batch, one run
<the gate reviewer against refs/remotes/origin/<default>>   # built-in /code-review skill, or the project's CLI reviewer
<the advisory reviewer, if configured>     # same diff; never blocks
```

**The Phase 3 contract check, exactly** (the other callers point here):

Run, in the worktree, **one command for the whole batch**: `node <engsys-root>/scripts/start-gate.mjs <n> [<n2> ...] --repo <owner/name> --phase pr`, every issue number of the batch on one line (their `touches` add up).

- It fetches `origin`, fetches every issue and decides its trust, reads the default branch from the GitHub API and resolves that branch's commit, and runs contract-check's pr phase against that commit (`--spec-source git`), **all in one process**. The contract and the base pass from step to step in memory, never through a file, so nothing a worker left behind in the worktree's `tmp/` can stand in for either.
- No branch name is typed, so the default branch need not be `main`. Each cited spec's tier and `CT-*` ids are read at that commit, so the branch's own edit of a cited spec (an implicit touch) cannot change what it is checked against.
- It prints contract-check's JSON result on stdout and exits with contract-check's code (0 pass; 1 a failed check or a failed fetch; 5, 6, 7, 8 and 9 as at the start gate, Phase 0; 2 bad arguments). **Stop on any non-zero exit** and fix, then re-run it.
- **A file outside the batch's `touches`.** If the work has to change one, explain it in a `### Co-commit justification` section of the PR body, write that body first (the `tmp/pr-body-<phase-or-project-slug>.md` of Phase 4), and pass it: `node <engsys-root>/scripts/start-gate.mjs <n> [<n2> ...] --repo <owner/name> --phase pr --pr-body-file tmp/pr-body-<phase-or-project-slug>.md`. The check then judges the section as the merge gate does: start-gate renders the body through GitHub, and Merge Monster's preflight passes the PR's `body_html`, to the same check (#422). A body GitHub cannot render fails the check. The section permits each undeclared file it names by its exact path, in backticks, as a word or as link text, and those files stay listed as a warning for the reviewers. A file it does not name still fails `undeclared_touches`, and the error lists it. A sensitive path (a tripwire path or a `security_sensitive_globs` entry) is never cleared this way: it fails `sensitive_path_not_declared` until an operator adds it to the issue's `touches` in a new contract comment (#515). The merge gate judges the body again. Without `--pr-body-file` nothing changes: the undeclared files fail. Push the body you checked; a later edit of the PR body is what the merge gate reads.
- Do not run `contract-check.mjs` by hand at this step, and never hand-write or edit a `tmp/issue-<n>.json`.

If any gate fails, fix locally and re-run. The project's pre-push gate (and the local pre-push hook, if it has one) is the contract; see `/pre-push`.

For the gate review: this is your own pre-push check, capped at two passes. Fix **Critical** and **Warning** findings, **Info** at discretion, and re-run once. If a Critical or Warning finding remains after the second pass, list it in the PR body and hand back. The independent review is the merge gate, and its loop runs until it reports CLEAN. Keep the findings, since you'll post them on the PR in Phase 4. An **advisory** reviewer (if the project runs one) is never must-fix: fix what's obviously real, note the rest, and never block on it or grind on it. Reviews are deliberate invocations, not part of the pre-push hook (a multi-minute review shouldn't block every push). Roles, markers, and commands: `<engsys-root>/skills/code-review/SKILL.md`.

---

## Phase 4: Push + Create PR (draft-first)

After local verification passes, push once and create the PR as **draft**.

```bash
git push -u origin agent/<phase-or-project-slug>
```

Write the PR body to `tmp/` first:

```bash
# 1. Write the PR body using the Write tool -> tmp/pr-body-<phase-or-project-slug>.md
#    Include: summary, issue list, Closes keywords, test plan

# 2. Create the PR as DRAFT (defers any expensive ready-for-review CI matrix)
gh pr create \
  --base main \
  --draft \
  --title "<type>(<scope>): <batch description>" \
  --body-file tmp/pr-body-<phase-or-project-slug>.md \
  --label "<labels>"

# 3. Clean up the tmp file
rm tmp/pr-body-<phase-or-project-slug>.md
```

If the project gates expensive CI (E2E / a11y / flake matrices) behind the ready-for-review transition, draft-first defers it until you flip the PR ready. Create it as draft explicitly even if a workflow auto-demotes ready PRs — don't rely on the automation.

Link/close the work items per the skill's `link-pr` operation. On GitHub that means one closing keyword per issue in the PR body — GitHub only closes the first issue when multiple are comma-separated on one line (`Closes #1, #2, #3` closes only `#1`):

```markdown
Closes #1
Closes #2
Closes #3
```

**Record the review findings on the work item.** After the PR is created, post the Phase 3 review findings via the skill's `comment-issue` operation, as one comment that contains a stable marker (e.g. `<!-- local-review-findings -->`). This is the durable record the [closeout ceremony](project-closeout-ceremony.md) mines for recurring mistake families. Write the body to `tmp/` first; on GitHub the skill posts it on the PR:

```bash
gh pr comment <pr-number> --body-file tmp/review-findings-<pr>.md
```

```markdown
<!-- local-review-findings -->

**Local code review** (pre-push) — <N> findings

- **[Critical]** <title> — fixed in <sha>
- **[Warning]** <title> — fixed in <sha>
- **[Warning]** <title> — not changed: <reason>
- **[Info]** <title> — deferred (see #<issue>)
```

If the review surfaced zero findings, still post the comment with "0 findings" so closeout has a complete corpus.

If the project runs an advisory reviewer, stamp its comment now that the PR exists — under its **own** marker, upserted in place on re-runs (one per PR). Advisory only; don't block Phase 5 on it.

---

## Phase 5: Mark Ready for Review

The PR is draft and already locally reviewed (Phase 3). Once the local review is resolved, the pre-push gate is green, and the cheap draft CI passes, mark the PR ready:

```bash
gh pr ready <pr-number>
```

If the project's full CI matrix fires on the `ready_for_review` transition, be confident before flipping it — don't mark ready with unresolved Critical/Warning findings or a red gate; that's what draft is for.

If a finding exposes a product or architecture decision rather than a clear fix, **stop and ask the human** instead of guessing.

---

## Phase 6: Reflect + Update Agent Memory

After final review-response commits are made, reflect before handing the PR to the human.

Ask:

- Did I struggle to call the right tools?
- Did I miss a critical rule, project doc, issue detail, service boundary, or architecture context?
- Did tests, CI, the local review, or the human catch something I should have caught earlier?
- What went wrong that future me can avoid?

Actions:

- Create or update LLM-optimized notes in `docs/agent-lessons/`.
- Update the relevant agent profile (`<engsys-root>/agents/*.md`) if role behavior should change.
- Create or update rules, prompt docs, or other instructions when the lesson should be automatically applied.
- If the lesson generalizes beyond this project, open a PR back to the engsys `lessons-library/`.
- Commit these learning/instruction changes as a final PR commit.

Write lessons for machine retrieval, not human reading: short headings, trigger phrases, failure mode, correct behavior, commands/files to check, and links to authoritative docs.

---

## Phase 7: Human Review + Merge

After the local review findings are handled and learning updates are committed:

- Push the final branch.
- Ensure the PR body and test plan are current.
- Wait for all required CI workflows to pass.
- Human in the loop performs the final review.
- Human squash-merges the PR when satisfied.

Agents do not merge their own implementation PRs unless the human explicitly asks.

**Merge Monster override:** if the repo runs Merge Monster (`.claude/merge-monster.yml` exists) and its baton is fresh (pinned ledger heartbeat within `stale_lock_minutes`), do **not** mark the PR ready or merge — leave it draft, label it `mm:ready`, optionally add an `<!-- mm-handoff -->` comment, and stop. The orchestrator owns the ready transition (the CI trigger) and the merge. Protocol: [merge-monster-protocol.md](merge-monster-protocol.md).

**Operator gates happen in GitHub.** When the work needs a human's approval before an agent acts (merging a migration-bearing or `operator_gate:` PR, applying a migration, dispatching a deploy), the approval is a GitHub action by a configured operator (`operators_team`, or the `operators` list on a user-owned repo), verified by `gate-check`: post a gate request (`<engsys-root>/skills/merge-monster/scripts/gate-request.sh`), nudge the operator with its link, and proceed only on an exit 0 from `<engsys-root>/skills/merge-monster/scripts/gate-check.sh --repo <repo> (--pr N | --issue N) --gate <id> --requester <author printed by gate-request.sh> --target <exact target> --kind <kind>` (all three pins are required). Both scripts read who counts as an operator from the repo's operator config, the source merge preflight uses (the default branch's `.claude/merge-monster.yml` or `.claude/engsys-operators.yml`, through the GitHub API, plus the host Merge Monster config); an operator flag can only narrow it (engsys#370). For a gated merge, re-check right before merging and merge with `--match-head-commit <approved sha>`. **Never** post `/approve`, `/deny`, or an approving PR review yourself, on any thread, under any identity (your own `gh` login included); gate-check rejects the identity running it and the request's author. Under Merge Monster, set `migration:` / `operator_gate:` in the handoff and the orchestrator runs the gate. A chat or Slack "approved" is not consent: reply with the request link and keep waiting. Rules: engsys `docs/gate-check.md`.

---

## Phase 8: Cleanup After Merge

After the PR is squash-merged:

```bash
# From the main repo root
git checkout main
git pull --ff-only origin main

# Empty the worktree directory first if needed (node_modules/dist/build artifacts can block removal)
git worktree remove ../worktrees/<phase-or-project-slug> --force
git branch -d agent/<phase-or-project-slug>
git worktree prune
```

If the branch was already deleted remotely by the tracker, local branch deletion is still required. If `git branch -d` refuses because a squash merge changed commit IDs, verify the PR is merged, then use `git branch -D agent/<phase-or-project-slug>`.

**Multi-fleet:** release each issue's claim once its work is done — on merge here, or immediately on
abandonment if the batch is dropped before merging (don't leave a claim held on work nobody is doing):

```bash
node <engsys-root>/lib/claim.mjs release <owner/repo>#<number>   # per issue in the batch
```

No-op in single-fleet mode.

---

## Stacked Branches

Prefer one phase PR from `main`. Use stacked branches only when one batch must build on unreleased work from another branch.

```bash
git worktree add ../worktrees/<child-slug> agent/<parent-slug> -b agent/<child-slug>
```

This creates a dependency: the parent PR must merge before the child PR can merge cleanly.

After the parent PR merges:

```bash
cd ../worktrees/<child-slug>
git fetch origin
git rebase refs/remotes/origin/<default>
```

Git may skip commits that are now on main. If it stops on a duplicate already-merged commit, skip it:

```bash
git rebase --skip
```

After a clean rebase:

```bash
git log --oneline refs/remotes/origin/<default>..HEAD
git push --force-with-lease origin agent/<child-slug>
```

---

## Rules

| Rule                       | Detail                                                                                                                                                                                          |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Batch by phase**         | One phase/project batch = one branch, one worktree, one PR                                                                                                                                      |
| **Commit by issue**        | Each issue gets its own implementation commit with a `#issue` reference. **File-overlap exception** (Phase 2): co-commit issues that touch the same files, cite all issue numbers in the subject. The PR body's `Closes #` lines still auto-close every issue on merge. |
| **Validate before PR**     | Run the project's pre-push gate / precheck (build, lint, tests, plus path-gated checks for E2E, migrations, IaC, containers). The local pre-push hook runs it automatically if the project has one. See `/pre-push`. |
| **Draft-first PR**         | Always `gh pr create --draft`. Mark **Ready for review** (`gh pr ready`) only after the local review is resolved and the gate is green — that triggers any expensive ready-for-review CI matrix. |
| **Local review**          | Run the gate reviewer **before push** (Phase 3); fix Critical + Warning and re-run once (two passes at most); list what remains in the PR body. The independent review, not this one, runs until CLEAN. An advisory reviewer, if configured, never blocks. After opening the PR, post gate findings onto the work item (skill `comment-issue`) as one marked comment for closeout to mine. |
| **Reflect before handoff** | Update `docs/agent-lessons/`, the agent profile, and rules/instructions when the PR reveals a reusable lesson; PR generalizable lessons back to the engsys lessons-library.                      |
| **tmp/ always**            | Commit messages, PR bodies, issue bodies — never HEREDOC or pipe                                                                                                                                |
| **No commit pause**        | A start/implement command for this workflow authorizes routine commits, branch push, PR creation, and local-review fixes                                                                        |

---

## Completion Checklist

```text
[ ] docs/agent-lessons/ reviewed before starting
[ ] Batch scope selected: phase, unphased project, or single issue
[ ] Worktree and branch created for the batch (from refs/remotes/origin/<default>, -b flag)
[ ] Every issue assigned to the implementer
[ ] Each issue has its own implementation commit referencing #N (or a single co-commit citing all overlapping issue numbers per the file-overlap exception)
[ ] Pre-push gate passes (build, lint, tests, and path-gated gates)
[ ] Local review run (two passes at most); Critical + Warning fixed or listed in the PR body
[ ] Branch pushed to origin
[ ] PR created as DRAFT, work items linked/closed per link-pr (GitHub: one Closes line per issue)
[ ] Review findings posted onto the work item via comment-issue, as a marked comment (or "0 findings")
[ ] PR marked Ready for review (gh pr ready <n>)
[ ] Reflection completed and learning/profile/rule updates committed if needed
[ ] CI green and PR ready for human review
[ ] Human squash-merged the PR
[ ] main checked out and pulled
[ ] Worktree removed, local branch deleted, worktrees pruned
[ ] Multi-fleet only: every issue's claim released (merge or abandonment)
```

---

## Troubleshooting

**Worktree creation fails** — You probably created the branch first. Delete it and use the `-b` flag:

```bash
git branch -d agent/<phase-or-project-slug>
git worktree add ../worktrees/<phase-or-project-slug> -b agent/<phase-or-project-slug> refs/remotes/origin/<default>
```

**Worktree remove fails — "Directory not empty"** — Empty the worktree directory before `git worktree remove` (e.g. leftover `node_modules`, `dist`, build output). From the repo root:

```bash
rm -rf ../worktrees/<phase-or-project-slug>/*
git worktree remove ../worktrees/<phase-or-project-slug> --force
git worktree prune
```

**Build errors about generated code** — Codegen wasn't run. Re-run the project's codegen step inside the worktree.

**Merge conflicts** — Rebase on the default branch:

```bash
git fetch origin && git rebase refs/remotes/origin/<default>
```

If the rebase stops on a commit that was already merged to main, skip it:

```bash
git rebase --skip
```

Never `git rebase --abort` just because of "already applied" warnings; that is expected when rebasing stacked branches.

**Local `<default>` diverged from `refs/remotes/origin/<default>`** — Fix with rebase, not merge:

```bash
git fetch origin && git rebase refs/remotes/origin/<default>
```

**Batch feels too large** — Stop and ask the human before splitting. The default remains one PR per phase or unphased project, not one PR per issue.
