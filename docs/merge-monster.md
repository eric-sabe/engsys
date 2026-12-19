# 🧌 Merge Monster — design spec

**Status:** v1 design, ratified 2026-07-06 (design session, first deployment).
**Component:** `core/skills/merge-monster/` (+ `core/commands/start-merge-monster.md`,
`core/workflows/merge-monster-protocol.md`).
**Audience:** anyone operating, extending, or porting the orchestrator.

Merge Monster (MM) is a **merge orchestrator**: a long-running Claude Code
session that owns the merge baton for a repository. Other sessions finish their
PRs and hand off; MM decides the order, pilots each PR through
ready → CI → merge, autonomously handles easy Dependabot PRs, dispatches
background agents when a PR needs hands-on help, and escalates to a human when
judgment is required. While MM runs, **nothing else merges**.

## 1. Why an orchestrator

Serialized merging with an explicit owner solves four recurring problems:

1. **Order matters.** Stacked branches, project phases, migration-bearing PRs,
   and conflict-magnet files (lockfiles, CI workflows, schemas) all impose
   ordering constraints that ad-hoc merging violates.
2. **CI minutes cost money.** Marking a PR ready triggers the expensive test
   matrix; racing several PRs multiplies runs and makes failures
   unattributable. One PR in flight keeps CI spend minimal and diagnosis crisp.
3. **Rebase churn.** Every merge can invalidate every queued sibling. A single
   scheduler can sequence merges to minimize total rebase work instead of
   letting each session pay it repeatedly.
4. **Nobody watches the queue.** PRs that are "done" rot while their session is
   gone. MM is the thing that is always watching.

### Why not GitHub's native merge queue

GitHub Merge Queue solves ordering by brute CI: every queued PR gets a
speculative full-matrix run against the moving target. That is exactly the CI
spend profile cost-conscious repos avoid, it can't express domain ordering
(phases, migrations, security-first), it can't dispatch an agent to *fix* a
red PR, and it can't handle the draft→ready ceremony many repos use as a CI
gate. MM trades GitHub's parallel speculation for sequenced, attributable,
agent-assisted merging.

## 2. The model: baton-holder, not service

MM is **a session, not a daemon**. It runs on an always-on machine (e.g. a Mac
mini) inside a normal Claude Code session. It holds a *baton* — an advisory
lock, visible on GitHub — and the social contract (encoded in each project's
`CLAUDE.md`) is that while the baton is fresh, other sessions enqueue instead
of merging. If MM dies, the baton goes stale and manual merging is allowed
again. There is no infrastructure to deploy, no webhook receiver, no database:
GitHub is the bus and the durable store; local files are the working memory.

## 3. Runtime architecture

```text
┌────────────────────────── MM session (always-on machine) ─────────────────────────┐
│                                                                                   │
│  persistent Monitor ──► mm-watch.sh: shell poll loop (~30s), diffs GitHub state,  │
│      (event bus)        emits one line per EVENT → wakes the model instantly      │
│                                                                                   │
│  ScheduleWakeup ──► mm-tick.sh, one call: renew if due, snapshot delta, agent     │
│    (fallback)       scan, heartbeat if due → NOOP, or the delta to act on         │
│                                                                                   │
│  model loop ──► on each wake: rebuild queue, decide, act (label / rebase-agent /  │
│                 mark-ready / merge / fix-agent / escalate), log, sleep            │
└───────────────────────────────────────────────────────────────────────────────────┘
```

The cost insight: **polling is fine — model polling is not.** Waking the model
every few minutes to run `gh pr list` burns tokens on nothing. The watch script
polls in bash (free), keeps a snapshot, and emits a line only on a *state
change* — new enqueue, check completion, new conflict, pause/stop. The model
sleeps at zero cost between events and wakes within one poll interval of any
event. Net: webhook-grade responsiveness with no infrastructure. (True webhook
ingress is a v2 drop-in; see § 13.)

Events emitted by `mm-watch.sh` (one line each):

