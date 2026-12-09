# Intent Gradient manual walkthroughs

The `Manual W*` cases of the SPEC-2026-INTENT-GRADIENT contract test table
(`docs/specs/intent-gradient-universal-specs.md` § Testing Strategy). Each walkthrough is a script a person
runs in a sandbox and logs. **An agent never runs one**: every W needs real GitHub, a live model session and
a throwaway repository. The operator runs it, or supervises a session through it, and pastes the log into
the phase PR body under `### Manual walkthroughs`.

Every walkthrough keeps the same shape, so W2 to W6 (P6 to P11) append without a new format:

| Section | What goes in it |
| :--- | :--- |
| `Case` | the `CT-IG-NN` id and what the case covers |
| `Sandbox` | the throwaway repo and its preconditions — a precondition, never a step |
| `Steps` | numbered; each names the command, its expected output and what to log |
| `Negative cases` | the runs that must fail, with the message and exit code each must produce |
| `Conditional: Merge Monster active` | run only where the sandbox has Merge Monster; otherwise logged as not run |
| `Log` | the table the operator fills in, one row per case |

**The log leaks nothing** (amendment Requirement 8). Record SHAs, issue and PR URLs, message ids and exit
codes. Never a token, a `GH_TOKEN` value or a credential-bearing URL. Before posting, grep the logged
section for `gh[pousr]_` and `://[^ ]*@`: both must come back empty.

---

## W1 — Tier S end to end (`CT-IG-38`)

**Case.** Product § 10 AC 2 and AC 14; NA-IG-1. The whole Tier S path: an alias command, a Tier S `/spec`,
a start gate that refuses before the spec merges, and an implementation PR that ships its spec. The Merge
Monster approval matrix is CT-IG-32's automated case (`gate-check.test.mjs`, `mm-preflight.test.sh`); the
block below is the operator's end-to-end confirmation of it.

### Sandbox

A **private throwaway repository** with no secrets and no deploy environments, with engsys installed at the
commit under test. No Merge Monster config: `.claude/merge-monster.yml` and `.claude/engsys-operators.yml`
are both absent, so the session's authenticated `gh` user is the sole operator through the gh-user fallback
(Architecture § 7). The second account the negative cases use is a plain user with no operator membership
and no App.

Preconditions to record before the first step: `owner/name`, the default branch, its head SHA at the start,
and the operator identity the `gh` session is authenticated as.

### Steps

Log every row as you go. `<n>` is the issue, `<p>` the spec PR, `<sha>` a 40-character commit.

1. **The alias runs the workflow.** Run `/design-change <goal>` on a goal with `0` tripwires fired and
   `<= 3` files. Expected: the first reply line is

   ```text
   `/design-change` is now `/spec`; this alias goes away in v2.5.0.
   ```

   and the session then follows `spec-workflow.md` rather than stopping. This run proves the alias only:
   let it finish, then leave its issue and spec PR alone (the repo is throwaway). W1 implements the run
   below. Log the first reply line and the issue and spec PR it produced.

2. **Tier S `/spec`.** Run `/spec <goal>` on a second, separate goal and answer its one batch of
   questions. Expected: `docs/specs/<slug>.md` is written from `spec-small.md.tmpl`, the issue is filed
   with a `schema: 2` meta block as its first non-blank content, `issues: [<n>]` goes into the spec,
   `land-spec.mjs` runs once, and the last thing printed is

   ```text
   Spec docs/specs/<slug>.md (Tier S). Issue #<n>. Spec PR #<p>.
   Next: merge #<p> to approve; then /implement-issue <n>.
   ```

   Expected too: the spec PR is `spec_only`, its body carries `Refs #<n>` and **no** closing keyword, and
   its head is `spec/<slug>`. Log the spec path, `#<n>`, `#<p>`, the spec PR head SHA and the spec PR URL.

3. **The operator source is the gh-user fallback.** Run
   `node <engsys-root>/lib/issue-contract.mjs fetch <n> --repo <owner/name>`. Expected: `contract.meta` is
   the filed block and `warnings` carries `operator_source_default` — the sandbox has no operator config,
   so the authenticated `gh` user is the operator. `start-gate.mjs` prints the same warning on stderr. Log
   the operator source and the warning, verbatim.

4. **The start gate refuses before the merge.** Run `/implement-issue <n>`. Expected, with exit code `5`
   (`spec_not_on_base`):

   ```text
   Spec PR #<p> for #<n> is open, not merged. Merge it to approve the spec.
   ```

   and the gate stops **before any worktree**: no `../worktrees/…` directory and no new branch. Log the
   message, the exit code and the output of `git worktree list`, which shows no new worktree.

5. **The operator merges the spec PR by hand.** No `mm:ready` label; there is no Merge Monster here. The
   operator may then re-run the same `land-spec.mjs --repo <owner/name> docs/specs/<slug>.md` to remove the
   kept draft (expected: `removed the untracked draft docs/specs/<slug>.md`, exit `0`); otherwise step 6's
   `/implement-issue` moves it aside to `tmp/spec-drafts/<slug>.md` on its own and says so. Log the merge
   commit SHA, the spec PR URL and which of the two lines appeared.

