# repo-gates: gates that keep agent PRs honest

A set of small, copy-and-edit templates for the repository an agent fleet (or any fast-moving team)
pushes to. Each piece exists because a specific failure happens without it. Nothing here is installed
automatically: **you adopt a piece by copying it into your repo and editing its marked config**.

## What each piece prevents

| Piece | Prevents |
|---|---|
| `github/workflows/auto-draft-pr.yml` | Expensive CI (browser matrices, a11y, flake audits) burning minutes on every freshly opened PR. Newly opened PRs are demoted to draft; the author marks Ready when the local review is done. If the repo setting behind the API call is off, the PR gets a comment naming that setting instead of silently staying non-draft. A PR whose head branch starts with `spec/` is exempt (a spec-only PR must stay cheap); the exemption lives only in the job's `if:`, so nothing from the PR is ever expanded into a script. |
| `github/workflows/secret-scan.yml` | A committed secret that got past the local hook (`--no-verify`, or no gitleaks installed). A non-bypassable CI backstop: the gitleaks CLI in its official container (no licence key), scoped to the commits the event introduces, with a SARIF artifact for triage. It scans a push to **every** branch: on any branch but the default one the range is `merge-base(origin/<default>, after)..after`, which covers a first push and a force-push, and it fails rather than scan a range it could not compute. |
| `github/workflows/contained-branch-guard.yml` | Exploration code landing by accident. A pull request from a `spike/`, `proto/` or `spec/` head may change only top-level `docs/specs/*.md` files, and no pull request may add a prototype shortcut marker outside `docs/specs/**`. One unconditional job, `contained-branch-guard`, that executes nothing from the PR. Required, and pinned by the ruleset in "Upgrading for SPEC-2026-INTENT-GRADIENT". |
| `github/workflows/spec-gate-report.yml` | A spec edit, a new spec or a path outside an issue's `touches` going unnoticed in a repo where Merge Monster does not run. Report-only: on every pull request into the default branch it posts a neutral "spec gate: operator approval needed" check run (or "spec gate", success) and an "issue contract" check run. It never blocks, and it runs the default branch's copy of itself and of `spec-gate-report.mjs`, never code from the PR. Needs a copy-mode install; see "The spec gate report". |
| `github/workflows/required-check-skip.yml.example` | A required check that never reports. When the main CI is path-filtered, a docs-only PR never starts it, the required check stays "Expected, waiting for status", and the PR can never merge. The companion satisfies the check only when every changed file is docs-only (it lists the PR's files itself). The file's comment block also documents the `!cancelled()` aggregator pattern (below). |
| `husky/pre-commit` | Formatting drift and secrets in staged changes. Runs lint-staged, then gitleaks on the staged diff; if gitleaks is missing it warns loudly and lets the commit through (CI is the backstop), so a missing scanner is never silent and never blocks onboarding. |
| `husky/pre-push` | Pushing something CI will reject. Runs the precheck gate; `PUSH_OVERRIDE=1` is the documented emergency escape. First, on every push, it refuses a push to the default branch ref from a `spike/`, `proto/` or `spec/` branch (or while `HEAD` is on one), and a `spike/` or `proto/` push that adds, modifies or deletes a control path (`.github/**`, `.husky/**`, `.githooks/**`, `.claude/**`, `.agents/**`, `.mcp.json`, `CLAUDE.md`, `AGENTS.md`, `.gitlab-ci.yml`, `.circleci/**`). `PUSH_OVERRIDE` skips neither rule. |
| `lint-staged.example.json` | Starter rules for the pre-commit hook. |
| `scripts/precheck.sh.tmpl` | Running everything on every push (slow, so people bypass it) or running nothing (so CI finds it). A table-driven, diff-aware gate selector. See "The precheck skeleton". |
| `scripts/worktree-bootstrap.sh.tmpl` | A worktree that cannot run the app (no deps, no env files, no generated code) **and one where `git push` dies inside the hook**, because husky's generated `_` shim exists only in the main checkout. Idempotent bootstrap that fixes all of it. On a `spike/` or `proto/` branch (any case) it skips the env sync, so a contained worktree never receives the main checkout's real env files. |
| `markdownlint-cli2.jsonc` | Markdown that renders wrong, without a wall of style noise. An allowlist of correctness rules only (broken fences, lists, tables, links, anchors). |
| `../../scripts/git-prune-merged-branches.sh` | The long tail of local branches that agent sessions leave behind. Deletes branches already merged into the default branch. Dry run by default; keeps the N most recently touched. |

## How to adopt (plugin mode and copy mode)

The templates are the same in both modes. They live in the engsys checkout under
`core/templates/repo-gates/`, and in plugin mode under the plugin's `templates/repo-gates/` (the plugin
root is `core/`; the marketplace clone on the host holds the whole repo, so
`<engsys checkout>/core/templates/repo-gates/` works there too). The installer does **not** copy this
directory into your repo, so in either mode you copy what you want:

