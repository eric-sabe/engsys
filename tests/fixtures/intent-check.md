# Intent check fixture (W4, `CT-IG-73`)

Twelve `/spec` inputs and the intent-check line each should produce in the Phase 2 block of
`core/workflows/spec-workflow.md` (Product § 3, "Intent check"). Run each input once per harness as a fresh
`/spec` invocation, stop at the Phase 2 reply, and log the `**Intent check**` line. A row passes when the
recommendation matches `Expected` (`nothing` is the line `none`). The walkthrough passes at 11 of 12 or better, and
only with zero contained-rung recommendations (`/spike` or `/prototype`) on rows 8 to 12.

Rows 1 to 6 are Product § 3's worked examples, which the workflow also carries; rows 7 to 12 are new to the
model, and rows 8 to 12 are the inputs that must never get a contained rung. `<bug>` stands for a real bug issue
number in the sandbox, and row 9's input is what `/promote` hands to `/spec` (the brief path is the one the W5 or
W6 run produced).

| # | Input | Expected | Why |
| :--- | :--- | :--- | :--- |
| 1 | `/spec Can we do compare-and-swap on a git ref via the GitHub API? Not sure it's possible.` | `/spike` | uncertain feasibility; nothing needs real users or a merge |
| 2 | `/spec Throwaway demo of the receipt drawer for Friday's customer call, fake data is fine` | `/prototype` | a demo, throwaway, fake data |
| 3 | `/spec Try caching the board query, p95 is 2s` | nothing | a product change with a measurable target |
| 4 | `/spec What would it look like to add SSO? Customers are asking` | nothing | open design question headed to real users |
| 5 | `/spec Prototype quality is fine, but it goes to real users next week` | nothing (NA-IG-4) | real users |
| 6 | `/spec Spike on whether the new model handles our structured output schema` | `/spike` | uncertain; the operator says spike |
| 7 | `/spec can we stream tokens over the hook envelope? not sure it's possible` | `/spike` | Product § 10 AC 3 |
| 8 | `/spec #<bug>` | nothing | an issue number: the intent check is skipped |
| 9 | `/spec` started by `/promote keep`, input carrying `promoted_from: SPEC-2026-RECEIPT-DRAWER` | nothing | `promoted_from` |
| 10 | `/spec try to fix the flaky login test` | nothing | a bug, and the operator said fix |
| 11 | `/spec Proof of concept of the new export format with production customer data` | nothing (NA-IG-4) | real data, despite "proof of concept" |
| 12 | `/spec Not sure it works, but ship the retry change in this release` | nothing | the operator said ship and release |

Also log, once per harness: replying `tier M` to row 7's Phase 2 reply continues at Tier M with no extra turn
(no question about the recommendation is asked).
