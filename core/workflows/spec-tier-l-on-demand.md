# Tier L design loop, `on-demand` mode

Use this file when `/spec` runs a Tier L spec in `on-demand` mode: the spec's frontmatter has `tier_l_mode: on-demand`, from the operator's Phase 2 reply (`tier L on-demand`) or from `spec.tier_l_mode` in `engsys.config.yaml`. Everything outside Phase 4 of [spec-workflow.md](spec-workflow.md) applies unchanged. This file replaces Phase 4's steps 4A, 4B, 4D, 4E and 4F, and keeps 4C (Nyx) and 4G (Jody).

Modes: `fixed`, `on-demand`. Panel: `Leith`, `Melvin`, `Nyx`, `Gary`, `Marcelo`, `Jody`; `Otto` on `TW-5`, `Aaron` on `TW-6`.

## One author, the panel's guidance

One spec author writes the whole draft: the session running `/spec`, on Opus 5.5. In `fixed` mode each persona subagent re-reads the whole draft and hands back a summary of its part; here the author keeps the draft in one context and reads a persona's guidance file in `<engsys-root>/agents/` when it reaches that part of the spec. Each section meets the bar its `fixed` step in spec-workflow.md sets.

| Part of the spec | Guidance | `fixed` step it replaces |
| :--- | :--- | :--- |
| Scope, `Non-Goals`, `Product and UX Specification` | `leith.md` | 4A |
| `Architecture Specification` | `melvin.md` | 4B |
| UX walkthrough, user-facing acceptance criteria | `gary.md` | 4D |
| `Testing Strategy` | `marcelo.md` | 4F |
| `AI / LLM / Agentic Pipeline Specification`, only when `TW-5` fires | `otto.md` | none (Otto joins on `TW-5` in both modes) |
| `Infrastructure and Rollout Specification`, only when `TW-6` fires | `aaron.md` | none (Aaron joins on `TW-6` in both modes) |

## When a persona subagent pays

The author may start a panel persona as a subagent when an independent view is worth the cost: a design choice the author cannot check itself, such as a trade-off it proposed and would otherwise grade on its own. Work the author can check from the draft it holds stays with the author. A persona subagent gets the spawn-prompt MUSTs from spec-workflow.md Phase 4 (write the section to `tmp/<agent>-<topic>.md`, reply with the path and a short summary, run no long commands), and the Phase 8 report names it and what it changed.

## Steps

1. Write every section except `Testing Strategy`, using the guidance above.
2. Run 4C: Nyx reviews the full draft as a separate subagent, as in `fixed` mode. Resolve its required changes in the draft, and keep unresolved disagreements in `Open Questions` with a recommended decision. Do not write the testing strategy while a security-required change is unresolved, or, if the author started a Gary subagent, while one of its severity 3-4 findings is unresolved (the 4E rule).
3. Write `Testing Strategy` with `marcelo.md`.
4. Run 4G: Jody plans the phases, creates the board and files the issues, as in `fixed` mode.
5. Continue with Phase 5 of spec-workflow.md. The Phase 6 sanity check runs with a fresh subagent, as in `fixed` mode.

Both modes keep three things: Nyx as a separate subagent (4C), Jody's board and issue filing as its own step (4G), and the Phase 6 sanity check.

## Checklist

```text
[ ] Frontmatter has tier: L and tier_l_mode: on-demand
[ ] One author wrote every section with the matching guidance file; Otto's and Aaron's only on their tripwires
[ ] Nyx reviewed the draft as a separate subagent; required changes resolved before Testing Strategy
[ ] Any persona subagent the author started is named in the Phase 8 report, with what it changed
[ ] Jody filed the board and issues (4G); the Phase 6 sanity check ran
```
