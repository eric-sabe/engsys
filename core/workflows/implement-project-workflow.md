# Implement Project Workflow

Walk a tracker ProjectV2 board phase-by-phase, opening one PR per phase, pausing on material review findings. Builds on [agent-implementation-workflow.md](agent-implementation-workflow.md) — that doc still governs the per-phase mechanics (worktree, commits, local review, push, PR). This doc only adds the outer loop that reads the project board and decides what to do next.

Invocation: `/implement-project <number>` (e.g. `/implement-project 21`).

This workflow is the explicit authorization for the routine implementation cycle — see [agent-implementation-workflow.md § Start Command Authorization](agent-implementation-workflow.md).

Board reads/writes (Phase/Priority/Owner/Status) and work-item operations go through the project's installed **issue-tracker skill** (`issue-tracker-*` skill) via its contract operations (`query-board`, `set-board-field`, `update-issue`, `comment-issue`, `link-pr`). The skill maps them onto the active backend; the GitHub `gh` / `gh api graphql` commands shown below are what it runs on a GitHub project. PR creation (`gh pr create`) and CI stay on GitHub.

---

## Preconditions

The project **must** have a `Phase` single-select field with `P<n>: <name>` options (e.g. `P0: Foundation`, `P1: Core`). Without it, this command cannot batch.

If the project lacks a `Phase` field, stop and report:

> "Project #<num> has no `Phase` field. Run Jody first to retrofit (see [spec-workflow.md § 5](spec-workflow.md)), or implement issues one at a time via `/implement-issue <num>`."

Do not attempt to invent phases on the fly — that's Jody's job and requires the design loop.

---

## Phase 0: Read the Board

Use the issue-tracker skill's **`query-board`** operation to fetch the project's fields + items grouped by Phase. On GitHub the skill runs `gh api graphql`, querying `projectV2(number:)` for: field definitions (`ProjectV2SingleSelectField { id name options }`) and items (`content { ... on Issue { number title state url } }` plus their `fieldValues`).

```bash
gh api graphql -f query='
  query($owner: String!, $num: Int!) {
    user(login: $owner) {            # or organization(login: $owner)
      projectV2(number: $num) {
        id title
        fields(first: 30) { nodes { ... on ProjectV2SingleSelectField { id name options { id name } } } }
        items(first: 100) {
          nodes {
            id
            content { ... on Issue { number title state url repository { nameWithOwner } } }
            fieldValues(first: 20) {
              nodes { ... on ProjectV2ItemFieldSingleSelectValue {
                field { ... on ProjectV2SingleSelectField { name } } name } }
            }
          }
        }
      }
    }
  }' -f owner=<OWNER> -F num=<PROJECT_NUMBER>
```

Group items by their `Phase` value. Skip items whose `Status` is `Done` or whose underlying issue `state` is `CLOSED`. Within each phase, preserve original board order (use `Priority` as a tiebreaker when present).

Phase order is determined by the numeric prefix in the `P<n>: …` option name. Treat `P-1` as before `P0`. Treat `P1.5` as between `P1` and `P2`.

---

## Phase 1: Pick the Next Batch

The "next batch" is the lowest-numbered phase that still has at least one open issue.

Print the operator a short plan before starting:

```text
Project #21 "Metrics v2 — KPI Dashboard"
Next phase: P1: Schema & DTOs (4 issues open, 0 already merged)
  - #1562 ...
  - #1563 ...
After this phase: P2: Settings UI (6 issues), P3: Hardening (2 issues)
```

Do not pause for operator approval — the slash command itself is the authorization. But if any pre-flight check is failing (auth scope, dirty main, uncommitted local changes), stop and report.

---

## Phase 2: Walk One Phase

For the chosen phase, follow [agent-implementation-workflow.md](agent-implementation-workflow.md) end-to-end:

