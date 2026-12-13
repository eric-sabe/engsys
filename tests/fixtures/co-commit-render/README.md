# co-commit-render: GitHub's renderings of test PR bodies (#422)

The co-commit check reads a `### Co-commit justification` section from GitHub's rendering of the PR body, not from
its markdown. The merge gate passes the PR's `body_html`. The start gate renders the body file through the endpoint
below. Tests run offline, so every body a test passes was rendered once and kept here.

- `renders.json`: `{ "renders": { "<markdown body>": "<GitHub's HTML>" } }`. `contract-check.test.mjs`,
  `start-gate.test.mjs` (through `tests/fixtures/start-gate/gh-stub.mjs`) and `mm-preflight.test.sh` look each body
  up here.
- `probes.json`: one row per body from the PR #407 reviews (`source: "review"`, probe through probe8), from the #407
  round tests (`"round"`), and the honest and near-miss forms added for #422. Each row pins the paths GitHub's
  rendering names (`paths`). A row whose markdown-rule result differed carries that result as `before422`. Rows
  named `r427-*` come from the PR #427 review, `r427b-*` from its re-review (one bidi row per control character),
  `r427c-*` from the second re-review (controls in drawn markup, right-to-left letters), and `r427d-*` from the
  third (scan scope: attributes, comments GitHub drops, an outer list or quote). A row whose result changed when the
  reader moved to an allowlist of visible elements (#427 review) carries the earlier result as `before427`.
- `record.mjs`: renders bodies that have no rendering yet and merges them into `renders.json`.

## Recording

Each rendering came from this call, the same one `start-gate.mjs` makes:

```
gh api -X POST markdown --input -     # stdin: {"text": <body>, "mode": "gfm", "context": "eric-sabe/engsys"}
```

To add bodies, run the tests with `CO_COMMIT_RENDER_MISSES` set. Each body that has no rendering is written to that
file, one JSON string per line. Then record them:

```
CO_COMMIT_RENDER_MISSES=/tmp/misses.jsonl node --test core/lib/contract-check.test.mjs
node tests/fixtures/co-commit-render/record.mjs /tmp/misses.jsonl
```

Repeat until no body is missing; a test that fails early stops before it asks for its later bodies. Record synthetic
bodies only, never the text of a real PR.
