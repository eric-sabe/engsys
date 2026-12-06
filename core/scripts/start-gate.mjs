#!/usr/bin/env node
// start-gate.mjs — the one entry point of the /implement-issue start gate (NA-IG-6).
//
// Zero-dependency ESM, Node >= 20. Design: docs/specs/intent-gradient-universal-specs.md, Architecture § 4
// (the `start-gate.mjs` row), § 5 (Start gate) and Product § 9 (the `G` messages, "Who prints what").
//
// Exit codes are for scripts; the operator needs a sentence that says what to do next, and the model must not
// invent that sentence or skip the fetch. So this one script runs the whole gate:
//
//   node start-gate.mjs <n> --repo <owner/name>
//     1. validates <n> (digits only) and --repo (owner/name), and refuses anything else (exit 2) before any
//        git or gh call. --repo comes from the caller's task context or the fleet config, never from `origin`;
//     2. git fetch --no-tags origin (a tag fetched from origin must never stand in for a branch);
//     3. issue-contract.mjs fetch <n> --repo <owner/name>   (writes tmp/issue-<n>.json; its `warnings` are
//        printed on stderr, for example `operator_source_default`);
//     4. the default branch from the GitHub API (GET /repos/<owner/name>, `default_branch`), never from origin/HEAD,
//        resolved to a commit SHA from exactly refs/remotes/origin/<default> with replace refs off;
//     5. contract-check.mjs --phase start --spec-source git --base <that SHA> --issue-json tmp/issue-<n>.json
//
//   Exit 0 and silence when the issue passes. On contract-check exit 5 it looks up an open spec PR (head
//   `spec/<slug>` or `spec/<fleet>/<slug>`, the slug taken from the issue's spec_refs path) and prints `G1`
//   naming the PR, or `G1b`; exit 7 prints `G4`; exit 9 prints `G6`. Messages go to stderr and the exit code is
//   contract-check's. A failed fetch is exit 1, never 0. Exit 2 is bad arguments.
//
// `start-gate.mjs <n>... --repo <owner/name> --phase pr` is the Phase 3 (pre-push) check: the same fetch, trust
// decision and base resolution, then contract-check's pr phase against that base, all in this process with no file
// in between; it prints contract-check's JSON and exits with its code (see prPhase below).
//
// The gate is advisory (Architecture § 8): it only tells the session what to do next. The merge gate fetches
// and resolves its own copy of the issue and is the authority.
//
// NA-IG-10: every git, gh and node spawn is execFile with an argument array and scrubbedGitEnv() plus
// GIT_NO_REPLACE_OBJECTS=1; the issue number, repo, branch and slug are validated before they reach argv, and
// nothing reaches a shell string.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { DEFAULT_BRANCH_RE, verifyContract } from '../lib/contract-check.mjs';
import { ghApiClient } from '../lib/gate-check.mjs';
import { scrubbedGitEnv } from '../lib/git-env.mjs';
import { isMainEntry } from '../lib/is-main.mjs';
import { ISSUE_NUMBER_RE, REPO_RE, contractRecord, fetchIssue, ghRunner, resolveGh, warningRemedy, writeIssueDoc } from '../lib/issue-contract.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ISSUE_CONTRACT = path.join(HERE, '..', 'lib', 'issue-contract.mjs');
const CONTRACT_CHECK = path.join(HERE, '..', 'lib', 'contract-check.mjs');

/** A default-branch name safe to put in a ref (contract-check's rule, shared): see DEFAULT_BRANCH_RE. */
const BRANCH_RE = DEFAULT_BRANCH_RE;
/** A full commit SHA. */
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** A spec path as cited in `spec_refs`, and the slug it yields (the file name without `.md`). */
const SPEC_PATH_RE = /^docs\/specs\/(?:[A-Za-z0-9][A-Za-z0-9._-]*\/)*([A-Za-z0-9][A-Za-z0-9._-]*)\.md$/;
/** The fleet segment of `spec/<fleet>/<slug>`. */
const FLEET_SEGMENT = '[A-Za-z0-9][A-Za-z0-9._-]*';

