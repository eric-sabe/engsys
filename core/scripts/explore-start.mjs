#!/usr/bin/env node
// explore-start.mjs — the spec-first commit of a spike or prototype, in a contained worktree (NA-IG-1, NA-IG-6, NA-IG-8).
//
// Zero-dependency ESM, Node >= 20. Design: docs/specs/intent-gradient-universal-specs.md, Architecture § 1 (slug and
// branch regexes), § 4 (the explore-start rows), § 5 ("Control paths"), Product § 5 step 2, § 7 ("Resume"), § 9 (K5).
//
//   node explore-start.mjs --repo <owner/name> docs/specs/<slug>.md
//   node explore-start.mjs --repo <owner/name> --resume <slug>
//
// Start. The spec must be on the remote before any exploration edit, and the operator's main checkout is never
// switched. So this one script, with exit codes, never the model by hand:
//   1. validates the spec (a regular untracked file at docs/specs/<slug>.md; tier X or P; status active; no
//      started_at or containment, which only this script writes; branch spike/<slug> for X, proto/<slug> for P);
//   2. reads the default branch and its tip from the GitHub API (never from the clone), fetches that commit by SHA,
//      and refuses a slug that is already a spec on the default branch or a branch on origin (spike/ or proto/);
//   3. detects the containment level (Infrastructure § 1: rules, rulesets and classic protection read through gh; an
//      unreadable answer lowers the level, never raises it), stamps started_at (the clock) and containment, and builds
//      ONE commit on the default tip holding only the spec (`spec(<slug>): open <kind> spec`), by plumbing in a private
//      index, with gitleaks on the blob;
//   4. creates worktree ../worktrees/<spike|proto>-<slug> on the new branch at that commit, with hooks off, so no
//      project hook (and no bootstrap env sync) runs while it is set up;
//   5. writes the worktree's .env from the committed .env.example blob, if there is one (C3);
//   6. removes the draft from the main checkout (only the very file it read, only while untracked) and pushes the
//      commit, create-only. A failed push prints K5 and keeps the worktree and the local branch: --resume retries it.
// It never copies .env, .env.local or any other env file, and never runs the bootstrap's env sync (NA-IG-4). It prints
// C1 when the level is not enforced (naming what is missing) and C2 on a public repository, on every run. On exit 0
// it prints K1 right before the `started` line, built from that line's fields, and for a spike the one-time effort
// line before K1 (#491): a session relays the lines it is given more reliably than it composes one from a template.
//
// Resume (--resume <slug>). Fetches the branch from origin and runs the control-path check (Architecture § 5) on its
// tip against the merge base with the default branch BEFORE `git worktree add`: a branch that adds, changes or
// deletes a control path is refused, naming the paths, and nothing is checked out (a resumed worktree would run the
// branch's own hooks). So is a branch that adds a credential file, or a symlink whose target is absolute or resolves
// outside the worktree. Then it re-creates the worktree at the origin tip. If the branch exists only locally (the K5
// case), it checks every unpushed commit the same way and retries the push first; once that push succeeds the start has
// finished, so it prints K1 (and a spike's effort line) as a start does.
//
// Exit codes: 0 started or resumed; 1 refused (nothing was created or changed); 2 usage; 4 a git or gh failure after
// validation (anything created was rolled back); 5 the push failed (K5): the worktree and the local branch are kept.
// The last stdout line is `started ...` or `resumed ...` with key=value fields; a start prints K1 right before it.
//
// NA-IG-10: every git and gh spawn is execFile with an argument array; git always gets scrubbedGitEnv(), replace refs
// off, literal pathspecs and `core.fsmonitor=false`; nothing reaches a shell string.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_BRANCH_RE } from '../lib/contract-check.mjs';
import { ghApiClient, nextLink } from '../lib/gate-check.mjs';
import { historyLockedEnv, scrubbedGitEnv } from '../lib/git-env.mjs';
import { isMainEntry } from '../lib/is-main.mjs';
import { REPO_RE, ghRunner, resolveGh } from '../lib/issue-contract.mjs';
import { matchRules, reviewerRules } from '../lib/ruleset-gates.mjs';
import { CONTROL_PATHS, CREDENTIAL_ALLOWED, CREDENTIAL_FILES, foldPath, isControlPath, isCredentialFile } from '../lib/tripwire-paths.mjs';
import { BRANCH_RE, DUPLICATE_KEYS, SLUG_RE, TIMEBOX_RE, parseSpecFrontmatter, validateSpecFrontmatter } from '../lib/spec-slice.mjs';
import { FLEET_ID_RE, checkOrigin, readSpecFile, scanSecrets, slugOfSpecPath } from './land-spec.mjs';

// ---------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------

export const EXIT = Object.freeze({ OK: 0, REFUSED: 1, USAGE: 2, FAILED: 4, PUSH_FAILED: 5 });

/** tier → the branch prefix, the command that resumes it, and the word the commit message uses. */
export const KINDS = Object.freeze({
  X: Object.freeze({ prefix: 'spike', cmd: 'spike', word: 'spike' }),
  P: Object.freeze({ prefix: 'proto', cmd: 'prototype', word: 'prototype' }),
});

// The control-path and credential-file lists of Architecture § 5 and their matchers live in core/lib/tripwire-paths.mjs
// (one list, which the pre-push hook's copy is pinned to); they are re-exported here for explore-checkpoint.mjs.
export { CONTROL_PATHS, CREDENTIAL_ALLOWED, CREDENTIAL_FILES, isControlPath, isCredentialFile };

const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_BUFFER = 64 * 1024 * 1024;

const USAGE = `usage:
  explore-start.mjs --repo <owner/name> docs/specs/<slug>.md
      Starts a spike (tier X) or prototype (tier P): stamps started_at and containment, makes the spec-first commit
      (only the spec) on the default branch's tip, creates ../worktrees/<spike|proto>-<slug> on spike/<slug> or
      proto/<slug>, removes the draft from this checkout and pushes. This checkout's HEAD, branch, index and other
      files are never touched. --repo is required and is never inferred from the clone.
  explore-start.mjs --repo <owner/name> --resume <slug>
      Re-creates the worktree from origin's spike/<slug> or proto/<slug>, after refusing a branch that changes a
      control path. When only the local branch exists (the first push failed), retries that push first.
  explore-start.mjs --help

exit codes: 0 started or resumed; 1 refused, nothing changed; 2 usage; 4 a git or gh failure after validation;
5 the spec-first push failed (K5): the worktree and the local branch are kept, re-run with --resume <slug>.
`;

const oneLine = (s, n = 300) => String(s ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, n);

/** A refusal or failure with its exit code and reason token. */
export class StartError extends Error {
  constructor(code, token, detail = '') {
    super(`${token}: ${detail}`);
    this.exitCode = code;
    this.token = token;
    this.detail = detail;
  }
}
const refuse = (token, detail) => new StartError(EXIT.REFUSED, token, detail);
const failed = (token, detail) => new StartError(EXIT.FAILED, token, detail);

// ---------------------------------------------------------------------------------------------
// Path rules (shared with explore-checkpoint.mjs)
// ---------------------------------------------------------------------------------------------


/** `p` with its longest existing prefix resolved through symlinks (realpath), the rest appended; `p` when none resolves. */
function realish(p) {
  let head = p;
  const rest = [];
  for (let i = 0; i < 256 && head && head !== path.dirname(head); i++) {
    try { return path.join(fs.realpathSync(head), ...rest); } catch { rest.unshift(path.basename(head)); head = path.dirname(head); }
  }
  return p;
}

