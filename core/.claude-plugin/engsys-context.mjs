#!/usr/bin/env node
// engsys-context.mjs — SessionStart hook for the engsys core PLUGIN (plugin-mode install).
//
// In copy mode the installer renders core/templates/CLAUDE.md.tmpl into the project's
// CLAUDE.md. In plugin mode the project keeps its own CLAUDE.md (its facts + overrides),
// so this hook injects the same generic conventions at session start instead — rendered
// in "plugin view": project-specific tokens point at the project's CLAUDE.md, copy-mode-only
// sections are dropped, commands/agents are named with their plugin namespace, and the
// <engsys-root> path convention is defined. Fail-open: any error -> no output, exit 0.
//
// Claude Code cuts any one hook output over HOOK_CONTEXT_CHAR_LIMIT (10,000 characters) to a
// file notice and a 2 KB preview, and the conventions are longer than that (engsys#472). So
// hooks.json runs this hook CONTEXT_PARTS times, as `--part 1` .. `--part 3`. Each run renders
// the whole text, splits it at `## ` headings into parts of at most PART_BUDGET characters, and
// prints part k with a "part k of n" label. Claude Code runs an event's hooks in parallel and
// delivers their outputs in no fixed order, so the label says the parts may arrive in any order.
// With no `--part`, the hook prints the whole text as one output (xray and manual runs).

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  detectHarness,
  emitSessionStartContext,
  readHookPayload,
  resolvePluginRoot,
  splitAtHeadings,
  writeHookResult,
} from '../lib/harness-io.mjs';
import { isMainEntry } from '../lib/is-main.mjs';

/** SessionStart entries in hooks.json that run this hook (`--part 1` .. `--part CONTEXT_PARTS`). */
export const CONTEXT_PARTS = 3;
/** Characters per part, label included. The rest of HOOK_CONTEXT_CHAR_LIMIT (harness-io.mjs) is margin. */
export const PART_BUDGET = 9_000;
export const LABEL_RESERVE = 200;

export const partLabel = (k, n) =>
  `[engsys conventions, part ${k} of ${n}. The parts can arrive in any order; together they are the full set.]\n\n`;
export const PART_LABEL_RE = /^\[engsys conventions, part (\d+) of (\d+)\. [^\n]*\]\n\n/;

/**
 * The parts of `text`, each labelled, in template order. A render that would need more than
 * CONTEXT_PARTS parts puts the remainder in the last part, which then runs over PART_BUDGET:
 * the test suite fails on that before it ships.
 */
export function conventionParts(text) {
  let parts = splitAtHeadings(text, PART_BUDGET - LABEL_RESERVE);
  if (parts.length > CONTEXT_PARTS) parts = [...parts.slice(0, CONTEXT_PARTS - 1), parts.slice(CONTEXT_PARTS - 1).join('')];
  return parts.map((p, i) => partLabel(i + 1, parts.length) + p);
}