const USAGE = `usage:
  start-gate.mjs <n> <n2>... --repo <owner/name> --phase pr
      The Phase 3 (pre-push) contract check for the batch: git fetch, each issue fetched and its trust decided,
      the default branch's commit resolved, then contract-check's pr phase (--spec-source git at that commit),
      all in one process with no file in between. Prints contract-check's JSON result and exits with its code.
  start-gate.mjs <n> --repo <owner/name>
      The /implement-issue start gate for issue <n>: git fetch, issue-contract.mjs fetch, then
      contract-check.mjs --phase start. --repo is required and comes from the caller's task context, never
      from origin. Silent and exit 0 when the issue may start; otherwise prints one message on stderr that
      says what to do next, and exits with contract-check's code (5 spec not on the default branch,
      7 no spec, 9 no trusted meta; 1 any other failure, including a failed fetch; 2 bad arguments).
  start-gate.mjs --help
`;

const MAX_BUFFER = 64 * 1024 * 1024;
const oneLine = (s, n = 300) => String(s ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, n);

/** The `G` messages (Product § 9). The text is the catalog's; CT-IG-11 keeps the two from drifting. */
export const MESSAGES = Object.freeze({
  G1: (n, pr) => `Spec PR #${pr} for #${n} is open, not merged. Merge it to approve the spec.`,
  G1b: (n, specPath, def) => `#${n} cites ${specPath}, which is not on ${def} and has no open PR. Re-run /spec #${n} or close the issue.`,
  G4: (n) => `#${n} has no spec. Run /spec #${n}.`,
  G6: (n) => `#${n} has no trusted engsys meta. Run /spec #${n}.`,
});

// ---------------------------------------------------------------------------------------------
// Spawning (argv only, scrubbed environment)
// ---------------------------------------------------------------------------------------------

/** Run `file args` and resolve { code, stdout, stderr } whatever happens; never rejects. */
/** The environment of every child: repo-location variables scrubbed, and `refs/replace/*` never honoured. */
const childEnv = (env) => ({ ...scrubbedGitEnv(env), GIT_NO_REPLACE_OBJECTS: '1' });

function run(file, args, { cwd, env, timeout = 120000 }) {
  return new Promise((resolve) => {
    execFile(file, args, { cwd, env: childEnv(env), encoding: 'utf8', timeout, maxBuffer: MAX_BUFFER }, (e, stdout, stderr) => {
      resolve({ code: e ? (Number.isInteger(e.code) ? e.code : 1) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? e?.message ?? '') });
    });
  });
}

const git = (cwd, args, env) => run('git', ['-C', cwd, ...args], { cwd, env, timeout: 120000 });

/**
 * The repository's default branch, from the GitHub API (GET /repos/<repo>), the way issue-contract reads it: never
 * from origin/HEAD or any other ref of the clone. → { branch } | { error }.
 */
async function defaultBranch({ repo, env }) {
  const api = ghApiClient({ gh: ghRunner({ bin: resolveGh(env), env: childEnv(env) }) });
  let branch;
  try {
    const { status, json } = await api.request('GET', `/repos/${repo}`);
    if (status !== 200) return { error: `GET /repos/${repo} gave HTTP ${status}` };
    branch = json?.default_branch;
  } catch (e) {
    return { error: oneLine(e?.message || e) };
  }
  if (typeof branch !== 'string' || !BRANCH_RE.test(branch)) return { error: `unusable default branch name ${JSON.stringify(oneLine(branch, 80))}` };
  return { branch };
}

/**
 * The commit of exactly refs/remotes/origin/<branch> (show-ref --verify does no DWIM, so a tag, a local branch or a
 * `$GIT_DIR/origin/<branch>` file of the same short name never stands in for it). → SHA or null.
 */