| Event | Meaning |
|---|---|
| `READY #N <title>` | a PR gained the ready label — new enqueue |
| `UNREADY #N` | ready label removed (session withdrew it) |
| `CHECK_FAIL #N <name>: <conclusion>` | a check on the **active** PR ended in a non-success; once per (check, conclusion) per head. Successes are silent |
| `CHECKS_READY #N head=<sha> state=<mss> pending=<n>` | once per (PR, head sha), latched in `.watch/ready.<pr>.<sha>`: the active PR is `CLEAN` / `HAS_HOOKS` / `UNSTABLE`, or no check is pending |
| `CONFLICT #N` | a queued PR's `mergeStateStatus` turned `DIRTY` |
| `DEPENDABOT #N <title>` | new Dependabot PR opened (not polled when `dependabot.auto_merge` is empty: `--no-dependabot` is on by itself) |
| `MAIN_RED <workflow>` | newest non-scheduled default-branch run concluded failure (merge-gating only; each failing run fires once) |
| `STOP` | the ledger issue was closed (kill switch) |
| `AGENT_OVERDUE` / `AGENT_STALE` | the subagent watchdog's scan (`mm-agent-watch.sh --once`), run by the bus every cycle |

The script reads the currently active PR number from a state file
(`<state-dir>/active`) so one persistent Monitor serves the whole session even
as the in-flight PR changes.

