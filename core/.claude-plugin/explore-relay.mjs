#!/usr/bin/env node
// explore-relay.mjs — PostToolUse hook (matcher Bash) that shows the operator explore-start's K1 line, and a spike's
// one-time effort line, as a systemMessage (#491); and the P1 or P1b block promote-report.mjs prints at /promote keep.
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
// promote-report.mjs is handled the same way: the whole of its stdout must be the P1 or P1b block, each line parsed with
// an exact pattern (slug, the six tripwire rows, the verdict agreeing with the rows, PR number, branch, 12-hex sha,
// date), and the block printed is rebuilt from those fields. In a headless rerun of W6 step 11 the session went into
// /spec with no P1, as in the walkthrough.
//
// Only a real invocation counts (#508 security re-review): `node <path>/explore-start.mjs ...` or
// `node <path>/promote-report.mjs ...`, optionally after one `cd <dir> &&` or `cd <dir>;` (sessions write both: 2 of
// 8 recorded starts used the `;` form), with no later `;`, `&&`, `|`, `#`, backtick,
// `$(` or newline except one trailing `; echo "exit=$?"`. A command that only mentions the name (a comment, a git log
// path, `--help; cat notes.txt`) relays nothing. Then the facts are checked on disk: the spec file the block names
// exists (not a symlink) in the worktree or `--repo-root`, and its frontmatter names the same branch (and, for P1, the
// same final_sha). A matched command cannot vouch for a spike or prototype that does not exist.
//
// Imports: node:fs, node:path, core/lib/is-main.mjs and core/lib/harness-io.mjs (readHookPayload).

import fs from 'node:fs';
import path from 'node:path';
import { readHookPayload } from '../lib/harness-io.mjs';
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

/**
 * The parts of a real invocation of `<name>.mjs`: { cd, args } (`cd` the optional leading directory, `args` the
 * argument text after the script), or null. See the header for what counts.
 */