async function remoteTrackingSha(root, branch, env) {
  // A symbolic ref there would point the base at whatever the clone names (review N3): only a plain ref counts.
  if ((await git(root, ['symbolic-ref', '-q', `refs/remotes/origin/${branch}`], env)).code === 0) return null;
  const ref = await git(root, ['show-ref', '--verify', '--hash', `refs/remotes/origin/${branch}`], env);
  const sha = ref.code === 0 ? ref.stdout.trim() : '';
  if (!SHA_RE.test(sha)) return null;
  const commit = await git(root, ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`], env);
  return commit.code === 0 && commit.stdout.trim() === sha ? sha : null;
}

// ---------------------------------------------------------------------------------------------
// The spec PR for an issue (Product § 9, "Who prints what")
// ---------------------------------------------------------------------------------------------

/** The slug of a `spec_refs` entry (`docs/specs/<slug>.md#Heading`), or null for a path that is not a spec. */
export function specSlug(ref) {
  const p = String(ref ?? '').split('#')[0].trim();
  const m = SPEC_PATH_RE.exec(p);
  return m && !p.split('/').includes('..') ? m[1] : null;
}

/** True when `head` is `spec/<slug>` or `spec/<fleet>/<slug>`. */
export function isSpecHead(head, slug) {
  const esc = String(slug).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^spec/(?:${FLEET_SEGMENT}/)?${esc}$`).test(String(head ?? ''));
}

/**
 * The lowest-numbered open PR of this repository whose head is `spec/<slug>` or `spec/<fleet>/<slug>`.
 * A PR from a fork never counts: it does not hold the spec on a branch of this repository.
 * → { pr: number|null, error?: string }
 */
async function findSpecPr({ repo, slug, cwd, env }) {
  const r = await run(resolveGh(env), ['pr', 'list', '--repo', repo, '--state', 'open', '--limit', '1000', '--json', 'number,headRefName,isCrossRepository'], { cwd, env, timeout: 60000 });
  if (r.code !== 0) return { pr: null, error: oneLine(r.stderr) || `gh pr list exited ${r.code}` };
  let list;
  try { list = JSON.parse(r.stdout); } catch { return { pr: null, error: 'gh pr list did not answer JSON' }; }
  if (!Array.isArray(list)) return { pr: null, error: 'gh pr list did not answer a list' };
  const numbers = list
    .filter((p) => p && p.isCrossRepository !== true && Number.isSafeInteger(p.number) && p.number > 0 && isSpecHead(p.headRefName, slug))
    .map((p) => p.number)
    .sort((a, b) => a - b);
  return { pr: numbers[0] ?? null };
}

// ---------------------------------------------------------------------------------------------
// --phase pr: the Phase 3 contract check, with no file in between (review round 3, N5)
// ---------------------------------------------------------------------------------------------

/**
 * Fetch every issue, decide trust, resolve the default branch's commit and run the pr-phase check, all in this
 * process: the contract and the base pass from one step to the next in memory, so nothing a worker left behind in
 * the worktree's tmp/ can be read between them. Output follows contract-check's: the result as JSON on stdout,
 * warnings and errors on stderr, and contract-check's exit code. A failed fetch or base is 1.
 */
async function prPhase({ issues, repo, root, env, out, err }) {
  const contracts = [];
  for (const n of issues) {
    let fetched;
    try {
      fetched = await fetchIssue({ number: n, repo, cwd: root, env: childEnv(env) });
    } catch (e) {
      err.write(`start-gate: the fetch of #${n} failed; the check cannot decide: ${oneLine(e?.message || e)}\n`);
      return 1;
    }
    const { doc, config } = fetched;
    if (doc.issue.body === null) { err.write(`start-gate: #${n} could not be read: ${oneLine(doc.issue.unreadable)}\n`); return 1; }
    for (const w of doc.warnings) if (typeof w === 'string') err.write(`start-gate: warning: ${oneLine(w, 120)} (${warningRemedy(w)})\n`);
    contracts.push(contractRecord(doc, config));
  }
  const { branch: def, error: defError } = await defaultBranch({ repo, env });
  if (!def) { err.write(`start-gate: cannot resolve the default branch of ${repo}: ${defError}\n`); return 1; }
  const base = await remoteTrackingSha(root, def, env);
  if (!base) { err.write(`start-gate: refs/remotes/origin/${def} was not fetched, or is a symbolic ref; check the clone's origin remote and its fetch refspec\n`); return 1; }
  // A base equal to HEAD empties the diff and reads every cited spec from the branch's own edit, so it checks
  // nothing: no commits on this branch yet, or refs/remotes/origin/<default> was moved to HEAD (review round 4 N10).
  const head = await git(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], env);
  if (head.code !== 0 || head.stdout.trim() === base) {
    err.write(`start-gate: the base, refs/remotes/origin/${def} (${base.slice(0, 12)}), is the checked-out HEAD${head.code !== 0 ? ' or HEAD cannot be read' : ''}: there is nothing to check. Commit the work on this branch first; if it is committed, the remote-tracking ref was moved: fetch again\n`);
    return 1;
  }
  const saved = process.env.GIT_NO_REPLACE_OBJECTS;
  process.env.GIT_NO_REPLACE_OBJECTS = '1'; // verifyContract's diff and test-file scan run git in this process
  let res;
  try {
    res = verifyContract({
      repoRoot: root, issueContracts: contracts, baseRef: base, phase: 'pr',
      specSource: { kind: 'git', root, ref: base }, headSource: { kind: 'git', root, ref: 'HEAD' },
    });
  } finally {
    if (saved === undefined) delete process.env.GIT_NO_REPLACE_OBJECTS; else process.env.GIT_NO_REPLACE_OBJECTS = saved;
  }
  out.write(`${JSON.stringify({ ...res, base: { default_branch: def, sha: base } }, null, 2)}\n`);
  for (const w of res.warnings) err.write(`start-gate: warning: ${w}\n`);
  if (!res.ok) for (const e of res.errors) err.write(`start-gate: ${e}\n`);
  return res.exitCode;
}