```bash
ENGSYS=/path/to/engsys                       # a checkout of the engsys repo at the tag you run
G="$ENGSYS/core/templates/repo-gates"

# workflows
cp "$G"/github/workflows/auto-draft-pr.yml   .github/workflows/
cp "$G"/github/workflows/secret-scan.yml     .github/workflows/
# containment guard: copy unchanged, then add the ruleset ("Upgrading for SPEC-2026-INTENT-GRADIENT")
cp "$G"/github/workflows/contained-branch-guard.yml .github/workflows/
# report-only spec gate and issue contract (copy-mode installs only): copy unchanged, never make it required
cp "$G"/github/workflows/spec-gate-report.yml .github/workflows/
# required-check companion: rename, then edit paths-ignore and the check name
cp "$G"/github/workflows/required-check-skip.yml.example .github/workflows/ci-summary-skip.yml

# hooks (husky v9+): install husky and lint-staged first
npm i -D husky lint-staged && npx husky init      # sets core.hooksPath and a prepare script
cp "$G"/husky/pre-commit "$G"/husky/pre-push .husky/ && chmod +x .husky/pre-commit .husky/pre-push
cp "$G"/lint-staged.example.json .lintstagedrc.json

# scripts: copy, drop the .tmpl suffix, edit the CONFIG block at the top
mkdir -p scripts
cp "$G"/scripts/precheck.sh.tmpl            scripts/precheck.sh
cp "$G"/scripts/worktree-bootstrap.sh.tmpl  scripts/worktree-bootstrap.sh
cp "$ENGSYS"/core/scripts/git-prune-merged-branches.sh scripts/
chmod +x scripts/*.sh

# markdown
cp "$G"/markdownlint-cli2.jsonc .markdownlint-cli2.jsonc
```

Ask an agent instead? Point it at this README and the piece you want; every template carries its own
adoption notes in comments. In **copy mode** you can also let `engsys update` carry the skills that
describe these gates (`github-actions`, `pre-push`); the templates themselves stay yours once copied,
so re-diff them against a newer engsys checkout when you upgrade.

After adopting:

1. **Repo setting for auto-draft.** Settings, Actions, General, Workflow permissions: enable "Allow
   GitHub Actions to create and approve pull requests". Without it the conversion is FORBIDDEN (the
   workflow says so in a PR comment).
2. **Default branch.** The workflows and precheck assume `main` / `origin/main`. Change `branches:`,
   and `BASE_REF` in precheck, if yours differs.
3. **Action pins.** The workflows pin third-party actions by commit SHA. Verify the pins and keep them
   current (Dependabot can bump them). Under the push ruleset in "The ruleset" below, GitHub refuses
   Dependabot's pushes that change `.github/workflows/**`, so bump the pins by hand there. The other
   choice is to add Dependabot as a second bypass actor, which leaves the branch ruleset's operators-team
   review of `.github/**` gating the merge; the ruleset's JSON leaves it out.
4. **Secret allowlist.** Put narrow path/regex allowlist entries in a repo-root `.gitleaks.toml`; both
   the hook and the CI job pick it up.
5. **Required checks.** If your required checks are path-filtered, spec PRs (a `spec/` head branch that
   changes only `docs/specs/*.md`) never start them, so add a skip companion for them: copy
   `github/workflows/required-check-skip.yml.example` (see "The required-check patterns" below), and keep
   its `paths-ignore` identical to the main CI's `paths`. A repo with no required status checks, or
   whose required jobs are skipped by `if:`, needs nothing.
6. **Worktrees.** Run `bash scripts/worktree-bootstrap.sh` in each new worktree (or wire it into your
   worktree-creation command), so pushes from a worktree still hit the gate.