/**
 * The repository's `core.hooksPath` as a path inside the worktree: normalized (`tools/../tools/hooks`, `./Tools//Hooks/`
 * and `tools/hooks/.` all read as `tools/hooks`), folded (tripwire-paths.mjs foldPath, as isControlPath folds the paths
 * it is compared with); `.` when it is the worktree's root. An absolute value (or `~/...`, expanded with `home`) is
 * resolved against each of `roots`, the worktree paths it could name (the worktree resume creates, or the one a
 * checkpoint runs in): inside one it is read as that relative path, since the hooks are then the branch's own files.
 * Compared lexically and through realpath, folded, so a symlinked temp directory, another case or another
 * normalization form cannot hide it. '' when it is unset, names a directory outside every root, or is a `~user/...`
 * form this pure function cannot expand (configuredHooksDir has git expand it first, so it never passes one).
 */
export function normalizeHooksDir(value, roots = [], home = '') {
  let v = String(value ?? '').trim();
  if (!v) return '';
  if (v.startsWith('~/') && home) v = path.join(home, v.slice(2));
  if (v.startsWith('/')) {
    const fold = (p) => foldPath(path.posix.normalize(p).replace(/\/+$/, ''));
    for (const a of new Set([fold(v), fold(realish(v))])) {
      for (const r of roots.filter(Boolean)) {
        for (const root of new Set([fold(String(r)), fold(realish(String(r)))])) {
          if (!root || root === '/') continue;
          if (a === root) return '.';
          if (a.startsWith(`${root}/`)) return a.slice(root.length + 1);
        }
      }
    }
    return '';
  }
  if (v.startsWith('~') || /^[A-Za-z]:/.test(v) || v.includes('\\')) return '';
  const n = path.posix.normalize(v).replace(/\/+$/, '');
  if (!n || n === '..' || n.startsWith('../')) return '';
  if (n === '.') return '.';
  return foldPath(n.replace(/^\.\//, ''));
}

/**
 * The repository's core.hooksPath as read from `cwd` (normalizeHooksDir against `roots`, the target worktree paths).
 * It is read with `--type=path`, so git itself expands `~/` and `~user/` exactly as it does when it runs the hooks. A
 * value git cannot expand (`~nosuchuser/hooks`) cannot be judged, so it fails closed: a StartError (exit 4,
 * `hooks_path_unreadable`), never an empty hooks directory. Exit 1 from git config is "not set".
 */
export async function configuredHooksDir(cwd, env, roots = []) {
  const r = await runGit(['config', '--type=path', '--get', 'core.hooksPath'], { cwd, env });
  if (r.code === 1) return '';
  if (r.code !== 0) throw failed('hooks_path_unreadable', `git cannot read or expand core.hooksPath (${oneLine(r.stderr, 160)}); it may name the branch's own hooks, so nothing is judged clean. Fix or unset core.hooksPath and re-run.`);
  return normalizeHooksDir(r.stdout, roots, env?.HOME ?? '');
}

/** Is the basename of `p` a `.env` name (`.env`, `.env.example`, `.env.local`, ...)? A symlink by such a name is a credential finding. */
export function isEnvName(p) {
  const base = foldPath(p).split('/').pop();
  return base === '.env' || base.startsWith('.env.');
}

/**
 * A symlink target's components, or null when it leaves the worktree by definition: absolute, empty, or holding any
 * character outside ASCII. A case-insensitive, normalization-insensitive disk (APFS) can read a non-ASCII component as
 * an ASCII one (`ſ` as `s`, an NFD `é` as the NFC one), so such a target cannot be walked with certainty: fail closed.
 */
function linkParts(target) {
  const t = String(target ?? '').replace(/\\/g, '/');
  if (!t || t.startsWith('/') || /^[A-Za-z]:/.test(t) || /[^\x00-\x7f]/.test(t)) return null;
  return t.split('/');
}

const MAX_LINK_HOPS = 40;

/**
 * Does following the symlink at `linkPath` leave the worktree? `targets` maps every symlink path in the commit to its
 * target. The target is walked a component at a time from the link's directory, and a component that is itself a
 * symlink in the commit is replaced by its target, as the kernel would; `..` above the root, an absolute target on the
 * way, a target holding a non-ASCII character, any symlink of the commit whose own path holds one, or more than 40
 * hops (a loop) leaves. Run with exact and with folded
 * lookups (foldPath, the same key for the walked path and the map), and leaving under either counts, because a
 * case-insensitive disk resolves `D/..` or `ſ/..` through a link named `d` or `s`. Pure.
 */
export function symlinkLeaves(linkPath, targets) {
  // Any symlink of the commit whose own path holds a non-ASCII character: a folding disk may resolve an ASCII component
  // through it (`a/ss` through a link named `a/ẞ`), and no fold here is certain to agree with the disk's, so fail closed.
  if ([...targets.keys()].some((p) => /[^\x00-\x7f]/.test(p))) return true;
  return [false, true].some((fold) => {
    const key = fold ? foldPath : (s) => s;
    const map = new Map([...targets].map(([p, t]) => [key(p), t]));
    const first = linkParts(targets.get(linkPath));
    if (!first) return true;
    const stack = String(linkPath).split('/').slice(0, -1);
    const todo = first.reverse();
    let hops = 0;
    while (todo.length) {
      const c = todo.pop();
      if (c === '' || c === '.') continue;
      if (c === '..') {
        if (!stack.length) return true;
        stack.pop();
        continue;
      }
      stack.push(c);
      const t = map.get(key(stack.join('/')));
      if (t === undefined) continue;
      if (++hops > MAX_LINK_HOPS) return true;
      stack.pop();
      const parts = linkParts(t);
      if (!parts) return true;
      for (let i = parts.length - 1; i >= 0; i--) todo.push(parts[i]);
    }
    return false;
  });
}

/**
 * Architecture § 5, symlinks (NA-IG-4): the paths among `paths` that `commit` holds as a symlink whose target is
 * absolute or resolves outside the worktree, following every symlink of `commit` on the way (symlinkLeaves). A
 * symlink that stays inside is allowed. → [path], in the order given.
 */
export async function outwardSymlinks(cwd, env, commit, paths) {
  const r = await runGit(['ls-tree', '-r', '-z', '--full-tree', commit], { cwd, env });
  if (r.code !== 0) throw failed('git_failed', `listing the tree of ${String(commit).slice(0, 12)}: ${oneLine(r.stderr)}`);
  const links = new Map();
  for (const entry of r.stdout.split('\0')) {
    const m = /^120000 blob ([0-9a-f]+)\t([\s\S]+)$/.exec(entry);
    if (m) links.set(m[2], m[1]);
  }
  const wanted = paths.filter((p) => links.has(p));
  if (!wanted.length) return [];
  const blobs = await runGit(['cat-file', '--batch'], { cwd, env, buffer: true, input: `${[...links.values()].join('\n')}\n` });
  if (blobs.code !== 0) throw failed('git_failed', `reading the symlink targets of ${String(commit).slice(0, 12)}: ${oneLine(blobs.stderr)}`);
  const targets = new Map();
  const buf = blobs.stdout;
  let at = 0;
  for (const [p] of links) {
    const nl = buf.indexOf(0x0a, at);
    const head = /^([0-9a-f]+) blob (\d+)$/.exec(nl === -1 ? '' : buf.subarray(at, nl).toString('latin1'));
    if (!head) throw failed('git_failed', `unreadable symlink target for ${JSON.stringify(oneLine(p, 120))}`);
    const size = Number(head[2]);
    targets.set(p, buf.subarray(nl + 1, nl + 1 + size).toString('utf8'));
    at = nl + 1 + size + 1;
  }
  return wanted.filter((p) => symlinkLeaves(p, targets));
}

// ---------------------------------------------------------------------------------------------
// Spawning (argv only, scrubbed environment)
// ---------------------------------------------------------------------------------------------

/**
 * Run git with `args` in `cwd`. Resolves { code, stdout, stderr } and never rejects. The environment is
 * scrubbedGitEnv() (no GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE ... from the caller) without GIT_NAMESPACE (it would move
 * every ref a push or ls-remote names into refs/namespaces/), replace refs and grafts off (a
 * grafts file in the common dir would otherwise move every merge base; GIT_GRAFT_FILE names a path that cannot exist,
 * so git reads no grafts and prints no deprecation hint) and literal pathspecs; `index` (a private index file) is set
 * after the scrub. `core.fsmonitor=false` keeps a configured fsmonitor
 * command from running. `buffer` returns stdout as a Buffer (blob bytes). `literal: false` leaves literal pathspecs off,
 * for the commands that refuse that magic (check-ignore); such a call passes no path it did not build itself.
 */
export function runGit(args, { cwd, env, index, input, timeout = 120000, buffer = false, literal = true }) {
  return new Promise((resolve) => {
    const child = execFile('git', ['-c', 'core.fsmonitor=false', ...args], {
      cwd,
      env: { ...historyLockedEnv(scrubbedGitEnv(env)), GIT_NAMESPACE: undefined, ...(literal ? { GIT_LITERAL_PATHSPECS: '1' } : {}), GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', ...(index ? { GIT_INDEX_FILE: index } : {}) },
      encoding: buffer ? 'buffer' : 'utf8',
      timeout,
      maxBuffer: MAX_BUFFER,
    }, (e, stdout, stderr) => {
      resolve({ code: e ? (Number.isInteger(e.code) ? e.code : 1) : 0, stdout: buffer ? stdout : String(stdout ?? ''), stderr: String(stderr ?? e?.message ?? '') });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

/** git's stdout, or a StartError(4) naming what failed. */
async function gitOk(ctx, args, what, opts = {}) {
  const r = await runGit(args, { cwd: ctx.top, env: ctx.env, ...opts });
  if (r.code !== 0) throw failed('git_failed', `${what}: ${oneLine(r.stderr)}`);
  return r.stdout;
}

/** The environment of gh: repo-location variables scrubbed too. */
const toolEnv = (env) => ({ ...historyLockedEnv(scrubbedGitEnv(env)), GIT_NAMESPACE: undefined }); // any git that gh starts reads history as the gates do (#442)

// ---------------------------------------------------------------------------------------------
// Git reads (shared with explore-checkpoint.mjs and proto-ledger.mjs)
// ---------------------------------------------------------------------------------------------

/** The worktree checked out on refs/heads/<branch>, from `git worktree list --porcelain -z`: its path, or null. */
export async function worktreeFor(cwd, env, branch) {
  const r = await runGit(['worktree', 'list', '--porcelain', '-z'], { cwd, env });
  if (r.code !== 0) return null;
  let wt = null;
  for (const field of r.stdout.split('\0')) {
    if (field.startsWith('worktree ')) wt = field.slice('worktree '.length);
    else if (field === `branch refs/heads/${branch}` && wt) return wt;
  }
  return null;
}

/**
 * The paths that differ between `tip` and its merge base(s) with `base`, compared as trees (no renames, so both sides of
 * a rename count). → [path]. Throws when there is no merge base: a branch with no common history is never judged clean.
 */
export async function changedSinceMergeBase(cwd, env, base, tip) {
  const mb = await runGit(['merge-base', '--all', base, tip], { cwd, env });
  const bases = mb.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  if (mb.code !== 0 || bases.length === 0 || !bases.every((b) => SHA_RE.test(b))) {
    throw failed('no_merge_base', `${tip.slice(0, 12)} has no merge base with ${base.slice(0, 12)}; refusing to judge its paths`);
  }
  const paths = new Set();
  for (const b of bases) {
    const d = await runGit(['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', b, tip, '--'], { cwd, env });
    if (d.code !== 0) throw failed('git_failed', `diffing ${tip.slice(0, 12)} against ${b.slice(0, 12)}: ${oneLine(d.stderr)}`);
    for (const p of d.stdout.split('\0')) if (p) paths.add(p);
  }
  return [...paths].sort();
}

/** The blob at `rel` in commit `sha`: { mode, type, sha } or null. */
export async function blobAt(cwd, env, sha, rel) {
  const r = await runGit(['ls-tree', '-z', sha, '--', rel], { cwd, env });
  if (r.code !== 0) throw failed('git_failed', `reading ${rel} at ${sha.slice(0, 12)}: ${oneLine(r.stderr)}`);
  const m = /^(\d{6}) (\w+) ([0-9a-f]+)\t/.exec(r.stdout);
  return m ? { mode: m[1], type: m[2], sha: m[3] } : null;
}

/** Fetch one commit by SHA from origin (never a ref, never tags, FETCH_HEAD not written). */
async function fetchCommit(ctx, sha, what) {
  const r = await runGit(['fetch', '--no-tags', '--no-write-fetch-head', '--quiet', 'origin', sha], { cwd: ctx.top, env: ctx.env });
  if (r.code !== 0) throw failed('fetch_failed', `fetching ${what} (${sha.slice(0, 12)}) from origin: ${oneLine(r.stderr)}`);
  const c = await runGit(['rev-parse', '--verify', '--quiet', `${sha}^{commit}`], { cwd: ctx.top, env: ctx.env });
  if (c.code !== 0 || c.stdout.trim() !== sha) throw failed('fetch_failed', `${what} (${sha.slice(0, 12)}) is not a commit after the fetch`);
}

/** origin's heads for these refs, read live (`git ls-remote`, never a local remote-tracking ref). → Map(ref → sha). */
async function lsRemote(ctx, refs) {
  const r = await runGit(['ls-remote', '--heads', 'origin', ...refs], { cwd: ctx.top, env: ctx.env });
  if (r.code !== 0) throw failed('ls_remote_failed', `git ls-remote origin: ${oneLine(r.stderr)}`);
  const out = new Map();
  for (const line of r.stdout.split('\n').filter(Boolean)) {
    const [sha, ref] = line.split('\t');
    if (SHA_RE.test(sha) && refs.includes(ref)) out.set(ref, sha);
  }
  return out;
}

/** A local branch's tip, or null. */
async function localBranch(ctx, branch) {
  const r = await runGit(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], { cwd: ctx.top, env: ctx.env });
  const sha = r.stdout.trim();
  return r.code === 0 && SHA_RE.test(sha) ? sha : null;
}

// ---------------------------------------------------------------------------------------------
// The API: default branch and tip (P3's rule: never from the clone)
// ---------------------------------------------------------------------------------------------

async function apiGet(ctx, route) {
  try {
    return await ctx.api.request('GET', route);
  } catch (e) {
    throw failed('gh_failed', `GET ${route}: ${oneLine(e?.message || e)}`);
  }
}

/** The default branch, its tip and the repository record, from the API. */
async function defaultBranchTip(ctx) {
  const repoRes = await apiGet(ctx, `/repos/${ctx.repo}`);
  if (repoRes.status !== 200) throw failed('gh_failed', `GET /repos/${ctx.repo} gave HTTP ${repoRes.status}`);
  const def = repoRes.json?.default_branch;
  if (typeof def !== 'string' || !DEFAULT_BRANCH_RE.test(def) || /^(spike|proto|spec)\//i.test(def)) {
    throw failed('gh_failed', `unusable default branch name ${JSON.stringify(oneLine(def, 80))}`);
  }
  const br = await apiGet(ctx, `/repos/${ctx.repo}/branches/${encodeURI(def)}`);
  const sha = br.json?.commit?.sha;
  if (br.status !== 200 || typeof sha !== 'string' || !SHA_RE.test(sha)) throw failed('gh_failed', `GET /repos/${ctx.repo}/branches/${def} gave no usable tip commit (HTTP ${br.status})`);
  return { def, tip: sha, repoJson: repoRes.json };
}

// ---------------------------------------------------------------------------------------------
// Containment level (Infrastructure § 1)
// ---------------------------------------------------------------------------------------------

/** The required check's context, the GitHub Actions app it must be pinned to, and the workflow that posts it. */
export const GUARD_CONTEXT = 'contained-branch-guard';
export const ACTIONS_APP_ID = 15368;
export const GUARD_WORKFLOW = '.github/workflows/contained-branch-guard.yml';
/** Paths under `.github/` that a path-review rule must cover for (d): the guard and its allow file, and any other file there. */
const GITHUB_PROBES = Object.freeze([GUARD_WORKFLOW, '.github/contained-branch-guard.allow', '.github/x']);
/** What C1 names for each missing condition of Infrastructure § 1. */
export const CONTAINMENT_ITEMS = Object.freeze({
  a: '(a) the contained-branch-guard check, required and pinned to GitHub Actions',
  b: '(b) a required pull request',
  c: '(c) no bypass for the current identity',
  d: '(d) a review rule for .github/** whose reviewer is a team of human operators (a bot does not count)',
});
const MAX_PAGES = 10;

/** C1, C2 and C3 (Product § 9). */
export const C_MESSAGES = Object.freeze({
  C1: (level, missing) => `containment: ${level} in this repo (missing: ${missing}); see core/templates/repo-gates/README.md`,
  C2: () => 'contained branches are world-readable here: stubs, fake data and anything pushed are public',
  C3: () => 'env: from .env.example (fake values); never paste real credentials',
});

/**
 * The containment level from what was read (pure). Each of (a), (b) and (d) holds when some source provides it: a
 * ruleset rule on the default branch (GET rules/branches) or classic branch protection; (d) only a ruleset path rule,
 * since classic protection has none. (c) holds when every condition that is present has a source the current identity
 * cannot bypass: a ruleset whose current_user_can_bypass is `never`, or classic protection with enforce_admins. Anything
 * unreadable counts as absent, so an API error can only lower the level, never raise it to enforced.
 *   input  { workflow: bool, rules: [branch rule], rulesError?: string, rulesets: Map(id → ruleset | null),
 *            protection: object | null, protectionError?: string }
 *   output { level: 'enforced' | 'advisory' | 'convention', missing: [string] }
 */
export function containmentLevel({ workflow, rules = [], rulesError, rulesets = new Map(), protection = null, protectionError }) {
  if (!workflow) return { level: 'convention', missing: [`the ${GUARD_CONTEXT} workflow (${GUARD_WORKFLOW}) on the default branch`] };
  const list = Array.isArray(rules) ? rules.filter((r) => r && typeof r === 'object') : [];
  const prot = protection && typeof protection === 'object' ? protection : null;
  const rs = (r) => ({ kind: 'ruleset', id: r.ruleset_id });
  const sources = {
    a: [
      ...list.filter((r) => r.type === 'required_status_checks' && (r.parameters?.required_status_checks ?? []).some((c) => c?.context === GUARD_CONTEXT && c?.integration_id === ACTIONS_APP_ID)).map(rs),
      ...((prot?.required_status_checks?.checks ?? []).some((c) => c?.context === GUARD_CONTEXT && c?.app_id === ACTIONS_APP_ID) ? [{ kind: 'classic' }] : []),
    ],
    b: [
      ...list.filter((r) => r.type === 'pull_request').map(rs),
      ...(prot?.required_pull_request_reviews && typeof prot.required_pull_request_reviews === 'object' ? [{ kind: 'classic', pr: true }] : []),
    ],
    // ruleset-gates' reviewerRules reads a missing minimum_approvals as 1 (right for Merge Monster, which then gates
    // more); here a missing, null or non-integer value is no review at all, so the level only ever falls. Only a human
    // operator's review counts (operator decision, 2026-12-11): the reviewer must be a team (`type: Team`, an integer
    // id), the one reviewer type a ruleset gives that holds people; a bot, an app, or a missing or unknown type is no
    // operator review.
    d: reviewerRules(list.filter((r) => r.type === 'pull_request').map((r) => ({
      ...r,
      parameters: {
        ...r.parameters,
        required_reviewers: (r.parameters?.required_reviewers ?? []).filter((x) => Number.isInteger(x?.minimum_approvals) && x.minimum_approvals >= 1
          && x?.reviewer?.type === 'Team' && Number.isSafeInteger(x.reviewer.id) && x.reviewer.id > 0),
      },
    })))
      .filter((rr) => (matchRules([rr], GITHUB_PROBES).rules[0]?.files.length ?? 0) === GITHUB_PROBES.length)
      .map((rr) => ({ kind: 'ruleset', id: rr.rulesetId })),
  };
  // Classic protection binds admins only with enforce_admins, and its pull-request rule binds nobody listed in
  // bypass_pull_request_allowances (users, teams or apps); a list that cannot be read counts as non-empty.
  const allowances = prot?.required_pull_request_reviews?.bypass_pull_request_allowances;
  const allowancesEmpty = allowances === undefined || (allowances && typeof allowances === 'object' && ['users', 'teams', 'apps'].every((k) => allowances[k] === undefined || (Array.isArray(allowances[k]) && allowances[k].length === 0)));
  const cannotBypass = (s) => (s.kind === 'classic'
    ? prot?.enforce_admins?.enabled === true && (!s.pr || allowancesEmpty)
    : rulesets.get(s.id)?.current_user_can_bypass === 'never');
  const missing = [];
  for (const k of ['a', 'b']) if (!sources[k].length) missing.push(CONTAINMENT_ITEMS[k]);
  if (['a', 'b', 'd'].some((k) => sources[k].length && !sources[k].some(cannotBypass))) missing.push(CONTAINMENT_ITEMS.c);
  if (!sources.d.length) missing.push(CONTAINMENT_ITEMS.d);
  if (rulesError) missing.push(`the branch rules, which could not be read (${oneLine(rulesError, 120)})`);
  if (protectionError) missing.push(`the branch protection, which could not be read (${oneLine(protectionError, 120)})`);
  return { level: missing.length ? 'advisory' : 'enforced', missing };
}

/** Every page of a list endpoint (Link rel="next"), or throws with the HTTP status. */
async function listPages(ctx, route) {
  const out = [];
  let next = `${route}${route.includes('?') ? '&' : '?'}per_page=100`;
  for (let page = 0; page < MAX_PAGES && next; page++) {
    const r = await apiGet(ctx, next);
    if (r.status !== 200 || !Array.isArray(r.json)) throw new Error(`HTTP ${r.status}${r.json?.message ? `: ${oneLine(r.json.message, 80)}` : ''}`);
    out.push(...r.json);
    next = nextLink(r.headers?.link);
  }
  if (next) throw new Error(`more than ${MAX_PAGES} pages`);
  return out;
}

/**
 * Read the default branch's rules, rulesets and classic protection, and the repository's visibility, through gh
 * (Infrastructure § 1). → { level, lines }: the level written to `containment:`, and the C1 and C2 lines to print.
 * Every read that fails makes the level lower, never higher.
 */
async function detectContainment(ctx, { def, tip, repoJson }) {
  const wf = await blobAt(ctx.top, ctx.env, tip, GUARD_WORKFLOW);
  const input = { workflow: Boolean(wf && wf.type === 'blob' && wf.mode === '100644'), rules: [], rulesets: new Map(), protection: null };
  if (input.workflow) {
    const branch = encodeURI(def);
    try { input.rules = await listPages(ctx, `/repos/${ctx.repo}/rules/branches/${branch}`); } catch (e) { input.rulesError = oneLine(e?.message || e, 120); }
    for (const id of new Set(input.rules.map((r) => r?.ruleset_id).filter((id) => Number.isSafeInteger(id) && id > 0))) {
      const r = await apiGet(ctx, `/repos/${ctx.repo}/rulesets/${id}?includes_parents=true`).catch(() => null);
      input.rulesets.set(id, r?.status === 200 && r.json && typeof r.json === 'object' ? r.json : null);
    }
    const p = await apiGet(ctx, `/repos/${ctx.repo}/branches/${branch}/protection`).catch((e) => ({ status: 0, error: e }));
    if (p.status === 200) input.protection = p.json;
    else if (p.status !== 404) input.protectionError = p.error ? oneLine(p.error.message, 120) : `HTTP ${p.status}`;
  }
  const { level, missing } = containmentLevel(input);
  const lines = [];
  if (level !== 'enforced') lines.push(C_MESSAGES.C1(level, missing.join('; ')));
  if (repoJson?.private !== true) lines.push(C_MESSAGES.C2());
  return { level, lines };
}

/**
 * NA-IG-4: the worktree's `.env` comes only from the committed `.env.example` blob at `commit` (never a working-tree file,
 * never `.env`, `.env.local` or any other `.env*`, never through a symlink). → the lines to print (C3 and any warning).
 */
async function envFromExample(ctx, worktree, commit) {
  const ex = await blobAt(ctx.top, ctx.env, commit, '.env.example');
  if (isLink(path.join(worktree, '.env'))) throw refuse('env_symlink', 'the commit holds .env as a symlink, which could read real credentials into the worktree (NA-IG-4)');
  if (!ex) return [];
  if (ex.type !== 'blob' || ex.mode !== '100644') return [`skipped .env.example: it is not a regular file at ${commit.slice(0, 12)} (mode ${ex.mode}); no .env was written`];
  const target = path.join(worktree, '.env');
  if (isLink(target)) throw refuse('env_symlink', `the commit holds .env as a symlink, which could read real credentials into the worktree (NA-IG-4); nothing was copied`);
  if (fs.existsSync(target)) return ['warning: the commit holds a .env of its own (not from .env.example); nothing was copied over it'];
  const blob = await runGit(['cat-file', 'blob', ex.sha], { cwd: ctx.top, env: ctx.env, buffer: true });
  if (blob.code !== 0) throw failed('git_failed', `reading .env.example: ${oneLine(blob.stderr)}`);
  fs.writeFileSync(target, blob.stdout, { flag: 'wx', mode: 0o600 });
  const lines = [C_MESSAGES.C3()];
  // check-ignore refuses literal pathspecs; the path is this script's own constant. Exit 0: ignored; 1: not; else unknown.
  const { GIT_LITERAL_PATHSPECS: _drop, ...plainEnv } = ctx.env;
  const ignored = await runGit(['check-ignore', '-q', '--', '.env'], { cwd: worktree, env: plainEnv, literal: false });
  if (ignored.code !== 0) lines.push('warning: .env is not ignored here, and explore-checkpoint refuses to push it; add .env to .gitignore before the first checkpoint');
  return lines;
}

// ---------------------------------------------------------------------------------------------
// The spec: validation and stamping
// ---------------------------------------------------------------------------------------------

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

/**
 * The branch a spec names, checked against its tier and slug: spike/<slug> for X, proto/<slug> for P, or
 * <prefix>/<fleet>/<slug> when FLEET_ID names that fleet. → the branch, or throws a refusal.
 */
export function expectedBranch(frontmatter, slug, fleet = '') {
  const kind = KINDS[frontmatter.tier];
  if (!kind) throw refuse('tier_not_exploration', `tier is ${JSON.stringify(oneLine(frontmatter.tier, 20))}; explore-start starts tier X (spike) or tier P (prototype)`);
  const want = fleet ? `${kind.prefix}/${fleet}/${slug}` : `${kind.prefix}/${slug}`;
  const branch = frontmatter.branch;
  if (typeof branch !== 'string' || !BRANCH_RE.test(branch)) {
    throw refuse('invalid_branch', `branch: ${JSON.stringify(oneLine(branch, 120))} must match ${BRANCH_RE.source}`);
  }
  if (branch !== want) throw refuse('invalid_branch', `branch: ${branch} must be ${want} for a tier ${frontmatter.tier} spec at docs/specs/${slug}.md`);
  return branch;
}

/**
 * Add `started_at` and `containment` to the frontmatter (after `timebox:`, else before the closing `---`), and check
 * the result: exactly the bytes that will be committed. Refuses a spec that already carries either key (only this
 * script writes them), any status but active, duplicate keys and an invalid frontmatter. → { text, frontmatter }.
 */
export function stamp(text, { startedAt, containment }) {
  const m = FRONTMATTER_RE.exec(text);
  if (!m) throw refuse('frontmatter_missing', 'the spec has no frontmatter (a --- block on the first line)');
  const before = parseSpecFrontmatter(text).frontmatter;
  if ((before[DUPLICATE_KEYS] ?? []).length) throw refuse('duplicate_frontmatter_key', `${before[DUPLICATE_KEYS].join(', ')} set more than once`);
  if (before.started_at !== undefined) throw refuse('already_started', 'started_at is set: this spec was started already (resume it with --resume <slug>); only explore-start writes started_at');
  if (before.containment !== undefined) throw refuse('already_started', 'containment is set; only explore-start writes it');
  if (before.status !== 'active') throw refuse('status_not_active', `status is ${JSON.stringify(oneLine(before.status, 40))}; a spike or prototype starts as status: active`);
  const eol = m[0].includes('\r\n') ? '\r\n' : '\n';
  const start = m[0].indexOf('\n') + 1;
  const block = m[1];
  const lines = block.split(/\r?\n/);
  const at = lines.findIndex((l) => /^timebox\s*:/.test(l));
  const add = [`started_at: ${startedAt}`, `containment: ${containment}`];
  lines.splice(at === -1 ? lines.length : at + 1, 0, ...add);
  const out = text.slice(0, start) + lines.join(eol) + text.slice(start + block.length);
  const { frontmatter } = parseSpecFrontmatter(out);
  if (frontmatter.started_at !== startedAt || frontmatter.containment !== containment) throw refuse('frontmatter_invalid', 'the stamped keys do not read back');
  const v = validateSpecFrontmatter(frontmatter);
  if (!v.ok) throw refuse('frontmatter_invalid', `the frontmatter is invalid:\n${v.errors.map((e) => `  - ${e}`).join('\n')}`);
  return { text: out, frontmatter };
}

/** An ISO instant to the second, from the clock. */
const nowInstant = (now = Date.now()) => new Date(now).toISOString().replace(/\.\d{3}Z$/, 'Z');

// ---------------------------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------------------------

/** Remove the draft from the main checkout: only an untracked regular file, only the very file that was read. */
async function removeDraft(ctx, rel, read) {
  const tracked = await runGit(['ls-files', '-z', '--', rel], { cwd: ctx.top, env: ctx.env });
  if (tracked.code !== 0 || tracked.stdout.length > 0) return `kept ${rel}: it is tracked in this checkout`;
  const abs = path.join(ctx.top, rel);
  let st;
  try { st = fs.lstatSync(abs); } catch { return null; }
  if (!st.isFile() || st.dev !== read.dev || st.ino !== read.ino) return `kept ${rel}: it changed since it was read`;
  fs.unlinkSync(abs);
  return `moved ${rel} out of this checkout into the worktree`;
}

/** Undo a half-made start: the worktree (if this run created it) and the local branch (if this run created it). */
async function rollback(ctx, { worktree, branch }) {
  if (worktree) {
    await runGit(['worktree', 'remove', '--force', '--', worktree], { cwd: ctx.top, env: ctx.env });
    await runGit(['worktree', 'prune'], { cwd: ctx.top, env: ctx.env });
  }
  if (branch) await runGit(['branch', '-D', '--', branch], { cwd: ctx.top, env: ctx.env });
}

/** The commit identity for plumbing commits: the caller's, else an engsys one (commit-tree needs some identity). */
async function identityEnv(ctx) {
  const ident = await runGit(['var', 'GIT_AUTHOR_IDENT'], { cwd: ctx.top, env: ctx.env });
  return ident.code === 0 ? {} : { GIT_AUTHOR_NAME: 'engsys explore-start', GIT_AUTHOR_EMAIL: 'explore-start@engsys.invalid', GIT_COMMITTER_NAME: 'engsys explore-start', GIT_COMMITTER_EMAIL: 'explore-start@engsys.invalid' };
}

/** Push `sha` to refs/heads/<branch>, create-only (the lease expects no such branch). → { ok, stderr }. */
async function pushCreate(ctx, cwd, sha, branch) {
  const ref = `refs/heads/${branch}`;
  const r = await runGit(['push', '--porcelain', `--force-with-lease=${ref}:`, 'origin', `${sha}:${ref}`], { cwd, env: ctx.env, timeout: 600000 });
  return { ok: r.code === 0, stderr: r.stderr, stdout: r.stdout };
}

/** K1 (Product § 9), from the fields of the `started` line. `kind` is a KINDS entry. */
export function k1(kind, slug, worktree, branch, timebox) {
  return `Started ${kind.word} ${slug} in ${worktree} on ${branch}. Timebox ${timebox}. Resume with /${kind.cmd} ${slug}.`;
}

/** Printed once per spike, at its start (AI section, "Model and effort"). */
export const EFFORT_LINE = 'A spike rarely needs high reasoning effort: you may lower it for this session now.';

/**
 * Printed above the lines a session relays when a start finishes (C1 to C3, the effort line, K1). In the W5 and W6
 * walkthroughs, and in headless reruns with a request for text before the next tool call, sessions went from the
 * `started` line straight to their next tool call; so the request also allows the top of the reply that ends the turn.
 */
export const RELAY_LINE = 'Open your next reply to the operator with the lines from here to the started line, verbatim, as text before any other tool call or else atop the reply that ends your turn:';

/** K5 (Product § 9). */
export function k5(branch, gitError, cmd, slug) {
  return `Could not push ${branch}: ${oneLine(gitError, 400) || 'git push failed'}. The spec must be on the remote before exploring. Fix access and re-run /${cmd} ${slug}.`;
}

async function start(ctx, argvPath) {
  // --- 1. local validation: nothing below touches the network, git state or gh until all of it passes ---
  const slug = slugOfSpecPath(argvPath);
  if (!slug) throw refuse('invalid_spec_path', `${JSON.stringify(oneLine(argvPath, 120))} must be docs/specs/<slug>.md (relative to the repository's top level; a slug is lowercase letters, digits and hyphens)`);
  const rel = `docs/specs/${slug}.md`;
  const fleet = (ctx.env.FLEET_ID ?? '').trim();
  if (fleet && !FLEET_ID_RE.test(fleet)) throw refuse('invalid_fleet_id', `FLEET_ID ${JSON.stringify(oneLine(fleet, 40))} must match ${FLEET_ID_RE.source}`);

  const top = await runGit(['rev-parse', '--show-toplevel'], { cwd: ctx.cwd, env: ctx.env });
  if (top.code !== 0 || !top.stdout.trim()) throw refuse('not_a_checkout', `${ctx.cwd} is not inside a git checkout`);
  ctx.top = top.stdout.trim();

  const read = readSpecFile(ctx.top, rel);
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(read.bytes); } catch { throw refuse('invalid_spec_content', `${rel} is not valid UTF-8`); }
  if (text.includes('\0')) throw refuse('invalid_spec_content', `${rel} holds a NUL byte`);
  const { frontmatter: fm0 } = parseSpecFrontmatter(text);
  const branch = expectedBranch(fm0, slug, fleet);
  const kind = KINDS[fm0.tier];
  // K1 and the timebox report read it: a spike or prototype without one would start with "Timebox undefined".
  if (typeof fm0.timebox !== 'string' || !TIMEBOX_RE.test(fm0.timebox)) throw refuse('invalid_timebox', `timebox: ${JSON.stringify(oneLine(fm0.timebox, 40))} must match ${TIMEBOX_RE.source} (the template's default is ${kind.word === 'spike' ? '90m' : '1d'})`);
  const fmt = await runGit(['check-ref-format', '--branch', branch], { cwd: ctx.top, env: ctx.env });
  if (fmt.code !== 0) throw refuse('invalid_branch', `${branch} is not a valid branch name (git check-ref-format --branch)`);
  // A trial stamp: every frontmatter refusal (already started, not active, invalid) happens before anything is created.
  stamp(text, { startedAt: nowInstant(), containment: 'convention' });

  const tracked = await runGit(['ls-files', '-z', '--', rel], { cwd: ctx.top, env: ctx.env });
  if (tracked.code !== 0 || tracked.stdout.length > 0) throw refuse('spec_tracked', `${rel} is tracked in this checkout; a spike or prototype starts from an untracked draft`);
  const worktree = path.join(path.dirname(ctx.top), 'worktrees', `${kind.prefix}-${slug}`);
  if (fs.existsSync(worktree) || isLink(worktree)) throw refuse('worktree_exists', `${worktree} already exists; resume with --resume ${slug}, or remove it`);
  if (await localBranch(ctx, branch)) throw refuse('branch_exists', `the local branch ${branch} already exists; resume it with --resume ${slug}`);

  // --- 2. origin, the default branch (from the API) and the slug's uniqueness ---
  await checkOrigin(ctx);
  const { def, tip, repoJson } = await defaultBranchTip(ctx);
  await fetchCommit(ctx, tip, `the tip of ${def}`);
  if (await blobAt(ctx.top, ctx.env, tip, rel)) throw refuse('slug_taken', `${rel} already exists on ${def}; pick another slug (append -2)`);
  const candidates = Object.values(KINDS).map((k) => `refs/heads/${fleet ? `${k.prefix}/${fleet}` : k.prefix}/${slug}`);
  const onOrigin = await lsRemote(ctx, candidates);
  if (onOrigin.size > 0) throw refuse('branch_exists', `${[...onOrigin.keys()].map((r) => r.replace('refs/heads/', '')).join(' and ')} already exists on origin; resume it with --resume ${slug}, or pick another slug (append -2)`);

  // --- 3. the containment level, the stamp, the secret scan and the commit, by plumbing ---
  const containment = await detectContainment(ctx, { def, tip, repoJson });
  const startedAt = nowInstant();
  const { text: stamped } = stamp(text, { startedAt, containment: containment.level });
  const bytes = Buffer.from(stamped, 'utf8');
  await scanSecrets(ctx, bytes, slug);
  const index = path.join(ctx.work, 'index');
  await gitOk(ctx, ['read-tree', `${tip}^{tree}`], 'reading the default branch tree into a private index', { index });
  const blob = (await gitOk(ctx, ['hash-object', '-w', '--stdin', '--no-filters'], 'writing the spec blob', { input: bytes })).trim();
  await gitOk(ctx, ['update-index', '--add', '--cacheinfo', `100644,${blob},${rel}`], 'placing the spec in the private index', { index });
  const tree = (await gitOk(ctx, ['write-tree'], 'writing the tree', { index })).trim();
  const message = `spec(${slug}): open ${kind.word} spec`;
  const idEnv = await identityEnv(ctx);
  const commit = (await gitOk({ ...ctx, env: { ...ctx.env, ...idEnv } }, ['-c', 'commit.gpgsign=false', 'commit-tree', tree, '-p', tip, '-m', message], 'writing the spec-first commit')).trim();
  if (!SHA_RE.test(commit)) throw failed('git_failed', 'commit-tree did not answer a commit');
  const shape = await gitOk(ctx, ['diff-tree', '-r', '--no-renames', '--no-commit-id', '--name-only', '-z', tip, commit], 'checking the commit');
  if (shape.split('\0').filter(Boolean).join('\n') !== rel) throw failed('commit_shape', `the spec-first commit changes ${oneLine(shape.replace(/\0/g, ' '))}, not only ${rel}`);

  // --- 4. the worktree, hooks off: no project hook and no bootstrap env sync runs while it is set up ---
  fs.mkdirSync(path.dirname(worktree), { recursive: true });
  // Filters are not hooks: with git-lfs configured, the checkout would fetch from the URL a branch's .lfsconfig names.
  const add = await runGit(['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--no-track', '-b', branch, '--', worktree, commit], { cwd: ctx.top, env: { ...ctx.env, GIT_LFS_SKIP_SMUDGE: '1' } });
  if (add.code !== 0) {
    await rollback(ctx, { branch: (await localBranch(ctx, branch)) === commit ? branch : null });
    throw failed('worktree_failed', `git worktree add ${worktree}: ${oneLine(add.stderr)}`);
  }
  try {
    const head = await runGit(['rev-parse', 'HEAD'], { cwd: worktree, env: ctx.env });
    if (head.stdout.trim() !== commit) throw failed('worktree_failed', `${worktree} is not at the spec-first commit`);
  } catch (e) {
    await rollback(ctx, { worktree, branch });
    throw e;
  }

  // --- 5. .env from .env.example only (NA-IG-4); the draft leaves this checkout; the push ---
  let envLines;
  try {
    envLines = await envFromExample(ctx, worktree, commit);
  } catch (e) {
    await rollback(ctx, { worktree, branch });
    throw e;
  }
  const moved = await removeDraft(ctx, rel, read);
  if (moved) ctx.out.write(`${moved}\n`);
  const push = await pushCreate(ctx, worktree, commit, branch);
  const fields = `kind=${kind.word} slug=${slug} branch=${branch} worktree=${worktree} commit=${commit} timebox=${fm0.timebox} containment=${containment.level}`;
  if (!push.ok) {
    for (const l of [...containment.lines, ...envLines]) ctx.out.write(`${l}\n`);
    ctx.err.write(`${k5(branch, pushError(push), kind.cmd, slug)}\n`);
    ctx.out.write(`not_pushed ${fields}\n`);
    return EXIT.PUSH_FAILED;
  }
  ctx.out.write(`pushed ${branch} (${commit.slice(0, 12)}) on ${tip.slice(0, 12)} of ${def}\n`);
  ctx.out.write(`${RELAY_LINE}\n`);
  for (const l of [...containment.lines, ...envLines]) ctx.out.write(`${l}\n`);
  if (kind === KINDS.X) ctx.out.write(`${EFFORT_LINE}\n`);
  ctx.out.write(`${k1(kind, slug, worktree, branch, fm0.timebox)}\n`);
  ctx.out.write(`started ${fields}\n`);
  return EXIT.OK;
}

/**
 * What a failed push says, in one line: the remote's own lines, the porcelain rejection reason (stdout), then git's
 * error or fatal line. Progress, `To <url>` and hints are left out.
 */
export function pushError({ stderr, stdout }) {
  const err = String(stderr ?? '').split('\n').map((l) => l.trim()).filter((l) => l && !/^To /.test(l) && !/^hint:/.test(l));
  const remote = err.filter((l) => /^remote:\s*\S/.test(l)).map((l) => l.replace(/^remote:\s*/, '')).slice(0, 3);
  const rejected = String(stdout ?? '').split('\n').filter((l) => l.startsWith('!\t')).map((l) => l.split('\t').slice(2).join(' ').trim()).filter(Boolean);
  const fatal = err.filter((l) => /^(error|fatal):/.test(l)).slice(0, 1);
  const parts = [...remote, ...rejected, ...fatal];
  return parts.length ? parts.join('; ') : (err.at(-1) ?? '');
}

function isLink(p) {
  try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; }
}

// ---------------------------------------------------------------------------------------------
// Resume
// ---------------------------------------------------------------------------------------------

/**
 * The credential findings among `changed` (paths `commit` changes against its merge base): credential file names that
 * `commit` holds, and any `.env*` name that `commit` holds as a symlink (mode 120000), `.env.example` included, since a
 * linked `.env.example` reads whatever it points at.
 */
async function credentialFindings(ctx, commit, changed) {
  const out = [];
  for (const p of changed) {
    if (!isCredentialFile(p) && !isEnvName(p)) continue;
    const b = await blobAt(ctx.top, ctx.env, commit, p);
    if (!b) continue; // deleted: nothing is pushed or checked out
    if (isCredentialFile(p) || b.mode === '120000') out.push(p);
  }
  return out;
}

/**
 * Refuse, naming them, the control paths `tip` changes against its merge base with the default tip. `roots` are the
 * worktree paths the branch is (or will be) checked out at, against which an absolute core.hooksPath is read.
 */
async function checkControlPaths(ctx, tip, defTip, branch, roots) {
  const changed = await changedSinceMergeBase(ctx.top, ctx.env, defTip, tip);
  const hooksDir = await configuredHooksDir(ctx.top, ctx.env, roots);
  const bad = changed.filter((p) => isControlPath(p, hooksDir));
  if (bad.length) {
    throw refuse('control_path', `${branch} (${tip.slice(0, 12)}) changes control paths (NA-IG-8), so it is not checked out: ${bad.map((p) => JSON.stringify(oneLine(p, 200))).join(', ')}. Nothing was created.`);
  }
  return changed;
}

async function resume(ctx, slug) {
  if (!SLUG_RE.test(String(slug ?? ''))) throw refuse('invalid_slug', `${JSON.stringify(oneLine(slug, 80))} is not a slug (${SLUG_RE.source})`);
  const fleet = (ctx.env.FLEET_ID ?? '').trim();
  if (fleet && !FLEET_ID_RE.test(fleet)) throw refuse('invalid_fleet_id', `FLEET_ID ${JSON.stringify(oneLine(fleet, 40))} must match ${FLEET_ID_RE.source}`);
  const top = await runGit(['rev-parse', '--show-toplevel'], { cwd: ctx.cwd, env: ctx.env });
  if (top.code !== 0 || !top.stdout.trim()) throw refuse('not_a_checkout', `${ctx.cwd} is not inside a git checkout`);
  ctx.top = top.stdout.trim();
  const rel = `docs/specs/${slug}.md`;

  await checkOrigin(ctx);
  const { def, tip: defTip, repoJson } = await defaultBranchTip(ctx);
  await fetchCommit(ctx, defTip, `the tip of ${def}`);
  const branches = Object.values(KINDS).map((k) => ({ kind: k, branch: fleet ? `${k.prefix}/${fleet}/${slug}` : `${k.prefix}/${slug}` }));
  const onOrigin = await lsRemote(ctx, branches.map((b) => `refs/heads/${b.branch}`));
  const remote = branches.filter((b) => onOrigin.has(`refs/heads/${b.branch}`));
  if (remote.length > 1) throw refuse('ambiguous_slug', `both ${remote.map((b) => b.branch).join(' and ')} exist on origin; resume cannot tell which`);
  const containment = await detectContainment(ctx, { def, tip: defTip, repoJson });

  if (remote.length === 1) {
    const { kind, branch } = remote[0];
    const tip = onOrigin.get(`refs/heads/${branch}`);
    await fetchCommit(ctx, tip, `the tip of ${branch}`);
    const worktree = path.join(path.dirname(ctx.top), 'worktrees', `${kind.prefix}-${slug}`);
    const existing = await worktreeFor(ctx.top, ctx.env, branch);
    // NA-IG-8 and NA-IG-4: the checks run on the origin tip BEFORE anything is checked out.
    const changed = await checkControlPaths(ctx, tip, defTip, branch, [worktree, existing]);
    const creds = await credentialFindings(ctx, tip, changed);
    if (creds.length) throw refuse('credential_file', `${branch} (${tip.slice(0, 12)}) adds credential files, so it is not checked out: ${creds.map((p) => JSON.stringify(oneLine(p, 200))).join(', ')}. Nothing was created.`);
    const outward = await outwardSymlinks(ctx.top, ctx.env, tip, changed);
    if (outward.length) throw refuse('outward_symlink', `${branch} (${tip.slice(0, 12)}) adds symlinks whose target is absolute or leaves the worktree, so it is not checked out: ${outward.map((p) => JSON.stringify(oneLine(p, 200))).join(', ')}. Nothing was created.`);
    const spec = await blobAt(ctx.top, ctx.env, tip, rel);
    if (!spec || spec.mode !== '100644' || spec.type !== 'blob') throw refuse('spec_missing', `${branch} has no regular file ${rel} at ${tip.slice(0, 12)}; it is not a spike or prototype branch this script made`);
    const fields = `kind=${kind.word} slug=${slug} branch=${branch} worktree=${existing ?? worktree} tip=${tip} containment=${containment.level}`;
    if (existing) {
      const local = await localBranch(ctx, branch);
      ctx.out.write(`the worktree ${existing} is already checked out on ${branch}${local === tip ? ', at the origin tip' : ` at ${String(local).slice(0, 12)}, origin is at ${tip.slice(0, 12)}`}; nothing was created\n`);
      for (const l of containment.lines) ctx.out.write(`${l}\n`);
      ctx.out.write(`resumed ${fields}\n`);
      return EXIT.OK;
    }
    if (fs.existsSync(worktree) || isLink(worktree)) throw refuse('worktree_exists', `${worktree} exists but is not a worktree on ${branch}; move it aside and re-run`);
    const local = await localBranch(ctx, branch);
    if (local && local !== tip) throw refuse('local_branch_differs', `the local branch ${branch} is at ${local.slice(0, 12)}, origin at ${tip.slice(0, 12)}; resume will not discard local commits. Push or remove the local branch, then re-run.`);
    fs.mkdirSync(path.dirname(worktree), { recursive: true });
    const args = local ? ['worktree', 'add', '--', worktree, branch] : ['worktree', 'add', '--no-track', '-b', branch, '--', worktree, tip];
    const add = await runGit(['-c', 'core.hooksPath=/dev/null', ...args], { cwd: ctx.top, env: { ...ctx.env, GIT_LFS_SKIP_SMUDGE: '1' } });
    if (add.code !== 0) {
      if (!local) await rollback(ctx, { branch: (await localBranch(ctx, branch)) === tip ? branch : null });
      throw failed('worktree_failed', `git worktree add ${worktree}: ${oneLine(add.stderr)}`);
    }
    let envLines;
    try {
      envLines = await envFromExample(ctx, worktree, tip);
    } catch (e) {
      await rollback(ctx, { worktree, branch: local ? null : branch });
      throw e;
    }
    for (const l of [...containment.lines, ...envLines]) ctx.out.write(`${l}\n`);
    ctx.out.write(`re-created ${worktree} on ${branch} at the origin tip ${tip.slice(0, 12)}\n`);
    ctx.out.write(`resumed ${fields}\n`);
    return EXIT.OK;
  }

  // Not on origin: the K5 case, where the first push failed. The local branch and its worktree hold the spec-first commit.
  const local = [];
  for (const b of branches) {
    const sha = await localBranch(ctx, b.branch);
    if (sha) local.push({ ...b, tip: sha });
  }
  if (local.length === 0) throw refuse('nothing_to_resume', `neither origin nor this clone has ${branches.map((b) => b.branch).join(' or ')}; start a new one from a spec`);
  if (local.length > 1) throw refuse('ambiguous_slug', `both ${local.map((b) => b.branch).join(' and ')} exist locally; resume cannot tell which`);
  const [{ kind, branch, tip }] = local;
  const worktree = await worktreeFor(ctx.top, ctx.env, branch);
  if (!worktree) throw refuse('worktree_missing', `${branch} exists only locally and no worktree is on it; it cannot be a spec-first commit that failed to push`);
  const spec = await blobAt(ctx.top, ctx.env, tip, rel);
  if (!spec || spec.mode !== '100644') throw refuse('spec_missing', `${branch} has no regular file ${rel} at ${tip.slice(0, 12)}`);
  // Every commit about to be pushed is checked, not only the tip's tree: a file added and later removed is still in history.
  const rev = await runGit(['rev-list', `${defTip}..${tip}`], { cwd: ctx.top, env: ctx.env });
  if (rev.code !== 0) throw failed('git_failed', `listing the commits of ${branch}: ${oneLine(rev.stderr)}`);
  for (const c of rev.stdout.split('\n').map((x) => x.trim()).filter(Boolean)) {
    const changed = await checkControlPaths(ctx, c, defTip, branch, [worktree]);
    const creds = await credentialFindings(ctx, c, changed);
    if (creds.length) throw refuse('credential_file', `${branch} (commit ${c.slice(0, 12)}) adds credential files, so it is not pushed: ${creds.map((p) => JSON.stringify(oneLine(p, 200))).join(', ')}`);
    const outward = await outwardSymlinks(ctx.top, ctx.env, c, changed);
    if (outward.length) throw refuse('outward_symlink', `${branch} (commit ${c.slice(0, 12)}) adds symlinks whose target is absolute or leaves the worktree, so it is not pushed: ${outward.map((p) => JSON.stringify(oneLine(p, 200))).join(', ')}`);
  }
  const push = await pushCreate(ctx, worktree, tip, branch);
  const fields = `kind=${kind.word} slug=${slug} branch=${branch} worktree=${worktree} tip=${tip} containment=${containment.level}`;
  if (!push.ok) {
    ctx.err.write(`${k5(branch, pushError(push), kind.cmd, slug)}\n`);
    ctx.out.write(`not_pushed ${fields}\n`);
    return EXIT.PUSH_FAILED;
  }
  ctx.out.write(`pushed ${branch} (${tip.slice(0, 12)}): the spec-first push that failed before\n`);
  ctx.out.write(`${RELAY_LINE}\n`);
  for (const l of containment.lines) ctx.out.write(`${l}\n`);
  // The start finishes here, so this run prints what a start that pushed would have (#491), from the committed spec.
  const blob = await runGit(['cat-file', 'blob', spec.sha], { cwd: ctx.top, env: ctx.env });
  const timebox = parseSpecFrontmatter(blob.code === 0 ? blob.stdout : '').frontmatter.timebox;
  if (kind === KINDS.X) ctx.out.write(`${EFFORT_LINE}\n`);
  ctx.out.write(`${k1(kind, slug, worktree, branch, typeof timebox === 'string' && TIMEBOX_RE.test(timebox) ? timebox : '?')}\n`);
  ctx.out.write(`resumed ${fields}\n`);
  return EXIT.OK;
}

// ---------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------

export async function main(argv, { out = process.stdout, err = process.stderr, env = process.env, cwd = process.cwd() } = {}) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, strict: true, options: { repo: { type: 'string' }, resume: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
  } catch (e) {
    err.write(`usage: ${oneLine(e.message)}\n${USAGE}`);
    return EXIT.USAGE;
  }
  const { values, positionals } = parsed;
  if (values.help) { out.write(USAGE); return EXIT.OK; }
  const resuming = values.resume !== undefined;
  if (resuming ? positionals.length !== 0 : positionals.length !== 1) {
    err.write(`usage: ${resuming ? '--resume takes a slug and no spec path' : 'exactly one spec path is required'}\n${USAGE}`);
    return EXIT.USAGE;
  }
  if (values.repo === undefined || values.repo === '') { err.write(`repo_required: --repo owner/name is required; the repository is never inferred from the clone\n${USAGE}`); return EXIT.USAGE; }
  if (!REPO_RE.test(values.repo) || /\/\.\.?$/.test(values.repo)) { err.write(`invalid_repo: --repo must be owner/name, got ${JSON.stringify(oneLine(values.repo, 120))}\n`); return EXIT.USAGE; }

  const ghBin = resolveGh(env);
  const tEnv = toolEnv(env);
  const ctx = {
    repo: values.repo, env, cwd, out, err, gh: ghBin, toolEnv: tEnv,
    api: ghApiClient({ gh: ghRunner({ bin: ghBin, env: tEnv }) }),
    work: fs.mkdtempSync(path.join(os.tmpdir(), 'explore-start-')),
  };
  try {
    fs.chmodSync(ctx.work, 0o700);
    return resuming ? await resume(ctx, values.resume) : await start(ctx, positionals[0]);
  } catch (e) {
    if (e instanceof StartError || (e && typeof e.exitCode === 'number' && typeof e.token === 'string')) {
      err.write(`${e.token}: ${e.detail}\n`);
      return e.exitCode;
    }
    err.write(`unexpected_error: ${oneLine(e?.message || e)}\n`);
    return EXIT.FAILED;
  } finally {
    fs.rmSync(ctx.work, { recursive: true, force: true });
  }
}

if (isMainEntry(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
