#!/usr/bin/env node
// explore-checkpoint.mjs — the one checkpoint of a spike or prototype: commit, check, push, timebox (NA-IG-4, NA-IG-6,
// NA-IG-8).
//
// Zero-dependency ESM, Node >= 20. Design: docs/specs/intent-gradient-universal-specs.md, Architecture § 4 (the
// explore-checkpoint row), § 5 ("Control paths", "Credential files"), Product § 5 step 3 and "Timebox expiry".
//
//   node explore-checkpoint.mjs <slug> [-m <message>]
//
// Uncommitted exploration work is not recoverable and does not count as evidence, so a checkpoint commits and pushes
// often. But a pushed workflow or hook runs with the repository's secrets, and a pushed credential file is exposed at
// once. So, in this order:
//   1. finds the contained worktree from the slug: the one worktree on spike/<slug> or proto/<slug> (spike/<fleet>/<slug>
//      with FLEET_ID), whose spec docs/specs/<slug>.md names that branch;
//   2. stages everything in the worktree (`git add -A`). For a prototype (never a spike) it then regenerates the brief's
//      shortcut ledger with proto-ledger.mjs, in-process, against a candidate commit of exactly that staged work (its
//      tree on the current tip; no ref names it and it is never pushed): a near-miss or a bad brief stops the checkpoint
//      here, before anything is committed (exit 5), and otherwise the regenerated brief is staged too. When `git add -A`
//      staged work (the ledger's own rewrite does not count), the spec's `## Log` must hold a line that the branch's last
//      commit lacks: `## Log` and `## Next step` are
//      the resume point, so a checkpoint that records no line loses the history a resumed session needs (#495). With no
//      new line it exits 7 before committing, the work still staged. Then it commits (the project's commit hooks included),
//      unless nothing changed;
//   3. checks the tree difference between the merge base with origin's default branch (read live with `git ls-remote
//      --symref origin HEAD`, never a local ref) and the new tip: no control path added, changed or deleted, no
//      credential file added or changed (.env.example and id_*.pub are allowed; the repository's core.hooksPath counts
//      as a control path too, when it names a directory inside the worktree), and no symlink added or changed whose
//      target is absolute or resolves outside the worktree. On a failure it exits 6 naming the paths and leaves the
//      commit local: restore or remove them and re-run. The tip then passes, and step 4 folds away the refused commit;
//   4. checks every unpushed commit the same way: history is pushed, not only the tip. When the tip is clean but an
//      unpushed commit held a refused path, the unpushed commits are folded into one (same tree) before the push, so
//      that path never reaches origin in any commit; a prototype's ledger is regenerated on the folded history first,
//      so it never names a commit that was folded away;
//   5. pushes the tip to the branch (fast-forward only, the project's pre-push hook included);
//   6. runs `spec-slice.mjs --timebox` on the worktree's spec and passes its output and exit code through (3 on overrun,
//      with T1 or T2).
//
// Exit codes: 0 pushed, within the timebox; 3 pushed, timebox reached (spec-slice's code); 1 refused before anything was
// committed; 2 usage; 4 a git failure; 5 the prototype ledger refused (proto-ledger.mjs exit 2: a near-miss marker or not
// exactly one begin and end line), nothing committed; 6 the control-path, credential or symlink check failed (the commit
// stays local); 7 the spec's `## Log` gained no line since the branch's last commit, nothing committed. 7 is an exit, never
// a warning: the session already stops on each exit code the workflow lists, and a warning is one more line to skip. Exits 1, 4 and 5 that report fold_ledger_failed come after step 1's local commit: nothing was pushed, and the
// branch is back on that commit.
//
// NA-IG-10: every git spawn is execFile with an argument array and scrubbedGitEnv() (explore-start.mjs runGit).

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_BRANCH_RE } from '../lib/contract-check.mjs';
import { isMainEntry } from '../lib/is-main.mjs';
import { FENCE_RE, SLUG_RE, main as specSlice, parseSpecFrontmatter } from '../lib/spec-slice.mjs';
import { isControlPath, isCredentialFile } from '../lib/tripwire-paths.mjs';
import { KINDS, configuredHooksDir, isEnvName, outwardSymlinks, pushError, runGit, worktreeFor } from './explore-start.mjs';
import { FLEET_ID_RE, readSpecFile } from './land-spec.mjs';