7. **CI pushes from a shallow checkout.** `actions/checkout` clones with `fetch-depth: 1` by default.
   The pre-push hook ignores the clone's shallow file, since a planted one could hide history from the
   containment rules, so in a shallow clone it cannot walk past the cut. It refuses every tag push, every
   push whose source is not a `refs/heads/*` branch, and every `spike/` or `proto/` push, and says the
   clone is shallow. A CI job that pushes a tag or a commit should check out with `fetch-depth: 0`, or
   push with `HUSKY=0` set, which skips the hooks for that job; the contained-branch guard and the
   secret scan still run on the pushed commits.

## The spec gate report

`spec-gate-report.yml` reports, on each pull request into the default branch, what Merge
Monster's preflight would hold. It is for repos where Merge Monster does not run and the operator merges by
hand. It holds nothing: the operator's own merge is the approval, and no label or review clears a check run.

- **"spec gate: operator approval needed"** (neutral): the PR changes only `docs/specs/<name>.md` files and
  closes no issue, adds a spec, or edits an existing spec beyond a cited spec's closeout. Otherwise
  **"spec gate"** (success). A changed spec whose frontmatter does not validate at the head, or inputs that
  cannot be read, conclude failure.
- **"issue contract"**: contract-check for each closing issue with a trusted engsys meta, `schema: 1`
  included. Failure names each path outside the issue's `touches`. The operator source is only a committed
  `.claude/merge-monster.yml` or `.claude/engsys-operators.yml` on the default branch. With neither, it
  concludes neutral with "no operator source on the default branch" and fetches no issue; an
  `operators_team` source concludes neutral too, because `GITHUB_TOKEN` cannot read org teams. Commit an
  `operators:` list of `login:id` entries to have it checked.

To adopt, copy the workflow unchanged into `.github/workflows/` and do not make its checks required. It runs
`spec-gate-report.mjs` from the first of `core/scripts/`, `.claude/scripts/` or `.agents/scripts/` that
holds it, so the repo must commit an engsys copy-mode install (with its `lib/` beside `scripts/`).
**Plugin-mode installs commit no scripts and are not covered**: the job fails with a message naming the
three directories.

It runs on `pull_request_target`, so GitHub runs the base branch's copy of the workflow, and the job checks
out that commit only, with `persist-credentials: false`. It never checks out, installs or runs anything from
the PR head: the file list and the spec texts at the head come from the API. Its token is the default
`GITHUB_TOKEN`, no secret, with `contents: read`, `pull-requests: read`, `issues: read` and `checks: write`
(a neutral check run on the head needs the last one).

On a public repository GitHub blocks `pull_request_target` by default: every run ends in "Startup failure"
before the job starts, the pull request gets neither check run, and the run page's annotation says
"GitHub restricts `pull_request_target` on public repositories by default". A public repository needs an
Actions policy that allows the event for this workflow. Add it under Settings, then Actions, then Policies,
or with the API:

```bash
gh api -X POST repos/OWNER/REPO/actions/policies -H "X-GitHub-Api-Version: 2026-03-10" --input - <<'EOF'
{
  "name": "Allow pull_request_target for spec-gate-report",
  "enforcement": "active",
  "conditions": { "workflow_path": { "include": [".github/workflows/spec-gate-report.yml"], "exclude": [] } },
  "rules": [ { "type": "restrict_action_events", "parameters": { "allowed_events": ["pull_request_target"] } } ]
}
EOF
```

Keep the `workflow_path` target. A policy without one covers every workflow in the repository, and its
event list then applies to all of them. Private and internal repositories need no policy.

It runs when the pull request is opened, pushed to, reopened, marked ready or has its title or body edited.
Editing a closing issue, or linking one from the pull request's sidebar, does not re-run it: push again or
edit the body to refresh the checks. Because `pull_request_target` always runs the default branch's copy of
the workflow and the script, a pull request that changes either is judged by the copies already merged. A
newer run for the same pull request cancels an older one, and a run whose head moved before it posted posts
nothing. One run reads at most 100 spec files through the contents API; past that, the checks that still
need reads fail with "too many spec files to validate". A closing issue with no trusted engsys meta is
named in the "issue contract" summary and leaves it neutral, since only the merge gate can refuse it. When
the default branch has a committed operator source, a pull request that closes more than 20 issues of this
repository fails "issue contract" with "Too many closing issues to check", and no issue is fetched; without
one, the contract concludes neutral first.