1. **Start gate, first:** for every issue in the phase run `node <engsys-root>/scripts/start-gate.mjs <num> --repo <owner/name>` (the repository comes from the project board, never from `origin`) before any claim or worktree. A non-zero exit stops the phase: relay its stderr (the `G` message) and create nothing. Its `tmp/issue-<num>.json` files record the default branch (`base.default_branch`, the `<default>` below). The phase's contract check (step 6) is the start gate again, in its pr phase, which fetches and decides trust again and reads no `tmp/issue-<num>.json`.
2. Assign every issue in the phase to `@me` (skill `update-issue`). **Multi-fleet** (`FLEET_ID` set): also claim every issue in the phase via `node <engsys-root>/lib/claim.mjs acquire <owner/repo>#<number>`, before the worktree. A foreign fleet's active claim on any issue in the phase refuses (exit 4) — stop the phase and report who holds it; a stale claim can be taken over with `--takeover`. No-op in single-fleet mode.
3. Create the worktree + branch: `agent/${FLEET_ID:+$FLEET_ID/}project-<num>-phase-<n>-<slug>` (e.g. `agent/project-21-phase-1-schema-dtos`, or `agent/bob/project-21-phase-1-schema-dtos` with a fleet id), from `refs/remotes/origin/<default>` (`<default>` is `base.default_branch` in the start gate's `tmp/issue-<num>.json`).
4. Set the board `Status` to `In Progress` on every item in this phase (skill `set-board-field`; on GitHub GraphQL `updateProjectV2ItemFieldValue`).
5. Implement issues sequentially — **one commit per issue** with `(#<num>)` in the subject. Match the patterns of nearby code; do not refactor opportunistically.
6. Run the project's pre-push gate / precheck (build, lint, unit tests, and path-gated checks for E2E, migrations, IaC, containers). See `/pre-push`, then, in the worktree, run the contract check for the whole phase in one command: `node <engsys-root>/scripts/start-gate.mjs <num> [<num2> ...] --repo <owner/name> --phase pr` (stop on any non-zero exit). It fetches each issue, decides its trust, resolves the default branch's commit and runs contract-check's pr phase there, in one process with no file in between, so each cited spec's tier and `CT-*` ids come from that commit, not from the branch's own edit. The exact form is Phase 3 of [agent-implementation-workflow.md](agent-implementation-workflow.md). If the phase must change a file outside its issues' `touches`, write the PR body first with a `### Co-commit justification` section and add `--pr-body-file tmp/pr-body-<phase-slug>.md` to that command, so the section is judged as the merge gate judges it; without the flag the undeclared files fail. When an issue cites a `tier: S` spec, that issue's commit also sets the spec `status: shipped` and fills `## Outcome`.
7. **Run a local code review against `refs/remotes/origin/<default>` before push.** This is the implementer's own pre-push check, capped at two passes: fix Critical and Warning findings, Info at discretion, and re-run once. If a Critical or Warning finding remains after the second pass, list it in the PR body and hand back. The objective independent review in Phase 3.5 is the gate, and its loop runs until it reports CLEAN.
8. Push once, open one **draft** PR via `gh pr create --draft` (PR creation stays on GitHub), linking/closing each work item per the skill's `link-pr` operation (GitHub: `Closes #<num>` on its own line for every issue in the phase), then post the local review findings onto the work item via the skill's `comment-issue` operation (on GitHub, the marked PR comment).
9. Once the local review is resolved and the gate is green, mark **Ready for review** (`gh pr ready <n>`) to trigger any expensive ready-for-review CI matrix.

> **After a calibration / operator-gate phase, reconcile downstream issue literals.** If an earlier phase ratified numeric parameters (weights, thresholds, caps) the spec had listed as "illustrative", the later phases' issue bodies were written before the gate and still cite the old numbers verbatim — including in worked-example boundary tests. The ratified decision is the source of truth, not the issue body: diff each remaining phase's literals against the ratification record and inject an explicit override into the dispatch ("issue says X; ratified value is Y; use Y"). An implementer ships whatever the issue says, and build/lint/test stay green on the wrong value.

---

## Phase 3: Triage Review Findings, Then Decide

Triage every finding from the Phase 2 local review (done before push). For each:

- **Material**: a real bug, security risk, missed edge case, broken assumption, or anything that would change shipped behavior. Fix it before push; re-run the review.
- **Cosmetic**: nit-level (naming, formatting, doc wording). Fix if the change is trivially safe and obviously correct; otherwise note it in the findings comment.
- **Wrong**: the review misread the code. Note why in the findings comment.

After resolving all findings, classify the _batch outcome_:

| Outcome                                                    | Next action                                                                                |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| No material findings (clean or only cosmetic)              | Continue autonomously: jump to Phase 4, then loop back to Phase 1 for the next phase       |
| ≥1 material finding fixed, review confirms clean on re-run | Continue autonomously                                                                      |
| Material finding exposes a product/architecture decision   | **Stop**. Note it in the findings comment, report to the operator, do not start the next phase |
| Review errored / couldn't run                              | **Stop**. Report to the operator with the PR URL and what's missing                        |

"Pause on review findings" means: pause only when a finding is material AND it reveals something the operator should weigh in on. Cosmetic and trivial fixes do not stop the loop. Use judgment; when in doubt, pause.

---

## Phase 3.5: Objective Independent Review (before any merge)

This is the merge gate the `/implement-project` command enforces. Once the phase PR is open and the implementer's local review is resolved (fixed, or remaining findings listed in the PR body), the **orchestrator** (never the implementer) dispatches a *fresh, independent* reviewer with **no stake in the code**.

**With a worker layer installed** (`.claude/scripts/providers.json` exists), the gate is **cross-family** — see [worker-dispatch.md](worker-dispatch.md):

1. Determine the **author family** from the phase commits' `Worker:` trailers (no trailer = the orchestrator's own family, anthropic).
2. Build a review package (`worker-package.mjs --role review --repo <owner/name> --worktree <path>`, run from the main checkout, never from inside the worktree; the repository from your task context, never read from the clone) and walk the `review_fallback_chain` **minus the author's family**. A different provider family is a stronger form of "no stake" than a fresh instance of the same model — same-family reviewers share blind spots, and that miss is documented (campos27 S8: the same-family reviewer read the sweep as safely scoped; the other family found the gap).
3. Worker exit `2` (did not run) → log loudly, next provider in the chain. Exit `2` is never findings and never a pass.
4. Chain exhausted → **stop and report**. Same-family review runs only with explicit operator sign-off, recorded as an exception on the PR.
5. Phases whose issues carry `risk: high` (engsys:issue-meta): **two** families must return CLEAN before merge.

