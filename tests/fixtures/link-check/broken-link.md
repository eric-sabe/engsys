# Link-check fixture (CT-IG-14 control)

Read only by the CT-IG-14 control in `tests/personas-and-skills.test.mjs`. It holds exactly one
broken link; every other reference below resolves or is skipped by a stated rule.

Resolves: [the README](../../../README.md), [a README heading](../../../README.md#repository-layout),
`<engsys-root>/lib/spec-slice.mjs`, `<engsys-root>/skills/merge-monster/scripts/mm-agent-{reg,watch}.sh`.

Skipped: [a URL](https://example.com/missing.md), [an anchor](#link-check-fixture),
`<engsys-root>/agents/<name>.md`.

Broken: [the one broken link](../../../core/workflows/no-such-workflow.md).