## The precheck skeleton

`precheck.sh.tmpl` keeps the *machinery* and leaves you the *table*. You edit only the CONFIG block:

```bash
GATES=(
  'build+lint|:build|npm run build && npm run lint'
  'unit-tests|\.[jt]sx?$|npm test'
  'e2e@docker@needs-build|e2e/|npm run test:e2e'
  'repo-config-guard|:always|test "$(git config --get core.bare || echo false)" != true'
)
```

A row is `name|path-regex|command`. The regex is matched against the files changed on the branch
(`git diff origin/main...HEAD`, resolved as the full ref `refs/remotes/origin/main` so a tag cannot
shadow it); the gate runs when any file matches. Behaviours worth knowing, and
why each is there:

- **`fail()` sets `FAILED`, and `trap 'FAILED=1' ERR` backs it up.** A gate cannot print `[FAIL]` and
  still exit 0, and an unexpected error mid-run cannot exit 0 either. The summary exits non-zero
  whenever anything failed. All selected gates run even after one fails, so you see everything at once.
- **Docs and agent-config-only diffs skip the `:build` gate** (Markdown, `docs/`, `.claude/`,
  `.agents/`; edit `DOCS_ONLY_REGEX`). They cannot change the build. An **empty** diff still runs it
  (conservative), and so does any diff that selects a gate flagged `@needs-build` (an e2e suite serves
  the artifacts the build produces).
- **Docker preflight.** A gate flagged `@docker` that the diff selected makes the script check the
  daemon up front, and fail in seconds with the remediation command, instead of failing deep into a
  ten-minute run. A triggered gate never skips silently. Gates for *optional* tooling should skip
  themselves when the tool is absent (see the `workflows` row); required runtime is what `@docker` is for.
- **Fail closed on an unresolvable base.** If `origin/main` cannot be resolved the script cannot tell
  what changed, so it runs every gate rather than gating on an empty diff.
- **`PUSH_OVERRIDE=1`** skips every precheck gate (no audit trail; CI is the only safety net). It does
  not skip the pre-push hook's containment rules, which run first on every push. `--full` runs
  every gate regardless of the diff; `--dry-run` prints what would run.
- **Profiles.** The checked-out branch picks the profile before the base is resolved: a `spike/` branch
  (any case) runs only the gates flagged `@spike`, a `proto/` branch only those flagged `@proto`, and any
  other branch, or a detached `HEAD`, runs every gate. Only `--full` forces the full profile; an
  unresolvable base widens the selection inside the profile, never the profile. The first line is
  `Profile: <p> (branch <b>)`; the last is `PRECHECK PASSED (<p> profile)`, or, when a contained profile
  has no gate, `PRECHECK SKIPPED (<p> profile: contained branch; CI and the NA-IG-2 guard still apply)`.
  An unknown `@` flag is a startup error (exit 2) naming the row.
- **Under a GitHub `pull_request` event the base is the event's own SHA.** When `GITHUB_EVENT_NAME` is
  `pull_request`, the diff base is `.pull_request.base.sha` from `$GITHUB_EVENT_PATH` (read with `jq`,
  `node` or `python3`), fetched with `--no-tags` when it is not local. If it cannot be read or fetched
  the run fails; it never falls back to `origin/main`. Locally, `PRECHECK_BASE` still defaults to
  `origin/main`.
- **The `markdown` gate lints only the files the branch changed.** It passes each path to
  `markdownlint-cli2` as one argument in its literal-path form (a leading `:`, so `[x].md` is not a glob),
  so lint debt in a file you did not touch cannot fail your push. It lints every tracked `*.md` under
  `--full` or when the base cannot be resolved, and it fails with `markdown gate: no files to lint`
  rather than pass on zero files (a diff that only deletes Markdown skips, with a message).
- **Regex vs separator.** The default separator is `|`, so the regex field cannot contain alternation:
  write `\.[jt]sx?$`, not `\.(ts|js)$`. If you need alternation, set `GATE_SEP` to something else
  (for example `@@`). A malformed row is a loud startup error (exit 2), never a silently dropped gate.