export const EXIT = Object.freeze({ OK: 0, REFUSED: 1, USAGE: 2, TIMEBOX: 3, FAILED: 4, LEDGER: 5, CHECK_FAILED: 6, LOG_UNCHANGED: 7 });
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_MESSAGE = 200;

const USAGE = `usage:
  explore-checkpoint.mjs <slug> [-m <message>]
      Run in (or beside) the contained worktree of spike/<slug> or proto/<slug>. Commits everything in it, checks the
      branch's tree against its merge base with origin's default branch (no control path, no credential file, no symlink
      leaving the worktree), pushes, then prints the timebox (spec-slice.mjs --timebox). The default message is
      "<spike|proto>(<slug>): checkpoint".
      For a prototype it first regenerates the brief's shortcut ledger (proto-ledger.mjs) into the same commit.
  explore-checkpoint.mjs --help

exit codes: 0 pushed; 3 pushed and the timebox is reached (T1 or T2 printed); 1 refused, nothing committed;
2 usage; 4 a git failure; 5 the prototype ledger refused (a near-miss marker), nothing committed; 6 a control path,
credential file or outward symlink: the commit stays local, nothing is pushed; 7 the spec's ## Log has no line the
branch's last commit lacks: nothing committed, the work stays staged.
`;

const oneLine = (s, n = 300) => String(s ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, n);

class CheckpointError extends Error {
  constructor(code, token, detail = '') {
    super(`${token}: ${detail}`);
    this.exitCode = code;
    this.token = token;
    this.detail = detail;
  }
}
const refuse = (token, detail) => new CheckpointError(EXIT.REFUSED, token, detail);
const failed = (token, detail) => new CheckpointError(EXIT.FAILED, token, detail);

/**
 * origin's default branch and its tip, read live from the remote (`git ls-remote --symref origin HEAD`): never a local
 * remote-tracking ref, which a session could move. → { def, tip }. Shared with proto-ledger.mjs.
 */
export async function originHead(cwd, env) {
  const r = await runGit(['ls-remote', '--symref', 'origin', 'HEAD'], { cwd, env });
  if (r.code !== 0) throw failed('ls_remote_failed', `git ls-remote --symref origin HEAD: ${oneLine(r.stderr)}`);
  const sym = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(r.stdout);
  const sha = /^([0-9a-f]{40}|[0-9a-f]{64})\tHEAD$/m.exec(r.stdout);
  const def = sym?.[1];
  if (!def || !DEFAULT_BRANCH_RE.test(def) || /^(spike|proto|spec)\//i.test(def) || !sha) {
    throw failed('no_default_branch', `origin does not name a usable default branch (ls-remote --symref origin HEAD gave ${JSON.stringify(oneLine(r.stdout, 120))})`);
  }
  return { def, tip: sha[1] };
}

/** Make sure `sha` is here: fetch it by SHA from origin when it is not (never a ref, never tags). */
export async function ensureCommit(cwd, env, sha, what) {
  const have = await runGit(['cat-file', '-e', `${sha}^{commit}`], { cwd, env });
  if (have.code === 0) return;
  const r = await runGit(['fetch', '--no-tags', '--no-write-fetch-head', '--quiet', 'origin', sha], { cwd, env });
  if (r.code !== 0) throw failed('fetch_failed', `fetching ${what} (${sha.slice(0, 12)}): ${oneLine(r.stderr)}`);
}

/**
 * The changes between `tip` and its merge base(s) with `base`, as trees, no renames: [{ status, path, mode }] (A, M, D,
 * T; `mode` is the mode at `tip`, 000000 for a deletion). Submodule changes are never ignored, whatever the config says.
 * Throws when there is no merge base: a branch with no common history is never judged clean.
 */
