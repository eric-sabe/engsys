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
//   3. stamps started_at (the clock) and containment, and builds ONE commit on the default tip holding only the spec
//      (`spec(<slug>): open <kind> spec`), by plumbing in a private index, with gitleaks on the blob;
//   4. creates worktree ../worktrees/<spike|proto>-<slug> on the new branch at that commit, with hooks off, so no
//      project hook (and no bootstrap env sync) runs while it is set up;
//   5. removes the draft from the main checkout (only the very file it read, only while untracked) and pushes the
//      commit, create-only. A failed push prints K5 and keeps the worktree and the local branch: --resume retries it.
// It never copies env files and never runs the bootstrap's env sync.
//
// Resume (--resume <slug>). Fetches the branch from origin and runs the control-path check (Architecture § 5) on its
// tip against the merge base with the default branch BEFORE `git worktree add`: a branch that adds, changes or
// deletes a control path is refused, naming the paths, and nothing is checked out (a resumed worktree would run the
// branch's own hooks). Then it re-creates the worktree at the origin tip. If the branch exists only locally (the K5
// case), it checks that tip the same way and retries the push first.
//
// Exit codes: 0 started or resumed; 1 refused (nothing was created or changed); 2 usage; 4 a git or gh failure after
// validation (anything created was rolled back); 5 the push failed (K5): the worktree and the local branch are kept.
// The last stdout line is `started ...` or `resumed ...` with key=value fields.
//
// NA-IG-10: every git and gh spawn is execFile with an argument array; git always gets scrubbedGitEnv(), replace refs
// off, literal pathspecs and `core.fsmonitor=false`; nothing reaches a shell string.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_BRANCH_RE } from '../lib/contract-check.mjs';
import { ghApiClient } from '../lib/gate-check.mjs';
import { scrubbedGitEnv } from '../lib/git-env.mjs';
import { isMainEntry } from '../lib/is-main.mjs';
import { REPO_RE, ghRunner, resolveGh } from '../lib/issue-contract.mjs';
import { BRANCH_RE, DUPLICATE_KEYS, SLUG_RE, parseSpecFrontmatter, validateSpecFrontmatter } from '../lib/spec-slice.mjs';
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

/**
 * The control paths of Architecture § 5 (NA-IG-8), root-relative. A spike/ or proto/ branch must not add, modify or
 * delete one. `dirs` match the first path segment (the bare name too: a file named `.github` replaces the directory);
 * `files` match the whole root-level path. Compared case-insensitively, because a case-insensitive disk makes
 * `.Husky/` the same directory as `.husky/`. The same list as the pre-push hook's (core/templates/repo-gates/husky/
 * pre-push), which tests/intent-gradient.test.mjs pins. explore-checkpoint.mjs imports it; nothing keeps a copy.
 */
export const CONTROL_PATHS = Object.freeze({
  dirs: Object.freeze(['.github', '.husky', '.githooks', '.claude', '.agents', '.circleci']),
  files: Object.freeze(['.mcp.json', 'claude.md', 'agents.md', '.gitlab-ci.yml']),
});

/**
 * The credential files of Architecture § 5, matched on the basename at any depth, case-insensitively: `.env`, `.env.*`
 * other than `.env.example`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa*`, `credentials*.json`, `*service-account*.json`.
 * Kept beside the control-path list; explore-checkpoint.mjs checks both before every push.
 */
export const CREDENTIAL_FILES = Object.freeze(['.env', '.env.*', '*.pem', '*.key', '*.p12', '*.pfx', 'id_rsa*', 'credentials*.json', '*service-account*.json']);
export const CREDENTIAL_ALLOWED = Object.freeze(['.env.example']);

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

const lower = (p) => String(p ?? '').toLowerCase();

/** Is `p` (a root-relative path as git prints it) a control path? */
export function isControlPath(p) {
  const s = lower(p);
  const first = s.split('/')[0];
  return CONTROL_PATHS.dirs.includes(first) || CONTROL_PATHS.files.includes(s);
}

/** Does a basename (lowercase) match a pattern with `*` wildcards? Prefix, suffix and in-order substring tests only. */
function globName(name, pattern) {
  const parts = pattern.split('*');
  if (parts.length === 1) return name === pattern;
  if (!name.startsWith(parts[0])) return false;
  let at = parts[0].length;
  for (let i = 1; i < parts.length - 1; i++) {
    const j = name.indexOf(parts[i], at);
    if (j === -1) return false;
    at = j + parts[i].length;
  }
  const last = parts[parts.length - 1];
  return name.length - last.length >= at && name.endsWith(last);
}

/** Is `p` a credential file (its basename, at any depth)? `.env.example` is not. */
export function isCredentialFile(p) {
  const base = lower(p).split('/').pop();
  if (CREDENTIAL_ALLOWED.includes(base)) return false;
  return CREDENTIAL_FILES.some((pat) => globName(base, pat));
}