- Each command gets `PRECHECK_GATE_FILES` (the changed paths matching its regex),
  `PRECHECK_CHANGED` (all of them), and `PRECHECK_FULL` (`1` under `--full` or an unresolvable base),
  for gates that should run only on what changed.

The `test/repo-gates.test.sh` gate matrix exercises exactly these behaviours against the shipped
machinery, so a change to it is checked, not assumed.

## The required-check patterns

Two patterns, both written up in the `github-actions` skill:

- **Skip companion.** `github/workflows/required-check-skip.yml.example`: a same-named green check for a
  PR that changes only docs, so a path-filtered CI never leaves a required check pending. A repo whose
  required checks are path-filtered **must** add it for spec PRs, which change only `docs/specs/*.md`
  and never start the filtered CI. `paths-ignore` here must mirror `paths` there exactly. The companion
  does not trust `paths-ignore`: it lists the PR's own files from the API (every page, both paths of a
  rename; a list shorter than `changed_files`, or over 3000 files, fails), and fails unless **every** path
  matches its docs-only pattern. Edit that pattern so it stays inside what your main CI ignores.
- **Aggregator with `if: ${{ !cancelled() }}`.** One job, named like the required check, that `needs:`
  every gating leg and fails on any non-success result. Use `!cancelled()`, **not** `always()`: with
  `always()`, a run cancelled by concurrency supersession leaves the required context red on that SHA,
  and a later green run cannot clear it. The worked comment block is in the example file.

Read these before you add a companion; it is a fallback, not a way to skip real checks:

- **Prefer job-level `if:` skips.** Drop the workflow-level `paths:` filter from the main CI and skip
  its legs with `if:` instead. A job skipped by `if:` reports `skipped`, which satisfies a required
  check, so no companion is needed at all.
- **A re-run is a risk.** Two workflows reporting the same check name share one context, and the most
  recent report wins. A re-run of the companion after the main CI went red turns the shared context
  green. This is why the companion re-checks its own file list and fails on anything but docs; never
  re-run it to clear a red context, and never loosen its pattern to cover code paths.
- **Never reuse a security check's name.** The companion's job name must not be `contained-branch-guard`
  or the name of any security check (secret scan, dependency audit, code scanning, a review gate): a
  green here would satisfy a gate that never ran.

## Upgrading for SPEC-2026-INTENT-GRADIENT

Repo gates are copied once and then belong to your project: a plugin update or reinstall does not touch
them. This release adds `github/workflows/contained-branch-guard.yml` and changes several templates. A
repository that has not upgraded keeps working safely: nothing new is required of it, and the
`precheck.sh` it copied earlier runs its full gate selection on a `proto/` branch too (slower than the new
profiles, never weaker).

### What the guard checks

`contained-branch-guard.yml` is one workflow with one job, `contained-branch-guard`, the single context to
require. It runs on every pull request (`opened`, `synchronize`, `reopened`, `ready_for_review`, `edited`)
and on `merge_group`, with no path or branch filter, no job `if:` and no draft gate, because a skipped job
satisfies a required check.

- **Docs-only heads.** A head branch starting `spike/`, `proto/` or `spec/` (any case) may change only
  regular files matching `^docs/specs/[^/]+\.md$`. A symlink (mode `120000`) or a submodule (`160000`)
  fails, and deletions and both sides of a rename count, whatever the base branch.
- **Marker scan, on every head.** An added line carrying a prototype shortcut marker fails, anywhere
  outside `docs/specs/**` and the globs in `.github/contained-branch-guard.allow`. Documentation writes the
  marker as `PROTO(<slug>):`, which the scan cannot match.
- **The allow file** holds one glob per line (`#` starts a comment), read as git `:(glob)` pathspecs: `*`
  stays inside one path segment and `**/` crosses directories. It is read from the **base** commit, so a
  pull request cannot allow its own marker: merge the allow-file change first, on its own. It never relaxes
  the docs-only rule. A glob fails `allow_file_too_broad` unless its first segment is a plain name (letters,
  digits, `.`, `_`, `-`; not `.` or `..`) and no segment is empty, `.` or `..`: `tests/fixtures/**` is fine;
  `*`, `**`, `**/*`, `[a-z]*/**` and `**/*.ts` are not. Root a name that recurs at any depth in a literal
  directory, as in `tests/**/__snapshots__/**` or `src/**/testdata/**`, and write `src/**` rather than `src/`.