export async function changesSinceMergeBase(cwd, env, base, tip) {
  const mb = await runGit(['merge-base', '--all', base, tip], { cwd, env });
  const bases = mb.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  if (mb.code !== 0 || bases.length === 0 || !bases.every((b) => SHA_RE.test(b))) {
    throw failed('no_merge_base', `${tip.slice(0, 12)} has no merge base with ${base.slice(0, 12)}; refusing to judge its paths`);
  }
  const seen = new Map();
  for (const b of bases) {
    const d = await runGit(['diff', '--raw', '-z', '--no-abbrev', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', b, tip, '--'], { cwd, env });
    if (d.code !== 0) throw failed('git_failed', `diffing ${tip.slice(0, 12)} against ${b.slice(0, 12)}: ${oneLine(d.stderr)}`);
    const toks = d.stdout.split('\0');
    for (let i = 0; i + 1 < toks.length; i += 2) {
      const m = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])\d*$/.exec(toks[i]);
      if (!m) {
        if (!toks[i]) break;
        throw failed('git_failed', `unreadable diff entry ${JSON.stringify(oneLine(toks[i], 80))}`);
      }
      const p = toks[i + 1];
      if (!seen.has(p) || m[3] !== 'D') seen.set(p, { status: m[3], mode: m[2] });
    }
  }
  return [...seen].map(([p, v]) => ({ ...v, path: p })).sort((a, b) => (a.path < b.path ? -1 : 1));
}

/**
 * The findings of the § 5 check on a list of changes: control paths (any change; `hooksDir` is the repository's own
 * relative core.hooksPath, a control path too) and credential files (added or changed), counting any `.env*` name
 * added or changed as a symlink (mode 120000), `.env.example` included: a link reads whatever it points at.
 */
export function containmentFindings(changes, hooksDir = '') {
  const control = changes.filter((c) => isControlPath(c.path, hooksDir)).map((c) => c.path);
  const credential = changes.filter((c) => c.status !== 'D' && (isCredentialFile(c.path) || (isEnvName(c.path) && c.mode === '120000'))).map((c) => c.path);
  return { control, credential };
}

/**
 * The symlinks among `changes` (added or changed at `commit`, mode 120000) whose target is absolute or resolves
 * outside the worktree (explore-start.mjs outwardSymlinks), less those already named as credential files. → [path].
 */
export async function symlinkFindings(cwd, env, commit, changes, credential = []) {
  const links = changes.filter((c) => c.status !== 'D' && c.mode === '120000' && !credential.includes(c.path)).map((c) => c.path);
  return links.length ? outwardSymlinks(cwd, env, commit, links) : [];
}

/** The contained worktree, branch and kind for `slug`, found from the worktrees of the repository `cwd` is in. */
async function findContained(ctx, slug) {
  const fleet = (ctx.env.FLEET_ID ?? '').trim();
  if (fleet && !FLEET_ID_RE.test(fleet)) throw refuse('invalid_fleet_id', `FLEET_ID ${JSON.stringify(oneLine(fleet, 40))} must match ${FLEET_ID_RE.source}`);
  const found = [];
  for (const kind of Object.values(KINDS)) {
    const branch = fleet ? `${kind.prefix}/${fleet}/${slug}` : `${kind.prefix}/${slug}`;
    const wt = await worktreeFor(ctx.cwd, ctx.env, branch);
    if (wt) found.push({ kind, branch, worktree: wt });
  }
  if (found.length === 0) throw refuse('no_worktree', `no worktree is on spike/${slug} or proto/${slug}; resume it first (explore-start.mjs --resume ${slug})`);
  if (found.length > 1) throw refuse('ambiguous_slug', `worktrees are on both ${found.map((f) => f.branch).join(' and ')}`);
  const [hit] = found;
  const rel = `docs/specs/${slug}.md`;
  const read = readSpecFile(hit.worktree, rel);
  const { frontmatter } = parseSpecFrontmatter(read.bytes.toString('utf8'));
  if (frontmatter.branch !== hit.branch || KINDS[frontmatter.tier] !== hit.kind) {
    throw refuse('spec_mismatch', `${rel} in ${hit.worktree} names branch ${JSON.stringify(oneLine(frontmatter.branch, 80))} and tier ${JSON.stringify(oneLine(frontmatter.tier, 8))}, not ${hit.branch}`);
  }
  return { ...hit, rel };
}

