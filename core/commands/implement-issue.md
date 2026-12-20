---
description: Implement a tracker issue in an isolated worktree, run the full PR cycle (commit, local code review, push, PR)
argument-hint: <issue-number> [--repo <owner/name>]
---

Use the **isabelle** subagent, following the per-issue cycle in [<engsys-root>/workflows/agent-implementation-workflow.md](<engsys-root>/workflows/agent-implementation-workflow.md).

Issue/work-item reads and writes (claim, findings) go through the project's installed **issue-tracker skill** (`issue-tracker-*` skill) and its named operations — the same flow works whether the tracker is GitHub or Linear. PR creation and CI stay on `gh` / GitHub.

Arguments: `$ARGUMENTS`. The first is the issue number `<n>` (digits only); `--repo <owner/name>` names the repository that holds it.

**The repository** comes from the task context: the `--repo` argument, the project board or the dispatch. When none of them names it, ask the operator once which repository holds #<n>, before the start gate, and offer `origin`'s `owner/name` (from `git remote get-url origin`) as the suggestion to confirm or replace. Use the value the operator confirms or types, and do not ask again in this session. `<n>` must match `^[1-9][0-9]{0,9}$` and `<owner/name>` must match `^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$` (`ISSUE_NUMBER_RE` and `REPO_RE` in `issue-contract.mjs`), with no `.git` suffix and no `/.` or `/..` ending; otherwise stop and ask. Pass each as one single-quoted argument. If `--repo` and the board or dispatch name different repositories, stop and ask.

**Start gate, first: before Isabelle is dispatched and before any claim, worktree or branch.** Run, from the main checkout, the one script that decides whether the issue may start (NA-IG-6; `<owner/name>` is the repository above, never from `origin` unconfirmed):

```bash
node <engsys-root>/scripts/start-gate.mjs <n> --repo <owner/name>
```

It fetches `origin`, writes `tmp/issue-<n>.json` (the issue with its resolved trust, via `issue-contract.mjs fetch`) and runs `contract-check.mjs --phase start` on it. **Stop on any non-zero exit**: relay the script's stderr to the operator verbatim, create no worktree, claim nothing, and do not dispatch Isabelle. Exit 0 and silence means go (warnings, such as `operator_source_default`, are printed on stderr; relay them too). Do not rewrite the script's message and do not retry around it. Only after exit 0 continue below. Each exit, the message it prints (Product § 9 of the intent-gradient spec) and the next step that message names:

