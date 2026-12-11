---
spec_id: SPEC-2026-GITHUB-REF-CAS
status: concluded
tier: X
owners: [melvin]
generated: 2026-10-04
branch: spike/github-ref-cas
timebox: 90m
started_at: 2026-10-04T17:28:45Z
containment: convention
outcome: go
concluded_on: 2026-10-04
final_sha: acc9a84fbf8a416ce37adb60a9ac01d950ca670e
---

# Spike: GitHub ref compare-and-swap as the cross-fleet baton

## Question

Can a GitHub App installation token hold a compare-and-swap lease on a custom `refs/engsys/*` ref, so that two
fleets on two machines can share one singleton baton?

## Answered when

Twenty raced `PATCH` pairs on the same tip each produce exactly one winner, and a custom ref is neither blocked by
the repository's rulesets nor visible in its events feed. A double win or a blocked ref answers no.

## If built for real

- TW-3: the lease is a trust boundary between fleets; the backend needs Nyx's review.
- TW-2: the lease API (`acquire`, `renew`, `release`) becomes a contract the merge and maintenance monsters call.

## Log

- Backfilled on 2026-12-10 for SPEC-2026-INTENT-GRADIENT P10 as its worked example (#354). The spike ran before
  `/spike` existed: there is no `spike/github-ref-cas` branch and no conclusion commit, `final_sha` is the spike's
  own commit on the default branch, and `started_at` and `containment` are reconstructed (the design PR's merge time;
  no guard existed then). Retention lists it as having no branch.
- 2026-10-04 claim, renew, race, visibility and branch fallback, 20 trials each, against a test App installation:
  go on every check (the Outcome quotes the evidence).

## Next step

None: concluded `go`. The `github` lease backend was built on custom `refs/engsys/batons/<role>` refs (engsys#61).

## Outcome

**Answer: go.** An App installation token can create, compare-and-swap and delete refs under `refs/engsys/`, and
`force: false` is a true compare-and-swap. Build the lease backend on custom `refs/engsys/batons/<role>` refs, not on
a branch: the semantics are identical, and the custom ref is silent where a branch is not.

Evidence, quoted from the spike commit (`final_sha`).

Label: `docs/multi-fleet.md@acc9a84fbf8a416ce37adb60a9ac01d950ca670e` (Open items, item 1)

```text
source: docs/multi-fleet.md@acc9a84fbf8a416ce37adb60a9ac01d950ca670e
- `PATCH .../git/refs/<ref>` with `force: false` is a true compare-and-swap. Two commits parented on
  the same tip, raced with two concurrent `PATCH`es, 20/20 trials: exactly one call returned 200 and
  the other 422 ("Reference cannot be updated"). Zero double-wins, zero double-losses.
- A renew (create commit + update ref, the two calls the design assumes) ran p50 829 ms / p95
  1388 ms over 20 iterations.
- The custom ref [...] generated **no** entry in the repo's events feed
  (`GET /repos/{o}/{r}/events`) across the whole run, zero `PushEvent`s [...]. The branch fallback
  (`engsys-spike/baton-*`) [...] every renew showed up as a `PushEvent` in the events feed.
```

Label: `core/lib/lease/github-ref-spike.mjs@acc9a84fbf8a416ce37adb60a9ac01d950ca670e` (the race: two `force: false` updates on one tip)

```text
source: core/lib/lease/github-ref-spike.mjs@acc9a84fbf8a416ce37adb60a9ac01d950ca670e
  // --- 3. race: 20 trials, two concurrent PATCHes parented on the same tip ---
  const raceTrials = [];
  for (let i = 0; i < 20; i++) {
    const cur = await getRef(ref);
    const tip = cur.json.object.sha;
    const [commitA, commitB] = await Promise.all([
      createCommit([tip], batonMessage('alice:spike-mm', crypto.randomUUID(), Date.now() + 5 * 60_000)),
      createCommit([tip], batonMessage('bob:spike-mm', crypto.randomUUID(), Date.now() + 5 * 60_000)),
    ]);
    const [resA, resB] = await Promise.all([
      updateRef(ref, commitA, false),
      updateRef(ref, commitB, false),
    ]);
    const winners = [resA, resB].filter((r) => r.ok).length;
```

What doing it for real needed: a zero-dependency `github` backend behind the existing lease API, with the two CAS
rules, an expiry on every holder and a fake of the git data API for offline tests. That shipped as
`core/lib/lease/github-backend.mjs` (engsys#61).