/** git's trimmed stdout, or a CheckpointError(4) naming what failed. */
async function gitOut(cwd, env, args, what, opts = {}) {
  const r = await runGit(args, { cwd, env, ...opts });
  if (r.code !== 0) throw failed('git_failed', `${what}: ${oneLine(r.stderr)}`);
  return r.stdout.trim();
}

/** proto-ledger.mjs exit code → this script's: 2 (near-miss, begin/end lines) is 5; 1 stays a refusal; anything else is 4. */
const LEDGER_EXIT = Object.freeze({ 1: EXIT.REFUSED, 2: EXIT.LEDGER });

/**
 * A prototype's ledger, regenerated before its checkpoint commit (Architecture § 4, the explore-checkpoint row). The
 * staged work is written as a candidate commit (the index's tree, one parent: `parent`, which must be the branch tip) that
 * no ref names and that is never pushed, and proto-ledger.mjs reads that object in-process. So a marker added since the
 * last checkpoint gets its row in this checkpoint's commit, and a near-miss in the work stops the checkpoint before it is
 * committed: the session fixes the line in the worktree and re-runs, with no hand-run git. The regenerated brief is
 * staged. → the tree the checkpoint commit must hold.
 */
async function regenerateLedger(ctx, { worktree, slug, rel, parent, msg }) {
  const tree = await gitOut(worktree, ctx.env, ['write-tree'], 'writing the staged tree for the ledger');
  const parentTree = await gitOut(worktree, ctx.env, ['rev-parse', '--verify', `${parent}^{tree}`], 'reading the tip tree');
  let candidate = parent;
  if (tree !== parentTree) {
    candidate = await gitOut(worktree, ctx.env, ['commit-tree', '--no-gpg-sign', tree, '-p', parent, '-F', '-'], 'writing the ledger candidate commit', { input: `${msg}\n` });
    if (!SHA_RE.test(candidate)) throw failed('git_failed', 'the ledger candidate commit has no SHA');
  }
  // Loaded only here, so a spike never even loads it.
  const { main: protoLedger } = await import('./proto-ledger.mjs');
  const code = await protoLedger([slug], { out: ctx.out, err: ctx.err, env: ctx.env, cwd: worktree, tip: candidate });
  if (code !== 0) {
    const exit = LEDGER_EXIT[code] ?? EXIT.FAILED;
    const advice = code === 2
      ? `Fix what it names in ${worktree} (write each marker as PROTO(${slug}): <what is faked> -> <what real needs>, or reword the line; keep exactly one begin and one end line in the brief) and re-run the checkpoint.`
      : 'Relay its message above and re-run the checkpoint once that is fixed.';
    throw new CheckpointError(exit, 'ledger_refused', `proto-ledger.mjs exited ${code}; nothing was committed or pushed. ${advice}`);
  }
  const add = await runGit(['add', '--', rel], { cwd: worktree, env: ctx.env });
  if (add.code !== 0) throw failed('git_failed', `staging the regenerated ledger: ${oneLine(add.stderr)}`);
  return gitOut(worktree, ctx.env, ['write-tree'], 'writing the staged tree after the ledger');
}

/**
 * The non-blank lines of a spec's `## Log` section: from the `## Log` heading to the next heading of level 1 or 2 outside
 * a code fence, past any frontmatter, or null when there is no `## Log` heading. A fence (spec-slice.mjs FENCE_RE) closes
 * only on a line of the same character, at least as long, with nothing after it (CommonMark), so a ```` fence holding a
 * ``` line does not hide what follows. spec-slice.mjs findSection still toggles on any ``` line; one shared parser for
 * both is left for later.
 */