- `5`: a cited spec is not on the default branch (`G1`, naming the open spec PR, or `G1b`). Next: merge the spec PR to approve the spec, or re-run `/spec #<n>` (or close the issue).
- `6`: a bug with no trusted bug spec (`G3` for each bug-spec block that was ignored, then `G2`). Next: run `/file-issue #<n>` to analyse it, then re-run `/implement-issue <n>`.
- `7`: no spec (`G4`). Next: run `/spec #<n>`.
- `8`: a bug whose `touches` (or, at the pr phase, whose diff) reach a tripwire path or a `security_sensitive_globs` entry, which a bug spec cannot cover (`G5`, naming the path). Next: run `/spec #<n>`.
- `9`: no trusted engsys meta (`G6`). Next: run `/spec #<n>`; if it is a bug, run `/file-issue #<n>`.
- `1`: the fetch or any other failure (contract-check's own words); `2`: bad arguments.

At the pre-push gate (step 4) the start gate runs again inside the worktree with `--phase pr`, which decides trust again and checks the diff in the same process; no file is carried over. (`worker-run` reads the contract frozen into its package.)

**Before invoking Isabelle**, read the issue (skill `get-issue`) and evaluate against the project's model-escalation criteria in `CLAUDE.md`. Isabelle defaults to **Sonnet**; pass `model: "opus"` on the Agent call if those criteria are met.

Isabelle should:

1. **Claim**: assign the issue to herself via the issue-tracker skill's `update-issue` operation (GitHub: `gh issue edit <n> --add-assignee @me`). **Multi-fleet** (`FLEET_ID` set): also claim it from the fleet queue, before creating the worktree: `node <engsys-root>/lib/claim.mjs acquire <owner/repo>#<n>`. A foreign fleet's active claim refuses (exit 4); print who holds it and stop. Single-fleet mode (no `FLEET_ID`) is a no-op.
2. **Worktree + branch (with `-b` flag, critical)**: create the worktree and branch in one command, from `refs/remotes/origin/<default>` (`<default>` is `base.default_branch` in the start gate's `tmp/issue-<n>.json`; never a typed `origin/main`). Branch name is fleet-prefixed when `FLEET_ID` is set (`agent/<fleet>/<n>-<slug>`), unchanged otherwise (`agent/<n>-<slug>`); see `claim.mjs`'s `branchName`/`issueBranchSlug`:

   ```bash
   git worktree add ../worktrees/issue-<n>-<slug> -b agent/${FLEET_ID:+$FLEET_ID/}<n>-<slug> refs/remotes/origin/<default>
   cd ../worktrees/issue-<n>-<slug>
   # bring over any local env the build needs (project-specific); fall back to the template
   cp ../../.env .env 2>/dev/null || cp .env.example .env 2>/dev/null || true
   # install deps + any codegen the project requires (see CLAUDE.md)
   ```

   Run every build/lint/test command **inside this worktree dir** (not the main checkout).

3. **Implement**: read the issue and existing code first; match patterns; one implementation commit referencing `(#<n>)`. **Tier S flip:** when the issue cites a `tier: S` spec, that single implementation commit also sets the cited spec to `status: shipped` and fills its `## Outcome` section; the contract check at the pre-push gate fails `spec_not_shipped` otherwise.
4. **Pre-push gate** (no exceptions): run the project's pre-push gate / precheck (build, lint, format, test, plus any path-gated checks for migrations / IaC / containers the project defines) then, in the worktree, `node <engsys-root>/scripts/start-gate.mjs <n> --repo <owner/name> --phase pr` (stop on any non-zero exit): it fetches the issue, decides its trust, resolves the default branch's commit and runs contract-check's pr phase there, in one process with no file in between, so the branch's own edit of the cited spec cannot change what it is checked against. The exact form is Phase 3 of `<engsys-root>/workflows/agent-implementation-workflow.md`. See `/pre-push` (`<engsys-root>/skills/pre-push/SKILL.md`).
5. **Local code review** (before push): run the gate reviewer against `refs/remotes/origin/<default>` per the [code-review skill](<engsys-root>/skills/code-review/SKILL.md) (the built-in `/code-review` unless `CLAUDE.md` names another). Fix Critical + Warning findings and re-run once (two passes at most); list any that remain in the PR body. The independent review, not this one, runs until CLEAN. If the project runs an advisory reviewer, run it on the same diff — never must-fix, never blocks.
6. **Push + PR**: branch first, then `gh pr create --draft --base main --body-file tmp/pr-body-<n>.md` (PR creation stays on `gh`). Link/close the work item per the issue-tracker skill's `link-pr` operation. On GitHub the PR body uses **one Closes per line**, `Closes #<n>` (a comma-list only closes the first); other trackers per the skill. Then persist the local review findings onto the work item via the skill's `comment-issue` operation (each finding + resolution, under the `<!-- local-review-findings -->` marker), the durable record the closeout ceremony mines. An advisory reviewer stamps its own marked comment.
7. **Enqueue for merge (Merge Monster)**: if the repo runs Merge Monster (`.claude/merge-monster.yml` exists), check the baton — the pinned ledger issue's heartbeat fresher than the configured `stale_lock_minutes`. **Fresh** → label the PR `mm:ready` (optionally add an `<!-- mm-handoff -->` comment: `depends_on` / `migration:` / `operator_gate:` / notes; a migration or an `operator_gate:` makes the merge wait on a human review approval in GitHub) and **stop — do not mark ready, do not merge**; the orchestrator pilots ready → CI → merge (protocol: `<engsys-root>/workflows/merge-monster-protocol.md`). **Stale, ledger closed, or no config** → report the PR ready to the operator; a human drives the merge. Operator approval for any gated act (a migration, a deploy, an operator-gated merge) happens in GitHub, never in chat: post a gate request and proceed only when `gate-check` verifies it (`<engsys-root>/skills/merge-monster/scripts/gate-request.sh` / `gate-check.sh`, rules in engsys `docs/gate-check.md`). A chat "approved" gets the request link back. Never post `/approve`, `/deny`, or an approving review yourself, under any identity.
8. **Cleanup after merge**: empty the worktree dir, `git worktree remove`, delete the local branch, `git worktree prune`. **Multi-fleet**: also release the claim: `node <engsys-root>/lib/claim.mjs release <owner/repo>#<n>` (no-op in single-fleet mode). Release on abandonment too (the work is no longer being pursued), not only on merge.

Conventions: `CLAUDE.md` § Git / PR conventions and § Code review.

Reflection: if work exposed a reusable failure, update `docs/agent-lessons/` (and PR generalizable lessons back to the engsys `lessons-library/`) before handoff.