- **On `merge_group`** only the marker scan runs: the queue does not carry the head branch name.
- **It executes nothing from the pull request.** `pull_request`, never `pull_request_target`; a read-only
  token; a checkout used only for its objects (`persist-credentials: false`); the ref and SHAs only through
  `env:`; every path and ref printed escaped, inside a `::stop-commands::` block. A missing input, tool or
  merge base fails the check, and so does a history with more than one merge base (a criss-cross merge),
  which the three-dot diff cannot read reliably. It never passes on what it could not read.

### Steps

1. **Copy the guard**, unchanged: `cp "$G"/github/workflows/contained-branch-guard.yml .github/workflows/`.
   If a tracked file outside `docs/specs/` must carry a literal marker (a fixture that tests a scanner,
   say), merge a narrow glob for it into `.github/contained-branch-guard.allow` first.
2. **Re-diff the changed templates** against your copies and take the changes:
   `diff -u "$G"/github/workflows/secret-scan.yml .github/workflows/secret-scan.yml`, and the same for
   `auto-draft-pr.yml`, `scripts/precheck.sh.tmpl`, `husky/pre-push` and
   `scripts/worktree-bootstrap.sh.tmpl`.
3. **Let the guard run on open pull requests** before you require it: push to each one, or close and
   reopen it, and check that the guard reports on every one, red only where it should be. A required context
   that has never reported on a pull request leaves that pull request waiting.
4. **Add the skip companion if your required checks are path-filtered.** Spec PRs (a `spec/` head that
   changes only `docs/specs/*.md`) never start a path-filtered CI, so its required context would stay
   pending: copy `github/workflows/required-check-skip.yml.example` as "The required-check patterns" below
   describes. A repository with no path-filtered required check skips this step.
5. **Add the ruleset** below on the default branch.

### The ruleset

Under `pull_request` GitHub runs the pull request's own copy of the workflow, so on its own the guard does
not bind anyone who edits `.github/**`. And an unpinned required context is satisfied by any token that can
write commit statuses. The ruleset narrows both: a pull request is required, nobody bypasses, the operators
team reviews `.github/**` in the pull request (the guard and its allow file included), and the
`contained-branch-guard` context is pinned to GitHub Actions (`integration_id: 15368`).

What the pin means is narrow: it says only that the GitHub Actions app reported the context, not which
workflow or job did. Any job that holds `checks: write` can create a check run named
`contained-branch-guard`, with conclusion `success`, on a pull request's head commit, and that check run can
satisfy the required context. Whether it does in a given case depends on how GitHub groups check runs into
suites: a check run created through the API with `GITHUB_TOKEN` may join an existing suite, and only the
latest suite per workflow counts. Nothing in the guard controls that, so treat the forgery as possible, not
as certain either way. Two routes need no change under `.github/**` in that pull request, so the
`.github/**` review never sees them:

- a `push`-triggered workflow on a side branch that asks for `checks: write`;
- an existing job that holds `checks: write` and runs pull request or branch code. For example, a
  `pull_request` CI job with `checks: write` that runs `npm test`: the pull request changes only `src/` and
  the test script, and the script uses the credentials checkout persists (its default
  `persist-credentials`; since `actions/checkout` v6 a file under `$RUNNER_TEMP` that `.git/config`
  includes) to create the check run. Local actions (`uses: ./path/to/action`) are code from the branch
  too, and they live outside `.github/workflows/**`.

A commit status alone cannot clear a red guard: when a check run and a status share a name, both must pass,
and the guard always reports a check run.

The ruleset therefore stops accidents and status forgery from a personal token, not a writer set on forging
the check. Neither of the settings below is available on every plan:

- an **organization ruleset that requires the workflow** ("Require workflows to pass before merging"): it
  runs `contained-branch-guard.yml` from a fixed ref of a fixed repository and requires that run to pass,
  rather than accepting any report of the context. The fixed ref must be one writers cannot move: a commit
  SHA, or a tag or branch they cannot push to. Of the settings here, only this one closes the gap on its
  own, because GitHub combines the rules of every ruleset that applies to a branch. GitHub does not
  document how this rule treats a check run created through the API, so confirm it in a sandbox before you
  rely on it. GitHub also warns against adding this rule to a ruleset that targets all branches, because it
  blocks direct pushes to them: target the default branch.