// ---------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------

export async function main(argv, { out = process.stdout, err = process.stderr, env = process.env, cwd = process.cwd() } = {}) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, strict: true, tokens: true, options: { repo: { type: 'string' }, phase: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
    // A repeated --phase would let the last one win silently: `--phase pr --phase start` would pass as the start gate
    // (review round 4 N15).
    if (parsed.tokens.filter((t) => t.kind === 'option' && t.name === 'phase').length > 1) throw new Error('--phase given more than once');
  } catch (e) {
    err.write(`start-gate: ${oneLine(e.message)}\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help) { out.write(USAGE); return 0; }

  // Everything is validated here, before any git or gh call.
  const phase = values.phase ?? 'start';
  if (phase !== 'start' && phase !== 'pr') { err.write(`start-gate: --phase must be start or pr, got ${JSON.stringify(oneLine(phase, 40))}\n${USAGE}`); return 2; }
  // The start gate takes one issue; the pr-phase check takes every issue of the batch, so their touches add up.
  if (phase === 'start' ? positionals.length !== 1 : positionals.length < 1) { err.write(USAGE); return 2; }
  for (const x of positionals) if (!ISSUE_NUMBER_RE.test(x)) { err.write(`start-gate: the issue number must be digits, got ${JSON.stringify(oneLine(x, 40))}\n`); return 2; }
  const n = positionals[0];
  if (values.repo === undefined || values.repo === '') { err.write(`start-gate: --repo owner/name is required; the repository is never inferred from the clone\n${USAGE}`); return 2; }
  if (!REPO_RE.test(values.repo) || /\/\.\.?$/.test(values.repo)) { err.write(`start-gate: --repo must be owner/name, got ${JSON.stringify(oneLine(values.repo, 120))}\n`); return 2; }
  const repo = values.repo;

  const top = await git(cwd, ['rev-parse', '--show-toplevel'], env);
  if (top.code !== 0 || !top.stdout.trim()) { err.write(`start-gate: ${cwd} is not inside a git checkout\n`); return 1; }
  const root = top.stdout.trim();

  // 2. fetch, without following tags
  const fetched = await git(root, ['fetch', '--no-tags', '--quiet', 'origin'], env);
  if (fetched.code !== 0) { err.write(`start-gate: git fetch failed: ${oneLine(fetched.stderr)}\n`); return 1; }

  if (phase === 'pr') return prPhase({ issues: [...new Set(positionals)], repo, root, env, out, err });

  // 3. the issue contract
  const fetchedIssue = await run(process.execPath, [ISSUE_CONTRACT, 'fetch', n, '--repo', repo], { cwd: root, env });
  if (fetchedIssue.code !== 0) {
    err.write(`start-gate: issue-contract fetch of #${n} failed (exit ${fetchedIssue.code}); the start gate cannot decide\n`);
    if (fetchedIssue.stderr.trim()) err.write(`${fetchedIssue.stderr.trim()}\n`);
    return 1;
  }
  // issue-contract's own warning lines are replaced by the ones printed from the file below.
  for (const line of fetchedIssue.stderr.split('\n')) if (line.trim() && !line.startsWith('issue-contract: warning:')) err.write(`${line}\n`);

  const rel = path.join('tmp', `issue-${n}.json`);
  let doc = null;
  try { doc = JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8')); } catch { doc = null; }
  for (const w of Array.isArray(doc?.warnings) ? doc.warnings : []) {
    if (typeof w === 'string') err.write(`start-gate: warning: ${oneLine(w, 120)} (${warningRemedy(w)})\n`);
  }

  // 4. the default branch (asked of GitHub, after issue-contract has refused a --repo that is not this clone's
  //    origin) and the commit its remote-tracking ref holds after the fetch
  const { branch: def, error: defError } = await defaultBranch({ repo, env });
  if (!def) { err.write(`start-gate: cannot resolve the default branch of ${repo}: ${defError}\n`); return 1; }
  const base = await remoteTrackingSha(root, def, env);
  if (!base) { err.write(`start-gate: refs/remotes/origin/${def} was not fetched, or is a symbolic ref; check the clone's origin remote and its fetch refspec\n`); return 1; }

  // Record the base beside the contract, so a later contract-check on this file uses the default branch this gate
  // resolved, never a branch name a caller typed (review round 2, N1). Written atomically, like the fetch.
  if (doc && typeof doc === 'object' && doc.number === Number(n)) {
    try {
      writeIssueDoc(root, { ...doc, base: { default_branch: def, sha: base } });
    } catch (e) {
      err.write(`start-gate: cannot record the base in ${rel}: ${oneLine(e?.message || e)}\n`);
      return 1;
    }
  }

  // 5. the contract check, on the file just written, against that commit
  const cc = await run(process.execPath, [CONTRACT_CHECK, '--repo-root', root, '--phase', 'start', '--spec-source', 'git', '--base', base, '--issue-json', rel], { cwd: root, env });
  const rc = cc.code;
  if (rc === 0) {
    // Silent, except for contract-check's bug_spec_deferred: a trusted bug with no spec_refs passes only until P6
    // adds the bug-spec rule, and the session starting the work should hear that (review round 2, Nyx F5).
    let warnings = [];
    try { warnings = JSON.parse(cc.stdout).warnings ?? []; } catch { warnings = []; }
    if (Array.isArray(warnings) && warnings.includes('bug_spec_deferred')) {
      err.write(`start-gate: warning: bug_spec_deferred (#${n} is a trusted bug with no spec_refs; no spec is required until the bug-spec rule lands in P6, so write down the root cause and the regression test in the issue before you start)\n`);
    }
    return 0;
  }

  if (rc === 5) {
    // Which cited specs are missing from the default branch, and is a spec PR open for each?
    // Repeated slashes collapsed, as contract-check reads the path, so `docs/specs//x.md` is named (review round 2 G2-N4).
    const paths = [...new Set((doc?.contract?.meta?.spec_refs ?? []).filter((r) => typeof r === 'string').map((r) => r.split('#')[0].trim().replace(/\/{2,}/g, '/')))].filter((p) => specSlug(p));
    const missing = [];
    for (const p of paths) if ((await git(root, ['cat-file', '-e', `${base}:${p}`], env)).code !== 0) missing.push(p);
    if (missing.length === 0) {
      err.write(`start-gate: contract-check reported a spec missing from origin/${def}, but could not tell which\n${cc.stderr.trim()}\n`);
      return rc;
    }
    for (const p of missing) {
      const { pr, error } = await findSpecPr({ repo, slug: specSlug(p), cwd: root, env });
      // A failed lookup checked nothing, so it says only that: G1b ("has no open PR") would be a guess.
      if (error) err.write(`start-gate: ${p} is not on ${def}, and the spec PR lookup failed: ${error}\n`);
      else err.write(`${pr ? MESSAGES.G1(n, pr) : MESSAGES.G1b(n, p, def)}\n`);
    }
    return rc;
  }
  if (rc === 7) { err.write(`${MESSAGES.G4(n)}\n`); return rc; }
  if (rc === 9) { err.write(`${MESSAGES.G6(n)}\n`); return rc; }

  // contract-check's own usage exit 2 would read as start-gate's "bad arguments": it is start-gate's failure to
  // call it correctly, so it is 1, with contract-check's words and a sentence that says so.
  if (rc === 2) {
    err.write(`${cc.stderr.trim()}\nstart-gate: contract-check refused the arguments start-gate passed it (its exit 2); this is a start-gate bug, not a bad argument of yours\n`);
    return 1;
  }
  // Any other failure has no catalog message in this phase: show contract-check's own words.
  err.write(`${cc.stderr.trim() || `start-gate: contract-check exited ${rc}`}\n`);
  return rc;
}

if (isMainEntry(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