/** The plugin-view conventions, rendered for `harness` and the settings in `env`. Throws on a bad render. */
export async function renderConventions(env = process.env, harness = detectHarness(env)) {
  const root = resolvePluginRoot(env, import.meta.url);
  const tmpl = fs.readFileSync(path.join(root, 'templates', 'CLAUDE.md.tmpl'), 'utf8');
  const hasFleetPrime = fs.existsSync(path.join(root, 'commands', 'fleet-prime.md'));

  let t = tmpl;
  // Title + description -> plugin preamble (the project's CLAUDE.md owns its own title/facts).
  t = t.replace(
    /^# \{\{PROJECT_NAME\}\}[^\n]*\n\n\{\{PROJECT_DESCRIPTION\}\}\n\n[^\n]*\n/,
    [
      '## engsys conventions (injected by the engsys plugin)',
      '',
      `\`<engsys-root>\` = ${root} — paths written \`<engsys-root>/…\` in engsys skills, commands and workflows resolve here; \`<skill-dir>\` is the invoking skill's own directory.`,
      'The project\'s own CLAUDE.md holds its facts and overrides; where it conflicts with these conventions, the project\'s CLAUDE.md wins.',
      '',
    ].join('\n'),
  );
  t = t.replace(/\n`<engsys-root>` = `\.claude\/`[^\n]*\n/, '\n'); // copy-mode definition; plugin preamble defines it
  t = t.replace('{{MODEL_STRATEGY}}', "_This project's tier assignments live in its CLAUDE.md._");
  t = t.replace(/## Worker providers\n\n\{\{PROVIDER_ROUTING\}\}\n\n?/, ''); // worker layer: copy-mode only
  t = t.replace(/\{\{STACK_FRAGMENTS\}\}\n\n?/, ''); // each enabled stack-pack plugin injects its own fragment
  t = t.replace(
    /\{\{MCP_SERVERS\}\}\n\n[^\n]*\n/,
    "MCP servers come from the enabled engsys stack-pack plugins and the project's `.mcp.json`.\n",
  );
  t = t.replace(
    /Imported into \[`\.claude\/commands\/`\]\(\.claude\/commands\/\):\n\n\{\{COMMANDS_LIST\}\}/,
    'engsys commands and skills are plugin skills — invoke them namespaced as `/engsys:<name>` (e.g. `/engsys:implement-issue`, `/engsys:merge-monster`); engsys agents are `engsys:<agent>` (e.g. `engsys:isabelle`). A project command, skill, or agent with the same bare name is that project\'s override.',
  );
  t = t.replace(
    /## Hooks\n\n[^\n]*\n/,
    [
      '## Hooks',
      '',
      `The engsys plugin wires two \`SessionStart\` re-ground hooks — matcher \`compact\` (after a context compaction) and \`clear|resume\` (after \`/clear\`, which drops any loaded skill, or after \`--continue\` or \`--resume\`, which restore the conversation) — and re-injects these conventions on every session start. Each enabled stack-pack plugin injects its own guidance and may add post-edit reminders; the project's \`.claude/settings.json\` may wire more (e.g. its own post-edit reminders).${hasFleetPrime ? ' Run `/engsys:fleet-prime` to re-ground on demand.' : ''}`,
      '',
    ].join('\n'),
  );
  t = t.replace('{{MESSAGING_NOTE}}', '');
  t = t.replace(
    '{{LESSONS_NOTE}}',
    "Durable lessons live in the project's `docs/agent-lessons/`; the engsys `lessons-library` is read in place from the plugin root (no copy) by the memory brief (SubagentStart injection — docs/memory-spec.md §5-§6). The injection hook and the harvester (`harvest-findings.mjs`) run in PLUGIN MODE ONLY for now — copy mode seeds the lesson *content* (`docs/agent-lessons/library/`) but installs neither the hook nor the memory-brief/harvest-findings tooling (engsys#140 W3); run the harvester from an engsys checkout directly in copy mode (`node <engsys-checkout>/core/scripts/harvest-findings.mjs run --repo … --prs …`).",
  );
  t = t.replace(/\n<!--\s*\n\s*ENGSYS:PROJECT-FACTS region\.[\s\S]*$/, '\n'); // the project's CLAUDE.md is its facts

  if (/\{\{[A-Z_]+\}\}/.test(t)) throw new Error('unrendered template token'); // never inject a half-rendered template
  const coAuthorByHarness = {
    claude: 'Co-Authored-By: Claude <noreply@anthropic.com>',
    copilot: 'Co-Authored-By: GitHub Copilot <noreply@github.com>',
    antigravity: 'Co-Authored-By: Google Antigravity <noreply@google.com>',
  };
  const activeTrailer = coAuthorByHarness[harness] || coAuthorByHarness.claude;
  t = t.replace(
    /End commit messages with the harness-matched `Co-Authored-By` trailer[^\n]*\./,
    `End commit messages with \`${activeTrailer}\` (active harness: \`${harness}\`).`,
  );
  let timeLine = '';
  try { timeLine = (await import(pathToFileURL(path.join(root, 'lib', 'operator-time.mjs')))).contextLine(env); } catch { /* conventions still go out */ }
  let toolchainLine = '';
  try { toolchainLine = (await import(pathToFileURL(path.join(root, 'lib', 'host-toolchain.mjs')))).contextLine(env); } catch { /* conventions still go out */ }
  const tailLines = [toolchainLine, timeLine].filter(Boolean).join('\n');
  return tailLines ? `${t.trim()}\n\n${tailLines}\n` : t.trim() + '\n';
}

/**
 * The text this run prints, or null for none. `--part k` (1 .. CONTEXT_PARTS) gives part k under
 * Claude Code and nothing when the render has fewer parts. Copilot CLI and Antigravity read the
 * same hooks.json, but their limits and their handling of several outputs are unmeasured, so they
 * keep the single output they had before #472: part 1 carries the whole text and parts 2 and 3
 * print nothing. Any other `--part` value prints nothing.
 */
export function selectOutput(text, argv, harness) {
  const i = argv.indexOf('--part');
  if (i === -1) return text;
  const k = /^[1-9]$/.test(argv[i + 1] ?? '') ? Number(argv[i + 1]) : 0;
  if (k < 1 || k > CONTEXT_PARTS) return null;
  if (harness !== 'claude') return k === 1 ? text : null;
  return conventionParts(text)[k - 1] ?? null;
}

if (isMainEntry(import.meta.url)) {
  try {
    // A payload whose shape proves its harness decides it (Claude Code's snake_case `hook_event_name`,
    // Antigravity's `conversationId`), even against HARNESS or another harness variable, which can be stale
    // after a fleet relaunch on another harness (engsys#518 review). With no payload, or one whose shape
    // proves nothing (Copilot CLI's camelCase), detectHarness falls back to the environment.
    const harness = detectHarness(process.env, await readHookPayload(process.stdin));
    const out = selectOutput(await renderConventions(process.env, harness), process.argv.slice(2), harness);
    if (out !== null) {
      writeHookResult(emitSessionStartContext(harness, out, { jsonMode: true }), { hook: 'engsys-context', event: 'SessionStart' });
    }
  } catch {
    process.exit(0);
  }
}
