#!/usr/bin/env node
// explore-relay.mjs — PostToolUse hook (matcher Bash) that shows the operator explore-start's K1 line, and a spike's
// one-time effort line, as a systemMessage (#491).
//
// In the W5 and W6 walkthroughs, and in five headless /spike starts against four wordings of a relay request, sessions
// ran explore-start.mjs, read K1 in its output and went on to their next tool call without putting K1 in any reply.
// A systemMessage reaches the operator with no model step (NA-IG-6: scripts do the bookkeeping). Headless stream-json
// carries it as {"type":"system","subtype":"informational","content":"PostToolUse:Bash says: ..."}.
//
// It fires only for a Bash call whose command runs explore-start.mjs and whose stdout ends in the `started` line a
// start prints on exit 0 (or the `resumed` line of the --resume that finishes a K5 start, which prints K1 too). It
// never echoes tool output: it parses the K1 line and the last line with exact patterns, checks each field's charset
// (kind, slug, branch, worktree, timebox) and that K1 agrees with the last line, then prints K1 rebuilt from those
// fields. The effort line is printed only as this file's own constant, and only when the script printed it, for a
// spike, right before K1. Anything else, or any error, prints nothing and exits 0 (fail open: this hook only reports).
//
// Zero dependencies beyond node: and core/lib/is-main.mjs.

import { isMainEntry } from '../lib/is-main.mjs';

const SLUG = '[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?';
const SLUG_RE = new RegExp(`^${SLUG}$`);
const BRANCH_RE = /^(spike|proto)\/([a-z0-9][a-z0-9-]*\/)?[a-z0-9][a-z0-9-]*$/;
const TIMEBOX_RE = /^\d+(m|h|d)$/;
// An absolute path in the charset explore-start's worktrees use (`../worktrees/<spike|proto>-<slug>` of a checkout).
const WORKTREE_RE = /^\/[A-Za-z0-9._@+~\/-]{1,400}$/;
const KINDS = Object.freeze({ spike: { prefix: 'spike', cmd: 'spike' }, prototype: { prefix: 'proto', cmd: 'prototype' } });

/** explore-start.mjs EFFORT_LINE: the explore-relay test pins the two together. */
export const EFFORT_LINE = 'A spike rarely needs high reasoning effort: you may lower it for this session now.';

/** K1 (Product § 9), as explore-start.mjs k1() builds it; the explore-relay test pins the two together. */
export function k1(kind, slug, worktree, branch, timebox) {
  return `Started ${kind} ${slug} in ${worktree} on ${branch}. Timebox ${timebox}. Resume with /${KINDS[kind].cmd} ${slug}.`;
}

const K1_RE = /^Started (spike|prototype) (\S+) in (\S+) on (\S+)\. Timebox (\S+)\. Resume with \/(spike|prototype) (\S+)\.$/;
const LAST_RE = /^(started|resumed) ((?:[a-z]+=\S+ ?)+)$/;

/** key=value fields of a `started` or `resumed` line, or null. */
function fieldsOf(line) {
  const m = LAST_RE.exec(line);
  if (!m) return null;
  const f = {};
  for (const kv of m[2].trim().split(' ')) {
    const at = kv.indexOf('=');
    const k = kv.slice(0, at);
    if (k in f) return null;
    f[k] = kv.slice(at + 1);
  }
  return f;
}

/** True when `command` runs explore-start.mjs (a path ending in scripts/explore-start.mjs, as a word). */
export function runsExploreStart(command) {
  return /(^|[\s"'\/])explore-start\.mjs(?=$|[\s"';&|])/.test(String(command ?? ''));
}

/**
 * The systemMessage for one PostToolUse payload, or null. `input` is the hook's parsed stdin: tool_name, tool_input
 * (command) and tool_response (stdout).
 */
export function relayMessage(input) {
  if (input?.tool_name !== 'Bash' || !runsExploreStart(input?.tool_input?.command)) return null;
  const resp = input.tool_response;
  const stdout = typeof resp === 'string' ? resp : resp?.stdout;
  if (typeof stdout !== 'string' || stdout.length > 200000) return null;
  // A session often appends `; echo "exit=$?"`: allow that one trailing line, and only with 0.
  let lines = stdout.split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => l.length > 0);
  if (/^exit=\d+$/.test(lines.at(-1) ?? '')) {
    if (lines.at(-1) !== 'exit=0') return null;
    lines = lines.slice(0, -1);
  }
  const at = lines.findLastIndex((l) => LAST_RE.test(l));
  if (at < 1 || at !== lines.length - 1) return null;
  const f = fieldsOf(lines[at]);
  const m = K1_RE.exec(lines[at - 1]);
  if (!f || !m) return null;
  const [, kind, slug, worktree, branch, timebox, cmd, slug2] = m;
  const k = KINDS[kind];
  const ok = SLUG_RE.test(slug) && slug2 === slug && cmd === k.cmd && BRANCH_RE.test(branch) && branch.startsWith(`${k.prefix}/`)
    && branch.endsWith(`/${slug}`) && WORKTREE_RE.test(worktree) && !worktree.split('/').includes('..') && TIMEBOX_RE.test(timebox)
    && f.kind === kind && f.slug === slug && f.branch === branch && f.worktree === worktree && (f.timebox === undefined || f.timebox === timebox);
  if (!ok) return null;
  const out = [];
  if (kind === 'spike' && lines[at - 2] === EFFORT_LINE) out.push(EFFORT_LINE);
  out.push(k1(kind, slug, worktree, branch, timebox));
  return out.join('\n');
}

async function main() {
  let raw = '';
  for await (const c of process.stdin) {
    raw += c;
    if (raw.length > 2_000_000) return;
  }
  let input;
  try { input = JSON.parse(raw); } catch { return; }
  const message = relayMessage(input);
  if (message) process.stdout.write(`${JSON.stringify({ systemMessage: message })}\n`);
}

if (isMainEntry(import.meta.url)) {
  main().catch(() => {}).finally(() => { process.exitCode = 0; });
}