export function invocation(command, name) {
  const c = String(command ?? '');
  // No substitution of any kind: `$(`, `<(`, `>(` and subshells all need a `(`.
  if (c.length > 4000 || /[\n\r`(]/.test(c)) return null;
  const m = new RegExp(`^\\s*(?:cd\\s+("?)([^\\s";&|#]+)\\1\\s*(?:&&|;)\\s*)?node\\s+("?)[^\\s"]*\\/${name}\\.mjs\\3(?=\\s|$)(.*)$`).exec(c);
  if (!m) return null;
  const args = m[4].replace(/\s*;\s*echo\s+"?exit=\$\?"?\s*$/, '');
  // `&` only inside a redirection (`2>&1`, `>&2`): a lone `&` backgrounds the script and runs what follows.
  if (/[;|#&]/.test(args.replace(/\d*>&\d+/g, ''))) return null;
  return { cd: m[2] ?? null, args };
}

/** True when `command` is a real invocation of explore-start.mjs. */
export function runsExploreStart(command) {
  return invocation(command, 'explore-start') !== null;
}

/** The frontmatter `key: value` of a regular (not symlinked) spec file, or null; reads at most 256 KB. */
function specFrontmatter(file) {
  let fd;
  try {
    // O_NOFOLLOW refuses a symlink, O_NONBLOCK keeps a FIFO swapped in from hanging the open, fstat checks what was opened.
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 262144) return null;
    const text = fs.readFileSync(fd, 'utf8');
    const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
    if (!fm) return null;
    const out = {};
    for (const line of fm[1].split(/\r?\n/)) {
      const kv = /^([a-z_]+):\s*(.*?)\s*$/.exec(line);
      if (kv && !(kv[1] in out)) out[kv[1]] = kv[2];
    }
    return out;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ }
  }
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
  // The facts on disk: the worktree holds the spec, and it names this branch.
  if (specFrontmatter(path.join(worktree, 'docs', 'specs', `${slug}.md`))?.branch !== branch) return null;
  const out = [];
  if (kind === 'spike' && lines[at - 2] === EFFORT_LINE) out.push(EFFORT_LINE);
  out.push(k1(kind, slug, worktree, branch, timebox));
  return out.join('\n');
}

const TRIPWIRES = ['TW-1', 'TW-2', 'TW-3', 'TW-4', 'TW-5', 'TW-6'];

/** promote-report.mjs formatP1, rebuilt here; the explore-relay test pins the two together. */
export function formatP1(r) {
  const rows = TRIPWIRES.map((tw) => `| ${tw} | ${r.fired.includes(tw) ? 'fires' : 'does not fire'} |`);
  const verdict = r.path === 'harden' ? 'Harden in place (0 tripwires)' : `Rebuild (${r.fired.length} tripwires fire)`;
  const code = r.deletable
    ? `Spike spec #${r.pr} is merged. Code: ${r.branch} @ ${r.sha.slice(0, 12)}, deletable after ${r.deletable}.`
    : `Brief PR #${r.pr}. Code: ${r.branch} @ ${r.sha.slice(0, 12)}, kept until the product spec ships.`;
  const next = r.deletable ? 'Next: Starting /spec...' : `Next: merge #${r.pr}. Starting /spec...`;
  return [`Promoted ${r.slug}.`, '| Tripwire | Status |', '| --- | --- |', ...rows, verdict, code, next].join('\n');
}

/** True when `command` is a real invocation of promote-report.mjs. */
export function runsPromoteReport(command) {
  return invocation(command, 'promote-report') !== null;
}

/** The P1 or P1b block rebuilt from promote-report.mjs's stdout, or null unless every line parses and agrees. */
export function promoteMessage(input) {
  const call = input?.tool_name === 'Bash' ? invocation(input?.tool_input?.command, 'promote-report') : null;
  if (!call) return null;
  const resp = input.tool_response;
  const stdout = typeof resp === 'string' ? resp : resp?.stdout;
  if (typeof stdout !== 'string' || stdout.length > 20000) return null;
  let lines = stdout.split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => l.length > 0);
  if (/^exit=\d+$/.test(lines.at(-1) ?? '')) {
    if (lines.at(-1) !== 'exit=0') return null;
    lines = lines.slice(0, -1);
  }
  if (lines.length !== 12) return null;
  const slug = /^Promoted (\S+)\.$/.exec(lines[0])?.[1];
  if (!slug || !SLUG_RE.test(slug) || lines[1] !== '| Tripwire | Status |' || lines[2] !== '| --- | --- |') return null;
  const fired = [];
  for (let i = 0; i < 6; i++) {
    const m = /^\| (TW-[1-6]) \| (fires|does not fire) \|$/.exec(lines[3 + i]);
    if (!m || m[1] !== TRIPWIRES[i]) return null;
    if (m[2] === 'fires') fired.push(m[1]);
  }
  const route = lines[9] === 'Harden in place (0 tripwires)' ? 'harden' : 'rebuild';
  if ((route === 'harden') !== (fired.length === 0)) return null; // harden only with none firing, rebuild only with some
  const p1 = /^Brief PR #([1-9]\d{0,8})\. Code: (\S+) @ ([0-9a-f]{12}), kept until the product spec ships\.$/.exec(lines[10]);
  const p1b = /^Spike spec #([1-9]\d{0,8}) is merged\. Code: (\S+) @ ([0-9a-f]{12}), deletable after (\d{4}-\d{2}-\d{2})\.$/.exec(lines[10]);
  const m = p1 ?? p1b;
  if (!m) return null;
  const [, pr, branch, sha, deletable = null] = m;
  if (!BRANCH_RE.test(branch) || !branch.endsWith(`/${slug}`) || !branch.startsWith(p1b ? 'spike/' : 'proto/')) return null;
  const rebuilt = formatP1({ slug, fired, path: route, pr, branch, sha, deletable });
  if (rebuilt !== lines.join('\n')) return null;
  // The command's own arguments must say what the block says: a block printed by something else cannot match them.
  const arg = (flag) => new RegExp(`(?:^|\\s)--${flag}(?:\\s+|=)(\\S+)(?=\\s|$)`).exec(call.args)?.[1];
  const argFired = arg('fired') === 'none' ? [] : String(arg('fired') ?? '').split(',');
  if (arg('pr') !== pr || arg('path') !== route || [...argFired].sort().join(',') !== [...fired].sort().join(',')) return null;
  // The facts on disk: --repo-root (against the `cd` directory and the session's cwd) holds the concluded spec, with
  // this branch and a final_sha this block's sha begins.
  const root = /(?:^|\s)--repo-root(?:\s+|=)("?)([^\s"]+)\1(?=\s|$)/.exec(call.args)?.[2];
  if (!root) return null;
  const base = path.resolve(typeof input.cwd === 'string' ? input.cwd : process.cwd(), call.cd ?? '.');
  const fm = specFrontmatter(path.join(path.resolve(base, root), 'docs', 'specs', `${slug}.md`));
  if (!fm || fm.branch !== branch || fm.status !== 'concluded' || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(fm.final_sha ?? '') || !fm.final_sha.startsWith(sha)) return null;
  return rebuilt;
}

async function main() {
  const input = await readHookPayload(process.stdin, { timeoutMs: 3000, maxBytes: 2_000_000 });
  if (!input) return;
  const message = relayMessage(input) ?? promoteMessage(input);
  if (message) process.stdout.write(`${JSON.stringify({ systemMessage: message })}\n`);
}

if (isMainEntry(import.meta.url)) {
  main().catch(() => {}).finally(() => { process.exitCode = 0; });
}