**Without a worker layer**, the prior form stands: launch a fresh general-purpose reviewer subagent on **Opus**.

Either way the reviewer must: re-run the full gate from scratch (confirm or refute the author's numbers); verify **each** issue's acceptance criteria against the diff; probe security/correctness; hunt for regressions and reconciliation artifacts (duplicate/dead code, dropped work, stray exports). It ends with a decisive **`VERDICT: CLEAN`** or **`VERDICT: FINDINGS`** (severity-tagged, `file:line`). **Never merge a phase PR that has not passed this gate.**

- **CLEAN** → safe to merge; proceed to Phase 4.
- **FINDINGS** → route back to the implementer to fix + re-review (worker fix rounds go through the `--findings` / `FINDING-ACK` loop in worker-dispatch.md), or **stop** and report if it exposes a product/architecture decision.

---

## Phase 4: Mark Phase Done, Loop

After the PR is opened, the local review resolved, and the objective review returns CLEAN:

1. Update the board `Status` to `Done` on every item in the completed phase (skill `set-board-field`) — **but only after the phase PR has merged** if the board has an "Auto-close issue" workflow enabled (otherwise `Status=Done` can prematurely close the linked issue while its PR is still a draft). If you need an interim state, use `Status: In Review`. **Multi-fleet**: release each issue's claim once the phase PR has merged (`node <engsys-root>/lib/claim.mjs release <owner/repo>#<number>`, no-op in single-fleet mode) — or immediately if the phase is abandoned before merging.
2. Do **not** wait for the PR to merge before *starting* the next phase (each phase is a separate branch from `main`; rebasing across them after merges is normal) — unless the auto-close caveat above forces you to gate on merge.
3. Loop to Phase 1 and pick the next unfinished phase.

Stop when every phase has `Status: Done` (or `In Review`) on all its items. Report a one-line summary per phase with PR links.

---

## Stop Conditions (Always Pause)

Stop and report to the operator if any of these fire mid-loop:

- Pre-flight: missing `project` auth scope, dirty main, uncommitted local changes, `gh auth` failed.
- A phase missing entirely (e.g. an issue in the project has no `Phase` value) — fix the project, don't paper over it.
- An issue body too vague for safe implementation — file a clarification comment on the issue and stop.
- The pre-push gate fails and the fix isn't obvious within ~15 min of work.
- A material review finding requires product/architecture judgment.
- Any destructive or non-routine action would be needed (force push beyond `--force-with-lease` on the agent branch, `git reset --hard`, removing unrelated files).
- The local default branch is ahead of `refs/remotes/origin/<default>`: report its extra commits and stop.
- Three consecutive autonomous phases complete without a manual operator check-in — courtesy pause.

---

## What This Workflow Does Not Do

- Never posts `/approve`, `/deny`, or an approving PR review itself, under any identity.
- Does not open an operator gate on a chat or Slack reply: approvals for gated acts happen in GitHub and are verified by `gate-check` (see [agent-implementation-workflow.md](agent-implementation-workflow.md), "Operator gates happen in GitHub").
- Does not merge PRs without a CLEAN objective review. Human-in-the-loop merges every batch (or the orchestrator only with explicit operator authorization).
- Does not refactor existing code beyond the issues' scope.
- Does not file new issues for out-of-scope work it discovers — that goes through the deferring-work flow as a Jody hand-off.
- Does not skip the local review, even when phases are small.
- Does not retry the same failing pre-push gate more than twice without escalating.

---

## Completion Report

After the final phase (or after stopping), print:

```text
Project #<num> "<title>" — implementation summary

Phases completed (PRs awaiting merge):
  P0: <name>  #PR_A  (4 issues, review clean)
  P1: <name>  #PR_B  (3 issues, 1 review fix applied)

Phases remaining:
  P2: <name>  (5 issues, not started)

Stopped because: <reason or "all phases complete">
Next action: <human merges P0/P1, then re-run /implement-project <num> for P2>
```

When the operator confirms the project's **last** PR has merged (all phases done), run the **Project Closeout Ceremony** — don't treat the completion report as the end. See [project-closeout-ceremony.md](project-closeout-ceremony.md) / `/project-closeout <num>`: verify all PRs merged, clean up this project's worktrees + branches, mine ALL marked review-findings PR comments (+ any static-analysis alerts) across the project for recurring mistake _families_, and memorialize durable lessons (repo `docs/agent-lessons/` for team-wide patterns; the engsys lessons-library for generalizable ones; personal memory for orchestration judgment).

---

## Cross-References

- [agent-implementation-workflow.md](agent-implementation-workflow.md) — per-phase mechanics (worktree, commits, local review, PR)
- [project-closeout-ceremony.md](project-closeout-ceremony.md) — the mandatory close-out after the last PR merges
- [spec-workflow.md § 5](spec-workflow.md) — how the `Phase` field gets created in the first place
- `CLAUDE.md` § Pre-push gate, § Git / PR conventions