**Coalesced events** (engsys#124). A check that passes wakes nobody; the
model wakes once for each failure and once when the PR's head is ready to
decide on, instead of once per check.

**One watcher per monster** (engsys#122). The bus also runs the subagent
watchdog's scan, so a monster arms exactly one Monitor. A Monitor ends at its
30-minute timeout; a clean expiry (no event lines) costs exactly one tool call,
the re-arm, with no snapshot, heartbeat or `state.md` write. An exit-on-event
watcher was rejected: it goes deaf the first time the model forgets to re-arm.

## 4. Communication protocol — GitHub is the bus

Sessions are separate processes, possibly on separate machines. GitHub is the
only shared, durable, inspectable channel every session already has. Everything
flows through **labels** and **comments**.

### Enqueue (what a finishing session does)

When a PR is genuinely done — the project's local review is clean, the local
pre-push gate passed, the PR body is correct — the session adds the label
**`mm:ready`** and (optionally, but encouraged) a handoff comment:

```markdown
<!-- mm-handoff -->
depends_on: [2783]          # PR numbers that must merge first (optional)
migration: false            # does this PR carry a DB migration?
project: 62                 # project/phase for ordering (optional)
phase: P3
notes: touches the lockfile; owner: worktree agent/p62-hub
```

MM works without the comment — it infers dependencies from base branches,
changed files, and PR bodies — but the comment sharpens ordering and removes
guesswork.

`mm:ready` is a **claim**, not a command: MM verifies it (§ 6 preflight) and
will bounce PRs whose claims don't hold.

### MM's replies (labels it owns)

| Label | Meaning |
|---|---|
| `mm:queued` | acknowledged; a comment states queue position and the reasoning |
| `mm:active` | currently being piloted through ready → CI → merge |
| `mm:blocked` | parked with a stated reason (e.g. waiting on a migration window) |
| `mm:escalated` | needs a human; diagnosis in a comment |

Every label transition comes with a PR comment explaining *why* — the PR
thread is the per-PR audit trail, and a project's closeout ceremony can mine
it later.

## 5. The lock

A pinned issue, **`🧌 Merge Monster ledger`**, is the baton:

- **Heartbeat:** while running, MM updates a timestamp marker in the issue body
  every cycle (Monitor event or heartbeat tick, whichever comes first).
- **The rule** (encoded in each project's `CLAUDE.md`): *if the heartbeat is
  fresher than `stale_lock_minutes`, do not mark-ready or merge yourself —
  label `mm:ready` and walk away.* Stale heartbeat ⇒ MM is presumed dead and
  manual merging is permitted again. Mutual exclusion without deadlock.
- **Kill switch:** close the issue. The watch script emits `STOP`; MM finishes
  or safely parks its in-flight PR, posts a session digest, and idles.
  Reopening re-arms it.
- **Session digests:** MM comments on the issue at session start and end
  (merged N, escalated M, Dependabot auto-merged K, notable decisions).

### The lease under the ledger (engsys#62)

The heartbeat is the human surface. The authority is a lease on GitHub: the
ref `refs/engsys/batons/merge`, a compare-and-swap baton whose tip names the
holder (`<FLEET_ID>:<session>`, or `<hostname>:<session>` without a fleet id),
a fencing token and an expiry ([`multi-fleet.md` § 2](multi-fleet.md#2-singleton-batons-a-real-lease-on-github)).
Two fleets, or two sessions of one fleet, can never both hold it. MM uses it
through `mm-baton.sh` and `mm-act.sh` (thin wrappers over
`core/lib/lease/baton.mjs`, which carries the caller rule from the #64
review):

- **Startup check.** Before anything touches GitHub, `mm-baton.sh startup`
  reads `federation.yml` and the lease. Not home → MM stops (never acquires).
  Home and free or expired → it acquires. Held by another session → it stands
  by: no heartbeat, no writes, `startup` again on each tick. After taking over
  a dead holder's baton, nothing mutates for 60 s, so the dead holder's
  in-flight act has finished or failed.
- **Renew.** TTL 10 minutes. `mm-watch.sh` renews every 2.5 minutes in the
  background; `mm-heartbeat.sh --state-dir` renews on every heartbeat and
  writes the heartbeat only while MM holds the lease. Each tick
  (`mm-tick.sh`, every `heartbeat_minutes`) renews when due, which is the
  model's pulse. The background renewer stops when its session process
  (claude) is gone, or when the model has not touched the baton for
  `pulse_max` (default 2.25 × `heartbeat_minutes`), so a live watch bus never
  keeps a dead or wedged session's role.
- **Lease before heartbeat.** The lease must lapse before the heartbeat reads
  stale, or a human who merges by hand on a stale heartbeat races a monster
  still holding a live lease. Only the tick's and the heartbeat's renew
  (`renew --pulse`) record the model's pulse; a fence (every `mm-act.sh`
  act) and a bare `mm-baton.sh renew` do not, since a fenced act between
  ticks comes with a heartbeat up to 1.75 × `heartbeat_minutes` old. So the
  last pulse comes with a heartbeat at most 0.75 × `heartbeat_minutes` old,
  and the lease outlives the pulse by at most `pulse_max` + 10 minutes, so:
  `heartbeat_minutes + 2 < pulse_max ≤ stale_lock_minutes − 11 − 0.75 × heartbeat_minutes`,
  which needs `stale_lock_minutes ≥ 1.75 × heartbeat_minutes + 13`. The bus
  clamps `pulse_max` into that window from `--config` and prints a
  `CONFIG_WARNING` line when it clamps or the window is empty. Example:
  `heartbeat_minutes: 20` needs `stale_lock_minutes` ≥ 48; with 55 the default
  `pulse_max` is 29m. The fleet supervisor's stale threshold for the session
  should equal `stale_lock_minutes`.
- **Ticks** (engsys#123). A tick is one call: `mm-tick.sh` renews when due,
  compares the open-PR snapshot's SHA-256 with the last one, runs the subagent
  backstop scan, writes the heartbeat only when one is due (none in the last
  0.75 × `heartbeat_minutes`), and prints `NOOP` or the delta (`+`/`-` lines).
  A `NOOP` tick writes no `state.md` and no journal line.
- **Context-aware rotation** (engsys#125). A SessionStart hook records each
  fleet-launched session's transcript path (under
  `$XDG_STATE_HOME/engsys/sessions/`). Each heartbeat reads the last
  main-thread usage from the transcript's last 64 KB; past
  `rotate_context_tokens` (default 200000, which bounds cost per wake; see
  `docs/evals/monster-wake-cost-2026-12.md`) with nothing active it writes the
  sticky status `rotation requested — ctx <N>k`, which the fleet supervisor
  already acts on. It is a backstop under the model's own rotation rule.
- **Fence.** Every write to GitHub goes through `mm-act.sh`: it checks the
  lease has at least 60 s left by GitHub's clock, that the local deadline
  (`Date.now()` at the start of the last good renew or check, plus the time it
  had left, minus 2 s) has not passed, and that under 30 s went by since the
  check started, then sends with a 30 s timeout. A merge is
  `PUT /pulls/{n}/merge` with `sha=<validated head>`, never retried. Agents MM
  dispatches never write to GitHub: a rebase or fix agent commits in its
  worktree and hands back, and MM pushes with `mm-act.sh guard --pr N -- git
  push --force-with-lease origin HEAD:refs/heads/<PR head branch>` (an
  allowlist checked against the PR and `origin`'s URL, run with hooks off).
- **Guard hook.** Fleet monsters run with `--dangerously-skip-permissions`, so
  no permission prompt stands in front of a raw `gh pr merge`. The engsys
  plugin's PreToolUse hook (`core/.claude-plugin/singleton-write-guard.mjs`)
  does: in a session the launcher marked `ENGSYS_SINGLETON_ROLE=merge` (or
  `maintain`), it is an allowlist for Bash and Monitor commands. A command passes only as one plain invocation of
  the fenced wrappers (the heartbeat with `--state-dir`), or when every `gh`,
  `git` and HTTP client in it is a known read (aliases, extensions, `git push`,
  config writes, `hub` and HTTP clients towards GitHub are denied; a GraphQL
  query must be written out in the command, with no `$VAR`, `$( )` or
  backticks, and is never a mutation or `mergePullRequest`; interpreter code
  that names Octokit, PyGithub, github.com with a write verb or a protected
  path is denied, the kit's own scripts excepted). Settings files, git config
  and the plugin cache are read-only to Bash and the edit tools, and GitHub
  MCP write tools are denied. Subagents run in the session's process
  and get it too. It is a guard rail against drift, not a boundary: an
  obfuscated command can still get past a lexical check, and the lease and the
  sha-pinned merge are the control.
- **Lost.** A renew or fence that finds another token on the tip writes a
  sticky marker, sends one `fleet notify --level alert --incident
  baton-lost-merge`, and every later call refuses without a request. MM stops
  every agent it dispatched, then stops at once and idles.
- **Release** on rotation, clean exit and handover; a release that finds the
  lease already expired is alerted as an incident (`baton-overrun-merge`).
- **Handover.** When `federation.yml` moves `merge.home` away, MM finishes or
  parks the active PR, posts a handover digest, writes a final `handover to
  <fleet>` heartbeat and releases. The new home's supervisor relaunches its MM
  once the lease is free.
- **Supervisor.** The fleet supervisor relaunches a merge monster only when
  its fleet is home and nobody holds a live baton; a lease it cannot read is a
  wait plus one alert ([`fleet-guide.md`](fleet-guide.md)).

Single-fleet mode uses the lease too: it costs about four API calls per renew
and stops an accidental second session.

## 6. Ordering principles

Applied top-down; earlier rules dominate. The queue is re-evaluated on every
wake — ordering is a *function of current state*, not a static list.

1. **Unblock the default branch first.** If main is red, or a queued PR fixes
   CI/infrastructure that other queued PRs need to go green, it jumps the
   queue.
2. **Respect declared order.** `depends_on` handoffs, stacked branches (a PR
   whose base is another PR's branch merges after its base), and project phase
   order. Never merge a child before its base.
3. **Security before features.** CVE and dependency-security fixes outrank
   routine work.
4. **Minimize queue-wide churn.** Among otherwise-equal PRs, ones touching the
   repo's *conflict magnets* (configured per repo: lockfiles, schema files, CI
   workflow files, shared-package APIs) merge first, so the rest of the queue
   absorbs the rebase once, early, instead of repeatedly. If the ruleset does
   not require up-to-date branches, MM only forces a rebase when a PR is
   actually conflicting or semantically overlaps files a just-merged PR
   changed (in which case it wants a fresh CI run anyway).
5. **Migration-bearing PRs get an operator window, not priority.** Where
   applying migrations is an operator-only action, such PRs (and PRs whose
   handoff sets `operator_gate:`) are parked `mm:blocked (operator gate)`
   behind a gate request; they merge when `gate-check` verifies a human's
   review approval on GitHub ([gate-check.md](gate-check.md)). They never
   block the rest of the queue.
6. **Small-and-old beats big-and-fresh** (tiebreak). FIFO by ready-time, but a
   five-line fix doesn't rot behind a two-thousand-line phase PR that arrived
   an hour ago.
7. **Dependabot is idle work.** Touched only when the human queue is empty.
8. **One PR in flight at a time.** Serializing the ready → CI → merge pipeline
   conserves CI minutes and keeps failures attributable. (Overlapping the next
   PR's CI with the current merge is a v2 option; see § 13.)

## 7. Per-PR pipeline

```text
mm:ready ──► preflight ──► [rebase if conflicting] ──► mark ready ──► watch CI ──► merge ──► post-merge
                │                    │                                    │
                └─ bounce w/ reason  └─ rebase agent (worktree,           ├─ flake/zombie → 1 re-run
                   (label removed)      --force-with-lease only)          ├─ real failure → fix agent ≤ 2 attempts
                                                                          └─ still red → mm:escalated, move on
```

- **Preflight** verifies the enqueuer's claims: review threads resolved; the
  project's review-evidence marker present (if configured); issue-closing
  syntax correct (one `Closes #N` per line); mergeable; no zombie required
  checks left over from a force-push; base branch correct.
- **Rebase** (only when needed): dispatch a background agent into a worktree —
  `git rebase origin/<default>`, regenerate lockfiles per project convention,
  hand back; MM pushes `--force-with-lease` through `mm-act.sh guard --pr N`. Never plain `--force`; never rebase a branch
  whose head moved since the queue snapshot (re-verify first).
- **Mark ready** is the CI trigger in draft-PR workflows; MM does it as late
  as possible, one PR at a time.
- **Merge method:** configured per repo — typically merge-commit for
  multi-commit batch PRs (preserves per-issue commits), squash for
  single-issue PRs.
- **Post-merge:** remove all `mm:*` labels (labels are live pipeline state —
  a merged PR's status is GitHub's MERGED state, and a lingering `mm:active`
  misreports the queue), verify the intended issues auto-closed (and reopen
  mis-closes), comment a digest on the PR, notify the owner if follow-up is
  needed, then re-evaluate the whole queue for new conflicts/staleness.
- **Post-merge cleanup:** on a clean merge (no red flags — not contentious,
  not a revert candidate, no follow-up work parked in the worktree), delete
  the remote branch and any local branch for the merged ref (worktree or
  not), and remove the branch's local worktree if it exists and
  `git status --porcelain` is empty (tracked + untracked clean). The forced
  removal deliberately destroys ignored files too — `node_modules`, `dist`,
  local `.env` copies; anything worth keeping must be committed or the tree
  left dirty. Never the main checkout, the monster's own cwd, or a dirty
  tree — dirty trees are journaled for the operator.
- **No head-of-line blocking:** an escalated PR is set aside with a diagnosis
  and MM moves to the next PR.

### Failure classification

CI red on the active PR is classified before any action: **flake/infra**
(known-flaky suite, runner death, zombie check) gets exactly one re-run;
**real** failure gets a fix agent — the project's infra agent for CI/workflow
failures, the implementation agent for code — capped at `fix_attempts_max`
(default 2); anything still red is escalated with the failure summary, the
attempted fixes, and MM's read on the root cause.

## 8. Dependabot autonomy

Bounded, and biased by a hard-won lesson: **a Dependabot "quick check" green is
not full CI** — repos commonly skip the real build/test/lint on Dependabot PRs
to save minutes. So MM never trusts the badge:

- **Auto-handle** (when the human queue is empty): patch/minor bumps of
  dev-dependencies and CI actions, and the repo's grouped patch-bump PR — but
  only after running the repo's **full local gate** (configured
  `local_gate`, e.g. `install --frozen-lockfile && build && test && lint`) in
  a clean worktree. Green → merge → log. Red → close the loop with a comment
  and escalate or leave for triage.
- **Never auto:** major bumps, runtime-dependency bumps, Docker base images,
  language/runtime engine bumps. When several accumulate, MM spawns one agent
  to run the repo's Dependabot-triage playbook as a batch, or escalates. One
  the operator wants merged anyway goes through a `merge` gate.

## 9. Help agents & escalation

MM itself is a thin decision loop; hands-on work is dispatched:

| Situation | Dispatch |
|---|---|
| Conflicting branch | rebase agent in a worktree |
| CI red (code) | implementation agent, ≤ 2 attempts |
| CI red (workflow/infra) | infra/CI agent, ≤ 2 attempts |
| Unresolved nit threads | thread-resolver under standing operator authority (never resolves substantive threads just to unblock) |
| Dependabot batch | triage agent following the repo's playbook |

**Escalation** = `mm:escalated` label + a diagnosis comment on the PR +
a message on the configured channel (e.g. Slack). The message says what's
blocked, what MM tried, and what decision or action is needed. Escalations
never stall the queue. When the decision is a human approval, the message
links a gate request: Slack is for asking, GitHub is for approving
([gate-check.md](gate-check.md)).

## 10. Ledger & inspectability

Three surfaces, one per audience:

| Surface | Audience | Content |
|---|---|---|
| `<state-dir>/state.md` | "what's happening right now" | an overwrite-only snapshot, ≤4096 bytes and ≤60 lines, rewritten whole with Write on every wake that saw a change: header (config, skill, baton, heartbeat), active PR, queue ≤10, holds ≤5, operator carry-forwards ≤5, last 5 decisions as one-line journal pointers. Schema: SKILL.md § state.md |
| `<state-dir>/journal-YYYY-MM.md` + `.jsonl` | post-hoc review, tooling | append-only: every ordering decision with reasoning, merges, rebases, fix agents, escalations, Dependabot actions |
| the pinned ledger issue | anyone, anywhere | heartbeat, session start/end digests, escalation pings |

`state.md` is never a log: history goes to the journal. The singleton-write
guard holds it to the schema: a Write that would leave it over 4096 bytes is
denied, an Edit that leaves it over gets feedback, and the state dir is known by
its baton files (`baton-<role>.json`, `.notice`, `.lost`, `.events`), `.watch/`
or a monthly journal. A pre-schema `state.md` (an append log) is archived
verbatim to `journal-YYYY-MM.md` under `## state.md archive (pre-schema, <date>)`
before its first rewrite (SKILL.md); as a backstop the guard copies any
over-limit `state.md` to `state.md.pre-schema-<stamp>` before a Write or Edit
changes it (engsys#134). Bash appends are not guarded: the next wake's whole
Write bounds the file, and a lexical guard over shell writes could not be
complete.

`<state-dir>` defaults to `logs/merge-monster/` (gitignored in most setups).
Per-PR reasoning lives on the PR itself. The journal's `.jsonl` twin is the
substrate for the v2 metrics dashboard.

## 11. Configuration

One YAML per repo — `.claude/merge-monster.yml` — read by the model at session
start. Scripts take everything as flags/env; the bus and the tick, given
`--config`, read only the few keys they name (`pulse_max`, `heartbeat_minutes`,
`stale_lock_minutes`, `dependabot.auto_merge`, `rotate_context_tokens`). Reference (see `config.example.yml` in the skill for the annotated
version):

```yaml
repo: owner/name
default_branch: main
ledger_issue: 0              # written by mm-setup.sh
state_dir: logs/merge-monster
poll_interval: 30            # seconds, watch-script cadence
heartbeat_minutes: 10        # ScheduleWakeup fallback tick (mm-tick.sh); each tick renews the baton
pulse_max: 22m               # optional; keepalive idle bound, default 2.25 x heartbeat_minutes, clamped (§ 5)
stale_lock_minutes: 45       # baton freshness contract
# rotate_context_tokens: 200000 # heartbeat asks for rotation past this context size with nothing active (0 = off); default 200000
merge_method:
  multi_commit: merge        # preserve per-issue commits in batches
  single_commit: squash
ready_requirements:
  review_marker: ""          # e.g. "<!-- review-findings -->" — evidence comment MM requires
conflict_magnets: []         # globs whose PRs merge early (churn minimization)
migration_globs: []          # globs marking migration-bearing PRs (operator window)
local_gate: ""               # full local validation command (Dependabot gate)
dependabot:
  auto_merge: [patch_dev, minor_dev, patch_ci, minor_ci, grouped_patch]
escalation:
  slack_channel: ""          # empty → GitHub-only escalation
operators_team: ""           # org/team-slug whose members approve gates on GitHub
operators: []                # user-owned repos: approvers as login:account-id (used when operators_team is empty; neither → gates stay shut)
fix_attempts_max: 2
ci_reruns_max: 1
```

## 12. Guardrails

- Never merge red required checks; never admin-bypass; never plain
  `--force`; never push to the default branch.
- Never resolve substantive review threads to unblock a merge.
- Never apply database migrations where that is operator-only — ping instead.
- Never treat an operator decision as given until `gate-check` verifies it on
  GitHub ([gate-check.md](gate-check.md)); a chat or Slack "approved" gets the
  gate request link back.
- Hard caps: fix attempts (2), CI re-runs (1 per cause), then escalate.
- Everything MM cannot resolve becomes an **escalation with a diagnosis**,
  never a silent stall — and never a silent drop.
- The baton is advisory: MM must tolerate a human merging out from under it
  (re-snapshot, reconcile, log the anomaly, continue).

## 13. v2 expansions

Deliberately out of v1 scope; the design leaves each a clean seam.

1. **Webhook ingress.** Replace the watch script's poll loop with a true push
   path: GitHub repo webhook → tunnel (Tailscale Funnel / Cloudflare Tunnel)
   → tiny receiver appending JSON lines to an events file → the Monitor
   becomes `tail -f`. Only `mm-watch.sh` changes; the event vocabulary is
   already the interface. Buys ~28s of latency; worth it only if the poll
   cadence ever matters.
2. **Cloud baton takeover.** A scheduled cloud routine that can hold the baton
   when the local machine is down. Requires the state files to round-trip
   through GitHub (ledger issue body or a state branch) since cloud runs have
   no local disk continuity. The heartbeat/stale-lock contract already
   supports handover.
3. **CI pipelining.** Overlap the *next* PR's CI run with the current PR's
   merge+post-merge window when the two touch disjoint files. Cuts queue
   latency ~in half at the cost of occasionally wasted runs; gate it on a
   file-overlap check.
4. **Merge trains.** Speculative batch: rebase PR B onto A's result before A
   merges, run CI once on the combined head. Big CI savings for long queues;
   meaningful complexity — only worth it at sustained queue depth > 3.
5. **Multi-repo monster.** One session, several repos: per-repo config +
   per-repo Monitor, shared decision loop and journal. The label protocol and
   baton are already repo-scoped.
6. **Metrics dashboard.** Render the `.jsonl` journal into engsys's dashboard:
   queue depth over time, ready→merge lead time, CI re-run rate, escalation
   rate, Dependabot throughput, CI minutes saved vs. naive merging.
7. **Learning loop.** At project closeout, mine the journal for recurring
   escalation families and feed them back as ordering-principle or preflight
   tweaks (and lessons-library entries).
8. **Thread-resolution policies.** Configurable classes of review threads the
   resolver may close autonomously (typo nits, formatting), with everything
   else escalated. Today it's conservative-by-default.
9. **Auto-enqueue.** A repo Action that applies `mm:ready` automatically when
   a draft PR's checklist conditions are met, removing the human/agent step.

## 14. Portability & requirements

- **Ships as** an engsys core skill, invoked as `/merge-monster`, alongside
  the `/start-merge-monster` command and the enqueue-protocol workflow doc,
  in either install mode:
  - **Copy mode:** installed into any project by the engsys installer
    (`core/skills/` is always-all), so it lives under `.claude/skills/`.
  - **Plugin mode:** part of the `engsys` core plugin; the skill is
    `/engsys:merge-monster`, the command is `/engsys:start-merge-monster`,
    and `<engsys-root>` is the plugin root. Its
    scripts run from the plugin cache (the plugin's hook auto-approves
    exactly those bookkeeping scripts).
  - **Fleet kit:** for an always-on machine, `core/fleet/` (see
    [fleet-guide.md](fleet-guide.md)) launches and supervises the session
    from an instance repo. Host jobs run from the pinned engsys checkout
    (`ENGSYS_DIR`), never from the plugin cache.
- **Requires:** `gh` (authed, `repo` scope; `project` scope if phase ordering
  reads GitHub Projects), `jq`, bash, and a Claude Code environment with the
  Monitor tool. Optional: a Slack integration for escalations.
- **Repo-specifics live in config**, not prose: required checks, conflict
  magnets, migration globs, merge methods, the local gate command, escalation
  channel. The SKILL.md contains no repo names.
- **Setup is deterministic:** `mm-setup.sh` idempotently creates the labels
  and the ledger issue and prints the config lines to paste.

## 15. Rollout checklist (per repo)

Pick the path that matches how the fleet runs. The steps are the same in
spirit: configure, run `mm-setup.sh`, add the enqueue convention, start the
session, tune.

**A. Fleet kit (plugin mode; recommended for an always-on machine).** Follow
[fleet-guide.md](fleet-guide.md) §6, or run `/engsys:fleet-bootstrap`. For a
repo the fleet serves:

1. Put `merge-monster.yml` in the repo's fleet config dir (in the instance
   plugin: `repos/<owner>/<repo>/`), starting from the skill's
   `config.example.yml`. An in-repo `.claude/merge-monster.yml` wins if the
   repo carries one.
2. Run `mm-setup.sh --repo <owner/name>` from the pinned engsys checkout
   (`$ENGSYS_DIR/core/skills/merge-monster/scripts/mm-setup.sh`), ideally as
   the fleet's GitHub App identity; record the ledger issue number in the
   config and in `fleet/supervisor.conf.tmpl` (`<session>|<ledger>|<stale>`,
   with a 4th `|owner/name` field in a multi-repo fleet).
3. Add the enqueue convention + baton rule to the repo's `CLAUDE.md`
   (template in `core/workflows/merge-monster-protocol.md`).
4. Add the session to `fleet/roster.tmpl` with the prompt
   `/merge-monster fleet config dir: <path>`, then `fleet sync`,
   `fleet launch <name>` and `fleet install-jobs` (the supervisor job
   relaunches it from then on).
5. First week: watch `state.md` and the journal; tune conflict magnets and
   Dependabot policy.

**B. Copy mode (a single repo, no fleet kit).**

1. Install the skill (engsys installer, or copy `core/skills/merge-monster/`
   + `core/commands/start-merge-monster.md` into `.claude/`).
2. Write `.claude/merge-monster.yml` (start from `config.example.yml`).
3. Run `mm-setup.sh --repo <owner/name>`; record the ledger issue number in
   the config.
4. Add the enqueue convention + baton rule to the repo's `CLAUDE.md` (template
   in `core/workflows/merge-monster-protocol.md`).
5. Start a session on the always-on machine: `/merge-monster`. To relaunch it
   automatically, set up the supervisor by hand (see the `agent-sessions`
   skill).
6. First week: watch `state.md` and the journal; tune conflict magnets and
   Dependabot policy.

## 16. Siblings (2026-08 additions)

Merge Monster is one of a family that composes into a full always-on fleet:

- **[maintenance-monster.md](maintenance-monster.md)** — the security/
  dependency watchdog (`<ns>-maintain`): sole Dependabot owner, watches
  alerts/scans, triages, and (Phase 2+) hands MM already-triaged `mm:ready`
  fix PRs. Producer/consumer, separate batons, no merge-step overlap. When
  it runs, set MM's `dependabot.auto_merge: []`.
- **[agent-messaging.md](agent-messaging.md)** — cross-session messaging as a
  best-effort latency layer over the GitHub source of truth: named sessions,
  the `<ns>-` namespace fence, validate-before-act, operator-Slack loop.
- **[subagent-liveness.md](subagent-liveness.md)** — worker-death detection:
  spawn registry + transcript-staleness watchdog + probe-then-classify +
  fence-before-respawn, shared by both monsters (and any session, via the
  `subagent-liveness` skill).
- The **`agent-sessions` skill** (`core/skills/agent-sessions/`) — the fleet
  launcher (roster file, per-role permission modes, remote control, identity
  preflights, tmux operations) and the fleet supervisor that relaunches any
  number of ledger-bearing monsters. Both can run from a separate fleet repo
  that also holds the monster configs (the "fleet config dir").
- The **fleet kit** (`core/fleet/`, [fleet-guide.md](fleet-guide.md)) — the
  host tooling that runs the launcher and supervisor for you from an instance
  repo: pins, sync, restart, launchd jobs, and the GitHub App identity.