- a **push ruleset** with a `file_path_restriction` rule for `.github/workflows/**/*` and for every
  directory that holds a local action, the operators team its only bypass (its JSON follows the branch
  ruleset's below). It stops a push on any branch from adding or changing a workflow or local action.
  GitHub offers push rulesets only for private and internal repositories owned by an organization: a
  public repository cannot use them on any plan, and for a repository owned by a user account GitHub
  refuses the ruleset with 422 "Source only org-owned repos can have push rules". Even where the plan, the
  owner and the repository's visibility allow them, a push ruleset closes the gap only together with two
  conditions: no job that runs pull request or branch code holds `checks: write` or `statuses: write`, and
  every such job checks out with `persist-credentials: false`.

A repository owned by a user account can have neither an organization ruleset nor a push ruleset, and a
public one cannot have a push ruleset. engsys is both, so neither setting applies to it.

```json
{
  "name": "default branch: contained-branch guard",
  "target": "branch",
  "enforcement": "active",
  "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
  "bypass_actors": [],
  "rules": [
    {
      "type": "pull_request",
      "parameters": {
        "required_approving_review_count": 0,
        "dismiss_stale_reviews_on_push": true,
        "require_code_owner_review": false,
        "require_last_push_approval": false,
        "required_review_thread_resolution": false,
        "required_reviewers": [
          {
            "file_patterns": [".github/**"],
            "minimum_approvals": 1,
            "reviewer": { "type": "Team", "id": OPERATORS_TEAM_ID }
          }
        ]
      }
    },
    {
      "type": "required_status_checks",
      "parameters": {
        "strict_required_status_checks_policy": false,
        "do_not_enforce_on_create": false,
        "required_status_checks": [
          { "context": "contained-branch-guard", "integration_id": 15368 }
        ]
      }
    }
  ]
}
```

Save it as `ruleset.json`, replace `OPERATORS_TEAM_ID` with the operators team's numeric id
(`gh api orgs/<org>/teams/<team-slug> --jq .id`), and create it with
`gh api -X POST repos/<owner>/<repo>/rulesets --input ruleset.json`.

- `"bypass_actors": []` means no role, team or app bypasses, the repository admin role included. Keep it
  empty.
- `required_approving_review_count: 0` leaves your general review policy as it is; raise it if every pull
  request needs a review. The `.github/**` review applies either way.
- On a user-owned repository there are no teams, so the `.github/**` review cannot be set, and GitHub Free
  does not enforce rulesets on a private repository. Containment there stays `advisory`: the check still
  goes red, and whoever merges is the authority.

The push ruleset, for a private or internal repository owned by an organization:

```json
{
  "name": "all pushes: workflows and local actions",
  "target": "push",
  "enforcement": "active",
  "bypass_actors": [
    { "actor_id": OPERATORS_TEAM_ID, "actor_type": "Team", "bypass_mode": "always" }
  ],
  "rules": [
    {
      "type": "file_path_restriction",
      "parameters": {
        "restricted_file_paths": [".github/workflows/**/*", ".github/actions/**/*"]
      }
    }
  ]
}
```

Save it as `push-ruleset.json`, replace `OPERATORS_TEAM_ID` as above, and create it with
`gh api -X POST repos/<owner>/<repo>/rulesets --input push-ruleset.json`.

- `restricted_file_paths` takes `fnmatch` patterns, written as in GitHub's own example (`test/demo/**/*`
  for everything under `test/demo/`). List one `<dir>/**/*` entry for each directory that a `uses: ./<dir>`
  step names; `.github/actions/**/*` stands for the usual place, so drop it if nothing lives there.
  Whether `**/*` also matches a dot-named file such as `.github/workflows/.x.yml` is not confirmed, so
  push one on a test branch and check that GitHub refuses it before you rely on the ruleset.
- A push ruleset has no `conditions`: it checks every push to the repository and its fork network, on any
  branch.
- The operators team is the only bypass, with `bypass_mode` `always`; GitHub's REST description says
  `pull_request` applies only to branch rulesets. So only a member of the operators team can push a change
  to a workflow or local action.
- Fleet sessions must not run as a member of the operators team, because that team bypasses this ruleset.

### Hardening