export function logLines(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  let i = 0;
  if (lines[0] === '---') {
    const close = lines.indexOf('---', 1);
    i = close === -1 ? 0 : close + 1;
  }
  const out = [];
  let fence = null; // the opening run of ` or ~, while inside a fence
  let found = false;
  let inLog = false;
  for (; i < lines.length; i++) {
    const l = lines[i];
    const f = FENCE_RE.exec(l);
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && !f[2].trim()) fence = null;
    } else if (f && !(f[1][0] === '`' && f[2].includes('`'))) {
      fence = f[1];
    } else {
      const h = /^(#{1,6})\s+(.*?)\s*$/.exec(l);
      if (h && h[1].length <= 2) {
        if (inLog) break;
        inLog = h[1].length === 2 && h[2] === 'Log';
        found ||= inLog;
        continue;
      }
    }
    if (inLog && l.trim()) out.push(l.trimEnd());
  }
  return found ? out : null;
}

/** The lines of `after` that `before` lacks, counting repeats (a multiset difference). */
export function addedLines(before, after) {
  const left = new Map();
  for (const l of before ?? []) left.set(l, (left.get(l) ?? 0) + 1);
  return (after ?? []).filter((l) => {
    const n = left.get(l) ?? 0;
    if (n > 0) { left.set(l, n - 1); return false; }
    return true;
  });
}

/** A blob's text at `rev:rel` (`:rel` reads the index), or '' when that path is absent there. */
async function blobText(cwd, env, spec) {
  const r = await runGit(['cat-file', 'blob', spec], { cwd, env });
  return r.code === 0 ? r.stdout : '';
}

/** The paths that differ between two commits or trees (no renames). */
async function pathsBetween(cwd, env, a, b) {
  const out = await runGit(['diff-tree', '-r', '-z', '--no-renames', '--ignore-submodules=none', '--name-only', '--no-commit-id', a, b], { cwd, env });
  if (out.code !== 0) throw failed('git_failed', `comparing ${a.slice(0, 12)} and ${b.slice(0, 12)}: ${oneLine(out.stderr)}`);
  return out.stdout.split('\0').filter(Boolean);
}