// ---------------------------------------------------------------------------------------------
// Spawning (argv only, scrubbed environment)
// ---------------------------------------------------------------------------------------------

/**
 * Run git with `args` in `cwd`. Resolves { code, stdout, stderr } and never rejects. The environment is
 * scrubbedGitEnv() (no GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE ... from the caller), replace refs off and literal
 * pathspecs; `index` (a private index file) is set after the scrub. `core.fsmonitor=false` keeps a configured fsmonitor
 * command from running. `buffer` returns stdout as a Buffer (blob bytes).
 */
export function runGit(args, { cwd, env, index, input, timeout = 120000, buffer = false }) {
  return new Promise((resolve) => {
    const child = execFile('git', ['-c', 'core.fsmonitor=false', ...args], {
      cwd,
      env: { ...scrubbedGitEnv(env), GIT_NO_REPLACE_OBJECTS: '1', GIT_LITERAL_PATHSPECS: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', ...(index ? { GIT_INDEX_FILE: index } : {}) },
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
const toolEnv = (env) => ({ ...scrubbedGitEnv(env), GIT_NO_REPLACE_OBJECTS: '1' });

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

/** The level written to `containment:` and the C-lines printed with it. Completed by #349. */
async function detectContainment() {
  return { level: 'convention', lines: [] };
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
  const add = await runGit(['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--no-track', '-b', branch, '--', worktree, commit], { cwd: ctx.top, env: ctx.env });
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

  // --- 5. the draft leaves this checkout, then the push ---
  const moved = await removeDraft(ctx, rel, read);
  if (moved) ctx.out.write(`${moved}\n`);
  const push = await pushCreate(ctx, worktree, commit, branch);
  const fields = `kind=${kind.word} slug=${slug} branch=${branch} worktree=${worktree} commit=${commit} timebox=${fm0.timebox} containment=${containment.level}`;
  if (!push.ok) {
    ctx.err.write(`${k5(branch, pushError(push), kind.cmd, slug)}\n`);
    ctx.out.write(`not_pushed ${fields}\n`);
    return EXIT.PUSH_FAILED;
  }
  ctx.out.write(`pushed ${branch} (${commit.slice(0, 12)}) on ${tip.slice(0, 12)} of ${def}\n`);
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

/** Refuse, naming them, the control paths `tip` changes against its merge base with the default tip. */
async function checkControlPaths(ctx, tip, defTip, branch) {
  const changed = await changedSinceMergeBase(ctx.top, ctx.env, defTip, tip);
  const bad = changed.filter(isControlPath);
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
    // NA-IG-8: the check runs on the origin tip BEFORE anything is checked out.
    await checkControlPaths(ctx, tip, defTip, branch);
    const spec = await blobAt(ctx.top, ctx.env, tip, rel);
    if (!spec || spec.mode !== '100644' || spec.type !== 'blob') throw refuse('spec_missing', `${branch} has no regular file ${rel} at ${tip.slice(0, 12)}; it is not a spike or prototype branch this script made`);
    const worktree = path.join(path.dirname(ctx.top), 'worktrees', `${kind.prefix}-${slug}`);
    const existing = await worktreeFor(ctx.top, ctx.env, branch);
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
    const add = await runGit(['-c', 'core.hooksPath=/dev/null', ...args], { cwd: ctx.top, env: ctx.env });
    if (add.code !== 0) {
      if (!local) await rollback(ctx, { branch: (await localBranch(ctx, branch)) === tip ? branch : null });
      throw failed('worktree_failed', `git worktree add ${worktree}: ${oneLine(add.stderr)}`);
    }
    for (const l of containment.lines) ctx.out.write(`${l}\n`);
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
  const changed = await checkControlPaths(ctx, tip, defTip, branch);
  const creds = changed.filter(isCredentialFile);
  if (creds.length) throw refuse('credential_file', `${branch} adds credential files, so it is not pushed: ${creds.map((p) => JSON.stringify(oneLine(p, 200))).join(', ')}`);
  const push = await pushCreate(ctx, worktree, tip, branch);
  const fields = `kind=${kind.word} slug=${slug} branch=${branch} worktree=${worktree} tip=${tip} containment=${containment.level}`;
  if (!push.ok) {
    ctx.err.write(`${k5(branch, pushError(push), kind.cmd, slug)}\n`);
    ctx.out.write(`not_pushed ${fields}\n`);
    return EXIT.PUSH_FAILED;
  }
  for (const l of containment.lines) ctx.out.write(`${l}\n`);
  ctx.out.write(`pushed ${branch} (${tip.slice(0, 12)}): the spec-first push that failed before\n`);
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