- **A read-only default `GITHUB_TOKEN`.** Settings, Actions, General, Workflow permissions: "Read
  repository contents and packages permissions", or
  `gh api -X PUT repos/<owner>/<repo>/actions/permissions/workflow -f default_workflow_permissions=read -F can_approve_pull_request_reviews=false`.
  A workflow that writes asks for it in its own `permissions:` block, as `auto-draft-pr.yml` does. That
  workflow also needs "Allow GitHub Actions to create and approve pull requests" (the second flag `true`);
  with it on, a workflow can approve a pull request, so turn it on only if you use `auto-draft-pr.yml`, and
  never count a bot's approval toward a required review.
- **Deploy secrets only in environments** whose deployment branch policy is the default branch (Settings,
  Environments, Deployment branches and tags: selected branches, the default branch only). A push to any
  branch runs that commit's own workflows, so a repository-level deploy secret is in reach of every branch.
- **No job that runs pull request or branch code holds `checks: write` or `statuses: write`, and every
  such job checks out with `persist-credentials: false`.** Otherwise the branch's code can use the job's
  token to report the guard's context (see "The ruleset"). The shipped templates meet both: none that runs
  pull request or branch code asks for `checks` or `statuses`, the ones that check out
  (`contained-branch-guard.yml`, `secret-scan.yml`, `spec-gate-report.yml`) set
  `persist-credentials: false`, and `auto-draft-pr.yml` and the skip companion check nothing out.
  `spec-gate-report.yml` holds `checks: write`, but it runs on `pull_request_target`, only for pull requests
  into the default branch, and executes only the default branch's own commit, never code from the PR.
- **Cloud OIDC trust bound to the default branch or an environment.** The role's subject condition is
  `repo:<owner>/<repo>:ref:refs/heads/<default>` or `repo:<owner>/<repo>:environment:<env>`, never
  `repo:<owner>/<repo>:*` and never a `pull_request` subject.

## Tests

```bash
bash core/templates/repo-gates/test/repo-gates.test.sh
```

Runs shellcheck over the shell templates; the precheck gate matrix (docs-only, code, empty and
Docker-unavailable diffs; `FAILED` propagation; `PUSH_OVERRIDE`) in a temp repo under every bash it can
find, including macOS `/bin/bash` 3.2; the markdown gate (changed files only, literal paths, zero files, the PR event base); the hook
behaviours; the prune script against merged and unmerged
branches; the worktree bootstrap (env copy, idempotence, shim link); YAML parsing of the workflows
(and `actionlint` when installed); the contained-branch guard's YAML contract, and its `run:` block in temp
repos under every bash (it needs `python3` with PyYAML or `ruby` to extract the block, and `perl`; with
`CI=true` a missing parser fails rather than skips). It needs no network and touches nothing outside a temp directory.
Add it to your `npm test` line to run it in CI.

## Limits

- `git-prune-merged-branches.sh` finds branches git considers merged (tip reachable from the base).
  Branches landed by squash or rebase merge are not reachable, so they are not listed. Delete those
  by hand once the PR merges.
- The hooks target husky v9+. For husky v8, add `. "$(dirname -- "$0")/_/husky.sh"` under each hook's
  header.
- git does not re-hash a loose object it reads, so the pre-push hook re-hashes every commit and tree that
  its control-path rule reads (with `git-verify-objects.sh` from engsys, copied into the hook), and reads
  the history and the diff from the re-hashed objects alone. It also re-hashes the commits that show every
  common ancestor of the push and the default branch lies below a merge base. A forged object refuses the
  push, a commit below the merge bases that would make `git merge-base` skip one included, and an object
  swapped into the store during the check is not read. One read still trusts the clone's store. For a
  push whose source is not a local branch, `git for-each-ref --contains` names the branches that hold the
  pushed commit, and a forged commit that drops a parent can hide a `spike/` or `proto/` branch from it.
  Re-hashing that walk added 0.66 to 0.72 s on a repository of 50,000 commits and 200 refs, and a process
  that can write the clone's object store can delete the branch ref anyway, so the walk is not re-hashed.
  The case left open is an object planted in an alternate object store (`objects/info/alternates`) by a
  process that cannot touch this clone's refs. The contained-branch guard in CI reads a fresh checkout,
  not this store.
- `worktree-bootstrap.sh` copies env files that usually hold secrets, from the main checkout on the
  same machine into a sibling worktree. List only what a worktree needs.