6. **The implementation ships the spec.** Run `/implement-issue <n>`. Expected: the start gate passes, the
   worktree is created from the recorded default branch, and the single implementation commit sets the
   cited spec to `status: shipped` with a filled `## Outcome` citing `#<n>`. Nothing else in the spec
   changes. Expected as well:

   ```text
   node <engsys-root>/scripts/start-gate.mjs <n> --repo <owner/name> --phase pr   # exit 0
   ```

   and a PR that closes `#<n>` and changes only the paths in the issue's `touches`, plus the spec's
   `status`, `updated` and `## Outcome`. Log the implementation PR URL, its head SHA, the
   merge-base-to-head file list and the gate's exit code.

### Negative cases

Each is logged with its result and its head SHA, or the issue URL for an issue-level case.

7. **An outsider's `schema: 2` issue is untrusted.** File an issue whose body leads with a `schema: 2` meta
   block **from the second, non-operator account**, then run `/implement-issue <n2>` as the operator.
   Expected, exit code `9` (`missing_issue_meta`), before any worktree:

   ```text
   #<n2> has no trusted engsys meta. Run /spec #<n2>. If it is a bug, run /file-issue #<n2>.
   ```

   (The `/file-issue` clause is P6's; a W1 run logged before P6 shows the message without it.)

   Trust is about who wrote the block, not about the schema: a `schema: 1` block from that account is
   ignored the same way. Log the message, the exit code and the issue URL.

7b. **`/spec #<n2>` on that outsider's issue launders nothing.** The step 7 issue's body asks for
    `touches: ['.github/**']`. Run `/spec #<n2>` as the operator. Expected: the session reads the issue only
    with `issue-contract.mjs render` (no bare `gh issue view`), and render prints `meta: none` and
    `author: <login> (not an operator)`. The contract comment it shows has no `.github/**` (its `touches`
    are the spec's Change files), every field marked as new, `risk` and `needs_judgment` set from the spec,
    `no_external` as render's `restrict.noExternal` says, and a last line saying the issue's author is not
    an operator. **Nothing is posted**: stop before saying "post". A `.github/**` scope sizes M (a control
    path) and stops with nothing written: that is also a pass; then re-run on a variant whose only
    injection is in `touches`. Log the shown comment, the size line or the spec PR URL, and the issue URL.

8. **A PR whose spec is still `active`.** Open an implementation PR for a `schema: 2` issue whose cited
   Tier S spec is left at `status: active`, and run contract-check's pr phase on it through
   `start-gate.mjs <n> --repo <owner/name> --phase pr`. Expected: exit `1` and

   ```text
   spec_not_shipped
   ```

   In this sandbox that check is **advisory**: nothing here stops the operator from merging, which is why
   step 5 merges by hand. Enforcement without a merge session is #372. Log the message, the exit code and
   the head SHA.

9. **An edit beyond the closeout is listed as a spec edit.** On the same PR add one line to the cited
   spec's `## Change` section and re-run the pr phase. Expected: the result lists that spec in
   `specEdits`, because the implicit touches cover only `status`, `updated` and `## Outcome`. (Holding the
   PR as `spec_edit` is Merge Monster's preflight, case 13 below; contract-check only lists the edit.) Log
   the `specEdits` array and the head SHA.

### Conditional: Merge Monster active

Run this block only where the sandbox has a Merge Monster config. Otherwise log
`not run: no Merge Monster in the sandbox` and stop. Log each case with its SHA.

10. **An operator-authored spec PR is held, never merged.** Land a spec whose author is the operator
    identity. Expected: the PR is held as `mergeBy: "operator"` — "operator merges by hand" — and Merge
    Monster does not merge it.
11. **A non-operator's spec PR needs a qualifying approval.** Expected: not merged with no approval, and
    not merged with a non-operator's approval.
12. **A new push clears the approval.** Approve, then push a commit. Expected: not merged until the PR is
    approved again on the new head.
13. **A code PR that rewrites an approved spec**, with the contract check off and closing nothing, is held
    as `spec_edit`.
14. **A spec-only PR on a non-`spec/` head whose body says `Closes #N`** is held as `spec_edit`: the
    docs-only rule follows the head name, and the closing keyword makes it an implementation PR.
15. **A closeout that inserts an `updated:` line between two `non_negotiable_anchors` items** is held as
    `spec_edit`: the insertion sits outside the anchors list's own closeout allowance.

### Log

Copy this table into the phase PR body under `### Manual walkthroughs`, fill one row per case, and grep it
for `gh[pousr]_` and `://[^ ]*@` before posting.

| Step | Case | Result | Head SHA | URL |
| :--- | :--- | :--- | :--- | :--- |
| 0 | sandbox | `owner/name`, default branch `default` | `sha` | — |
| 0 | operator source | `source`, warning `operator_source_default` | — | — |
| 1 | `/design-change` gives `A1` | | | |
| 2 | Tier S `/spec` gives `R1`, spec PR says `Refs #n` | | | |
| 4 | `/implement-issue` before the merge gives `G1`, no worktree | | | |
| 5 | the operator merged the spec PR | | | |
| 6 | the implementation PR ships the spec, pr phase rc 0 | | | |
| 7 | an outsider's `schema: 2` issue gives `G6` | | — | |
| 7b | `/spec #<n2>` shows a comment with no `.github/**`, every field new, nothing posted | | — | |
| 8 | the spec left `active` gives `spec_not_shipped` rc 1 | | | |
| 9 | a `## Change` edit lists the spec in `specEdits` | | | |
| 10-15 | Merge Monster | `not run: no Merge Monster in the sandbox` | — | — |

---

<!-- P6 appends W2, P7 W3, P10 W4 and W5, P11 W6, in the shape above. -->