async function checkpoint(ctx, slug, message) {
  if (!SLUG_RE.test(String(slug ?? ''))) throw refuse('invalid_slug', `${JSON.stringify(oneLine(slug, 80))} is not a slug (${SLUG_RE.source})`);
  const { kind, branch, worktree, rel } = await findContained(ctx, slug);
  const msg = message ?? `${kind.prefix}(${slug}): checkpoint`;
  if (!msg.trim() || msg.length > MAX_MESSAGE || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(msg)) {
    throw refuse('invalid_message', `-m must be non-empty, at most ${MAX_MESSAGE} characters, without control characters`);
  }
  const head = await runGit(['symbolic-ref', '-q', 'HEAD'], { cwd: worktree, env: ctx.env });
  if (head.stdout.trim() !== `refs/heads/${branch}`) throw refuse('worktree_moved', `${worktree} is not on ${branch}`);
  const { def, tip: defTip } = await originHead(worktree, ctx.env);

  // --- 1. stage everything; for a prototype, regenerate the ledger on exactly that work (nothing is committed before it
  // passes); then commit (the project's commit hooks run: the floor's gitleaks pre-commit hook included) ---
  const isProto = kind.prefix === 'proto';
  const add = await runGit(['add', '-A'], { cwd: worktree, env: ctx.env });
  if (add.code !== 0) throw failed('git_failed', `git add -A: ${oneLine(add.stderr)}`);
  // The resume record (#495): work that this checkpoint commits needs a `## Log` line the branch's last commit lacks. It is
  // judged before the ledger runs: a ledger that only rewrites `removed (this checkpoint)` as the commit that removed the
  // marker stages the brief on a clean worktree, and that rewrite is bookkeeping, not work.
  const work = await runGit(['diff', '--cached', '--quiet', '--ignore-submodules=none'], { cwd: worktree, env: ctx.env });
  if (work.code !== 0 && work.code !== 1) throw failed('git_failed', `git diff --cached: ${oneLine(work.stderr)}`);
  if (work.code === 1) {
    const now = logLines(await blobText(worktree, ctx.env, `:${rel}`));
    if (addedLines(logLines(await blobText(worktree, ctx.env, `HEAD:${rel}`)), now).length === 0) {
      const at = (await runGit(['rev-parse', '--short=12', 'HEAD'], { cwd: worktree, env: ctx.env })).stdout.trim();
      const what = now === null
        ? `${rel} in ${worktree} has no ## Log section (a "## Log" heading outside a code fence). Restore it and append one line to it,`
        : `${rel} in ${worktree} has no ## Log line that the branch's last commit (${at}) lacks. Append one line to ## Log,`;
      throw new CheckpointError(EXIT.LOG_UNCHANGED, 'log_not_appended', `${what} \`<UTC time> tried X -> result -> next\` (the time from \`date -u +%H:%MZ\`), then re-run the checkpoint. Nothing was committed or pushed; the work stays staged.`);
    }
  }
  let ledgerTree = null;
  if (isProto) {
    const parent = await gitOut(worktree, ctx.env, ['rev-parse', '--verify', 'HEAD^{commit}'], `reading HEAD in ${worktree}`);
    ledgerTree = await regenerateLedger(ctx, { worktree, slug, rel, parent, msg });
  }
  const staged = await runGit(['diff', '--cached', '--quiet', '--ignore-submodules=none'], { cwd: worktree, env: ctx.env });
  if (staged.code === 1) {
    const commit = await runGit(['commit', '-q', '-F', '-'], { cwd: worktree, env: ctx.env, input: `${msg}\n` });
    if (commit.code !== 0) throw failed('commit_failed', `git commit in ${worktree}: ${oneLine(commit.stderr, 600)}. The changes stay staged; fix what the hook reports and re-run.`);
    ctx.out.write(`committed ${branch}: ${oneLine(msg, 120)}\n`);
    if (ledgerTree) {
      // A commit hook that rewrites files (a formatter) can change marker lines after the ledger was built.
      const changed = (await pathsBetween(worktree, ctx.env, ledgerTree, 'HEAD^{tree}')).filter((p) => p !== rel);
      if (changed.length) ctx.err.write(`warning: a commit hook changed ${changed.length} file(s) after the ledger was built; the next checkpoint regenerates it from them\n`);
    }
  } else if (staged.code !== 0) {
    throw failed('git_failed', `git diff --cached: ${oneLine(staged.stderr)}`);
  } else {
    ctx.out.write(`nothing to commit in ${worktree}\n`);
  }
  const tipR = await runGit(['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: worktree, env: ctx.env });
  const tip = tipR.stdout.trim();
  if (tipR.code !== 0 || !SHA_RE.test(tip)) throw failed('git_failed', `reading HEAD in ${worktree}`);

  // --- 2. the check, on trees: merge base with origin's default branch against the new tip ---
  await ensureCommit(worktree, ctx.env, defTip, `the tip of ${def}`);
  const hooksDir = await configuredHooksDir(worktree, ctx.env, [worktree]);
  const changes = await changesSinceMergeBase(worktree, ctx.env, defTip, tip);
  const { control, credential } = containmentFindings(changes, hooksDir);
  const outward = await symlinkFindings(worktree, ctx.env, tip, changes, credential);
  if (control.length || credential.length || outward.length) {
    const q = (list) => list.map((p) => JSON.stringify(oneLine(p, 200))).join(', ');
    if (control.length) ctx.err.write(`control_path: ${branch} changes control paths (NA-IG-8): ${q(control)}\n`);
    if (credential.length) ctx.err.write(`credential_file: ${branch} adds credential files (NA-IG-4): ${q(credential)}\n`);
    if (outward.length) ctx.err.write(`outward_symlink: ${branch} adds symlinks whose target is absolute or leaves the worktree (NA-IG-4): ${q(outward)}\n`);
    ctx.err.write(`Nothing was pushed; the commit ${tip.slice(0, 12)} stays local. Restore or remove ${control.length + credential.length + outward.length === 1 ? 'that path' : 'those paths'} in ${worktree} and re-run the checkpoint.\n`);
    return EXIT.CHECK_FAILED;
  }

  // --- 2b. every commit about to be pushed, not only the tip: a refused file committed and then removed is still in
  // history, and pushing that history exposes it. When the tip is clean but an unpushed commit is not, the unpushed
  // commits are folded into one (soft reset to origin's tip, one commit of the same tree), so the refused path never
  // leaves this machine and no git is run by hand.
  const pushedR = await runGit(['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], { cwd: worktree, env: ctx.env });
  if (pushedR.code !== 0) throw failed('ls_remote_failed', `git ls-remote origin ${branch}: ${oneLine(pushedR.stderr)}`);
  const pushed = (pushedR.stdout.split('\n').find((l) => l.endsWith(`\trefs/heads/${branch}`)) ?? '').split('\t')[0];
  if (!SHA_RE.test(pushed)) throw refuse('branch_not_on_origin', `${branch} is not on origin; the spec-first push never happened. Run explore-start.mjs --resume ${slug} first.`);
  await ensureCommit(worktree, ctx.env, pushed, `the tip of origin/${branch}`);
  const ff = await runGit(['merge-base', '--is-ancestor', pushed, tip], { cwd: worktree, env: ctx.env });
  if (ff.code !== 0) throw failed('not_fast_forward', `origin's ${branch} (${pushed.slice(0, 12)}) is not an ancestor of the local tip ${tip.slice(0, 12)}; another machine pushed. Nothing was pushed.`);
  const unpushedR = await runGit(['rev-list', `${pushed}..${tip}`], { cwd: worktree, env: ctx.env });
  if (unpushedR.code !== 0) throw failed('git_failed', `listing the unpushed commits: ${oneLine(unpushedR.stderr)}`);
  const unpushed = unpushedR.stdout.split('\n').map((x) => x.trim()).filter(Boolean);
  const tainted = [];
  for (const c of unpushed) {
    const ch = await changesSinceMergeBase(worktree, ctx.env, defTip, c);
    const f = containmentFindings(ch, hooksDir);
    if (f.control.length || f.credential.length || (await symlinkFindings(worktree, ctx.env, c, ch, f.credential)).length) tainted.push(c);
  }
  let pushTip = tip;
  if (tainted.length) {
    const reset = await runGit(['reset', '-q', '--soft', pushed], { cwd: worktree, env: ctx.env });
    if (reset.code !== 0) throw failed('git_failed', `folding the unpushed commits: ${oneLine(reset.stderr)}`);
    // The ledger may name an unpushed commit that the fold removes: regenerate it on the folded history first.
    if (isProto) {
      try {
        await regenerateLedger(ctx, { worktree, slug, rel, parent: pushed, msg });
      } catch (e) {
        // The branch was already rewound for the fold: put it back on the checked tip before reporting.
        const back = await runGit(['reset', '-q', '--soft', tip], { cwd: worktree, env: ctx.env });
        const where = back.code === 0 ? `the branch is back on the local commit ${tip.slice(0, 12)}` : `the work is staged on origin's tip ${pushed.slice(0, 12)}`;
        // proto-ledger's own message is already on stderr; only its token is repeated (its "nothing was committed" text is
        // not true here: step 1 committed locally).
        throw new CheckpointError(e?.exitCode ?? EXIT.FAILED, 'fold_ledger_failed', `regenerating the ledger for the folded history failed (${oneLine(e?.token ?? 'error', 60)}); nothing was pushed and ${where}. Re-run the checkpoint.`);
      }
    }
    const left = await runGit(['diff', '--cached', '--quiet', '--ignore-submodules=none'], { cwd: worktree, env: ctx.env });
    if (left.code === 0) {
      ctx.out.write(`folded ${unpushed.length} unpushed commit(s): together they change nothing, so nothing is pushed\n`);
      pushTip = pushed;
    } else {
      // The project's commit hooks run, as on every contained commit (the floor's gitleaks pre-commit hook included).
      const fold = await runGit(['commit', '-q', '-F', '-'], { cwd: worktree, env: ctx.env, input: `${msg}\n\nFolds ${unpushed.length} local commit(s): one of them held a path the containment check refuses, which never leaves this machine.\n` });
      if (fold.code !== 0) throw failed('commit_failed', `folding the unpushed commits: ${oneLine(fold.stderr, 600)}. The work is staged on origin's tip; fix what the hook reports and re-run the checkpoint.`);
      const folded = (await runGit(['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: worktree, env: ctx.env })).stdout.trim();
      // The same tree as the checked tip; for a prototype the regenerated brief may differ, and nothing else.
      const differs = SHA_RE.test(folded) ? (await pathsBetween(worktree, ctx.env, tip, folded)).filter((p) => !(isProto && p === rel)) : ['?'];
      if (differs.length) throw failed('git_failed', `the folded commit ${folded.slice(0, 12)} does not hold the tree of ${tip.slice(0, 12)}`);
      ctx.out.write(`folded ${unpushed.length} unpushed commit(s) into ${folded.slice(0, 12)}: ${tainted.length} of them held a refused path that is not in the tip\n`);
      pushTip = folded;
    }
  }

  // --- 3. the push: leased on the origin tip the history check read, the project's pre-push hook included ---
  // The lease makes the push fail unless the branch on the push target is really at `pushed`: config can send ls-remote
  // and push to different places (url.<x>.insteadOf with url.<y>.pushInsteadOf), and origin can move between the check
  // and the push. Either way, commits the check never saw would otherwise go out.
  const tipToPush = pushTip;
  const ref = `refs/heads/${branch}`;
  const push = await runGit(['push', '--porcelain', `--force-with-lease=${ref}:${pushed}`, 'origin', `${tipToPush}:${ref}`], { cwd: worktree, env: ctx.env, timeout: 600000 });
  if (push.code !== 0 && (/\[rejected\]/.test(push.stdout) || /stale info/.test(push.stderr))) {
    throw failed('lease_failed', `${branch} on the push target is not at ${pushed.slice(0, 12)}, the origin tip the check read; nothing was pushed. Re-run the checkpoint.`);
  }
  if (push.code !== 0) throw failed('push_failed', `git push to ${branch} failed: ${oneLine(pushError(push), 600)}. The commit stays local; re-run the checkpoint once the push can succeed.`);
  ctx.out.write(`pushed ${branch} (${tipToPush.slice(0, 12)})\n`);

  // --- 4. the timebox: spec-slice's output and exit code, passed through ---
  return specSlice(['--repo-root', worktree, '--timebox', rel], { out: ctx.out, err: ctx.err });
}

export async function main(argv, { out = process.stdout, err = process.stderr, env = process.env, cwd = process.cwd() } = {}) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, strict: true, options: { message: { type: 'string', short: 'm' }, help: { type: 'boolean', short: 'h' } } });
  } catch (e) {
    err.write(`usage: ${oneLine(e.message)}\n${USAGE}`);
    return EXIT.USAGE;
  }
  const { values, positionals } = parsed;
  if (values.help) { out.write(USAGE); return EXIT.OK; }
  if (positionals.length !== 1) { err.write(`usage: exactly one slug is required\n${USAGE}`); return EXIT.USAGE; }
  try {
    if (!fs.existsSync(path.resolve(cwd))) throw refuse('not_a_checkout', `${cwd} does not exist`);
    return await checkpoint({ env, cwd, out, err }, positionals[0], values.message);
  } catch (e) {
    if (e && typeof e.exitCode === 'number' && typeof e.token === 'string') {
      err.write(`${e.token}: ${e.detail}\n`);
      return e.exitCode;
    }
    err.write(`unexpected_error: ${oneLine(e?.message || e)}\n`);
    return EXIT.FAILED;
  }
}

// No top-level await: proto-ledger.mjs, loaded by a prototype checkpoint, imports this module, and an import of a module
// still awaiting at its top level never settles.
if (isMainEntry(import.meta.url)) main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
