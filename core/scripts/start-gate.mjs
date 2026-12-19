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
//        resolved to a commit SHA from exactly refs/remotes/origin/<default> with replace refs off, which must be the
//        commit GitHub's API gives for that branch (GET /repos/<owner/name>/branches/<default>; #371), else exit 1;
//     5. contract-check.mjs --phase start --spec-source git --base <that SHA> --issue-json tmp/issue-<n>.json
//
//   Exit 0 and silence when the issue passes. On contract-check exit 5 it looks up an open spec PR (head
//   `spec/<slug>` or `spec/<fleet>/<slug>`, the slug taken from the issue's spec_refs path, that changes exactly the
//   cited spec file and was opened by an operator or a registered fleet App; #371) and prints `G1` naming the PR, or
//   `G1b`; exit 6 prints `G3` for each ignored bug-spec block, then `G2`; exit 7 prints `G4`;
//   exit 8 prints `G5` naming the first path that hits; exit 9 prints `G6` (with its /file-issue clause). Messages go
//   to stderr and the exit code is contract-check's. A failed fetch is exit 1, never 0. Exit 2 is bad arguments.
//
//   Two inputs of the bug branch (P6) come from the default branch, never the working tree: `--tracker` from the
//   project's engsys.config.{yaml,yml,json} `issue_tracker` at the base commit (Linear only when it names linear and not
//   github), and, for an issue that proceeds on a bug spec, the repo's `security_sensitive_globs` from the merge
//   configs issue-contract.mjs discovers (the API copy on the default branch and the host-level copies). A config that
//   cannot be read fails the gate (exit 1): it can only add escalations, so it is never read as empty.
//
// `start-gate.mjs <n>... --repo <owner/name> --phase pr [--pr-body-file <file>]` is the Phase 3 (pre-push) check: the
// same fetch, trust decision and base resolution, then contract-check's pr phase against that base, all in this
// process with no file in between; it prints contract-check's JSON and exits with its code (see prPhase below). With
// --pr-body-file, the PR body is judged as the merge gate judges it, so a `### Co-commit justification` section permits
// undeclared touches here exactly when it does there (#377): both read GitHub's rendering of the body (#422). Here the
// file is rendered through GitHub's gfm markdown endpoint; the merge gate reads the PR's body_html. A body GitHub cannot
// render fails the check (exit 1), as a failed issue fetch does.
// The file is untrusted input: a regular file (never a symlink or a directory), UTF-8, at most GitHub's 65,536-character
// body limit; anything else is a usage error (exit 2), read before any git or gh call.
//
// The gate is advisory (Architecture § 8): it only tells the session what to do next. The merge gate fetches
// and resolves its own copy of the issue and is the authority.
//
// NA-IG-10: every git, gh and node spawn is execFile with an argument array and scrubbedGitEnv() through
// historyLockedEnv() (no replace refs, grafts file, shallow file or commit-graph); the issue number, repo, branch and slug are validated before they reach argv, and
// nothing reaches a shell string.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import os from 'node:os';
import { createRequire } from 'node:module';
import { DEFAULT_BRANCH_RE, MAX_GLOB_LENGTH, MAX_SENSITIVE_GLOBS, requiredSpec, verifyContract } from '../lib/contract-check.mjs';
import { LOGIN_RE, ghApiClient, readTeamMembership } from '../lib/gate-check.mjs';
import { historyLockedEnv, scrubbedGitEnv } from '../lib/git-env.mjs';
import { isMainEntry } from '../lib/is-main.mjs';
import { APP_SLUG_RE, ISSUE_NUMBER_RE, REPO_RE, authorTrust, contractRecord, discoverMergeConfigs, fetchIssue, ghRunner, loadOperatorConfig, readCommittedConfig, resolveGh, warningRemedy, writeIssueDoc } from '../lib/issue-contract.mjs';
import { defang } from '../lib/untrusted.mjs';

const { parseYaml } = createRequire(import.meta.url)('../lib/yaml.cjs');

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
  start-gate.mjs <n> <n2>... --repo <owner/name> --phase pr [--pr-body-file <file>]
      The Phase 3 (pre-push) contract check for the batch: git fetch, each issue fetched and its trust decided,
      the default branch's commit resolved, then contract-check's pr phase (--spec-source git at that commit),
      all in one process with no file in between. Prints contract-check's JSON result and exits with its code.
      --pr-body-file passes the PR body, so its ### Co-commit justification is judged as the merge gate judges it:
      GitHub renders it (gfm, with the repo as context) and only text a reader of that page sees names a file.
  start-gate.mjs <n> --repo <owner/name>
      The /implement-issue start gate for issue <n>: git fetch, issue-contract.mjs fetch, then
      contract-check.mjs --phase start. --repo is required and comes from the caller's task context, never
      from origin. Silent and exit 0 when the issue may start; otherwise prints one message on stderr that
      says what to do next, and exits with contract-check's code (5 spec not on the default branch,
      6 a bug with no trusted bug spec, 7 no spec, 8 a bug that reaches a sensitive path, 9 no trusted meta;
      1 any other failure, including a failed fetch; 2 bad arguments).
  start-gate.mjs --help
`;

const MAX_BUFFER = 64 * 1024 * 1024;
/** GitHub's limit on a PR body, in characters: the merge gate never reads a longer one (#377). */
export const MAX_PR_BODY_CHARS = 65536;
const oneLine = (s, n = 300) => String(s ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, n);

/** The `G` messages (Product § 9). The text is the catalog's; CT-IG-11 keeps the two from drifting. */
export const MESSAGES = Object.freeze({
  G1: (n, pr) => `Spec PR #${pr} for #${n} is open, not merged. Merge it to approve the spec.`,
  G1b: (n, specPath, def) => `#${n} cites ${specPath}, which is not on ${def} and has no open PR. Re-run /spec #${n} or close the issue.`,
  G2: (n) => `#${n} is a bug with no bug spec. Run /file-issue #${n} to analyse it, then re-run /implement-issue ${n}.`,
  G3: (n, reason) => `A bug-spec block on #${n} was ignored: ${reason}.`,
  G4: (n) => `#${n} has no spec. Run /spec #${n}.`,
  G5: (n, p) => `#${n} touches ${p}: a bug spec cannot cover it. Run /spec #${n} to write a Tier M spec on this issue.`,
  // The bugs phase (P6) appends the /file-issue clause to G6.
  G6: (n) => `#${n} has no trusted engsys meta. Run /spec #${n}. If it is a bug, run /file-issue #${n}.`,
});

/** The reasons an ignored block can carry (issue-contract.mjs, Architecture § 7); anything else prints as `unreadable`. */
const IGNORE_REASONS = new Set(['untrusted_author', 'untrusted_editor', 'not_leading', 'ambiguous_markers', 'malformed_block', 'unreadable']);
/** The most G3 lines printed for one issue. */
const MAX_G3 = 5;

// ---------------------------------------------------------------------------------------------
// Spawning (argv only, scrubbed environment)
// ---------------------------------------------------------------------------------------------

/** Run `file args` and resolve { code, stdout, stderr } whatever happens; never rejects. */
/**
 * The environment of every child: repo-location variables scrubbed, `refs/replace/*` never honoured, no grafts file and
 * no commit-graph (review-435 M1 and round 2 N1: git honours <git-dir>/info/grafts and objects/info/commit-graph even with
 * GIT_NO_REPLACE_OBJECTS, so a worker could move the merge base past an undeclared file). Its GIT_CONFIG_* entries are
 * kept, with core.commitGraph=false appended. land-spec and explore-start use the same historyLockedEnv.
 */
const childEnv = (env) => historyLockedEnv(scrubbedGitEnv(env));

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

/**
 * The commit GitHub's API gives for the default branch (GET /repos/<repo>/branches/<branch>), the check on the clone's
 * remote-tracking ref (#371): a worker that can write the clone's refs, or its fetch refspec, could otherwise choose the
 * base. → { sha } | { error }
 */
async function githubBranchSha({ repo, branch, env }) {
  const api = ghApiClient({ gh: ghRunner({ bin: resolveGh(env), env: childEnv(env) }) });
  try {
    const { status, json } = await api.request('GET', `/repos/${repo}/branches/${branch.split('/').map(encodeURIComponent).join('/')}`);
    if (status !== 200) return { error: `GET /repos/${repo}/branches/${branch} gave HTTP ${status}` };
    const sha = json?.commit?.sha;
    return typeof sha === 'string' && SHA_RE.test(sha) ? { sha } : { error: `GET /repos/${repo}/branches/${branch} named no commit` };
  } catch (e) {
    return { error: oneLine(e?.message || e) };
  }
}

/**
 * Refuse a base that is not the commit GitHub has for the default branch (#371). The base stays the local ref's
 * commit, so a clone that matches behaves as before. → true when they match; otherwise writes why and returns false.
 */
async function baseMatchesGitHub({ repo, def, base, env, err }) {
  const gh = await githubBranchSha({ repo, branch: def, env });
  if (gh.error) { err.write(`start-gate: cannot read ${def} from GitHub, so the base cannot be confirmed: ${gh.error}\n`); return false; }
  if (gh.sha !== base) {
    err.write(`start-gate: refs/remotes/origin/${def} is at ${base.slice(0, 12)}, but GitHub's ${def} is at ${gh.sha.slice(0, 12)}: the clone's remote-tracking ref is stale or was moved. Run \`git fetch origin\` (check the origin remote's fetch refspec) and re-run\n`);
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------------------------
// The bug branch's inputs (P6): the tracker and security_sensitive_globs, from the default branch
// ---------------------------------------------------------------------------------------------

const MAX_CONFIG_BYTES = 65536;

/**
 * The project's tracker, from `issue_tracker` in engsys.config.{yaml,yml,json} at the base commit (never the working
 * tree): 'linear' only when it names linear and not github, as the installer reads it; 'github' otherwise, and when no
 * such file is committed. → { tracker } | { error } (a file that is not a small regular blob, or does not parse).
 */
export async function trackerAt(root, base, env) {
  for (const name of ['engsys.config.yaml', 'engsys.config.yml', 'engsys.config.json']) {
    const ls = await git(root, ['ls-tree', '-z', base, '--', name], env);
    if (ls.code !== 0) return { error: `cannot list ${name} at ${base.slice(0, 12)}: ${oneLine(ls.stderr)}` };
    if (!ls.stdout) continue;
    const m = /^(\d{6}) blob ([0-9a-f]{40,64})\t/.exec(ls.stdout);
    if (!m || m[1] !== '100644') return { error: `${name} at the default branch is not a regular file` };
    const size = await git(root, ['cat-file', '-s', m[2]], env);
    if (size.code !== 0 || Number(size.stdout.trim()) > MAX_CONFIG_BYTES) return { error: `${name} at the default branch is unreadable or larger than ${MAX_CONFIG_BYTES} bytes` };
    const blob = await git(root, ['cat-file', 'blob', m[2]], env);
    if (blob.code !== 0) return { error: `cannot read ${name} at the default branch: ${oneLine(blob.stderr)}` };
    let cfg;
    try { cfg = name.endsWith('.json') ? JSON.parse(blob.stdout) : parseYaml(blob.stdout); } catch (e) { return { error: `${name} at the default branch does not parse: ${oneLine(e?.message || e, 120)}` }; }
    const raw = cfg && typeof cfg === 'object' && !Array.isArray(cfg) && Object.prototype.hasOwnProperty.call(cfg, 'issue_tracker') ? cfg.issue_tracker : 'github';
    const list = [].concat(raw ?? 'github').map((t) => String(t).toLowerCase());
    return { tracker: list.includes('linear') && !list.includes('github') ? 'linear' : 'github' };
  }
  return { tracker: 'github' };
}

/**
 * The repo's security_sensitive_globs: every merge config issue-contract.mjs discovers (the repo's own copy read through
 * the API on the default branch, $ENGSYS_MM_CONFIG and the fleet-config-dir copy), united, since the strictest wins.
 * → { globs } | { error }. A config that cannot be read, or a key that is not a list of non-empty strings, is an error.
 * So is a list past contract-check's limits (at most MAX_SENSITIVE_GLOBS entries in all, each at most MAX_GLOB_LENGTH
 * characters), named `security_sensitive_globs_too_large`, at both phases: the pr phase passes the list in process, so
 * contract-check's CLI check never sees it there (review round 1, I5).
 */
export async function sensitiveGlobsOf({ repo, env }) {
  try {
    const api = ghApiClient({ gh: ghRunner({ bin: resolveGh(env), env: childEnv(env) }) });
    const committed = await readCommittedConfig({ repo, api });
    const configs = await discoverMergeConfigs({ repo, committed: committed.files.mergeMonster, env });
    const globs = new Set();
    for (const c of configs) {
      const cfg = parseYaml(String(c.text ?? ''));
      const g = cfg && typeof cfg === 'object' && Object.prototype.hasOwnProperty.call(cfg, 'security_sensitive_globs') ? cfg.security_sensitive_globs : [];
      if (g === null || g === undefined) continue;
      if (!Array.isArray(g) || g.some((x) => typeof x !== 'string' || !x.trim() || /[\r\n]/.test(x))) return { error: `${c.source}: security_sensitive_globs must be a list of non-empty strings` };
      for (const x of g) {
        const t = x.trim();
        if (t.length > MAX_GLOB_LENGTH) return { error: `security_sensitive_globs_too_large: ${c.source} has an entry of ${t.length} characters (at most ${MAX_GLOB_LENGTH})` };
        globs.add(t);
      }
    }
    if (globs.size > MAX_SENSITIVE_GLOBS) return { error: `security_sensitive_globs_too_large: ${globs.size} entries in all (at most ${MAX_SENSITIVE_GLOBS})` };
    return { globs: [...globs] };
  } catch (e) {
    return { error: oneLine(e?.message || e) };
  }
}

/** Does any of these contracts proceed on a bug spec (contract-check's requiredSpec, `bug_spec`)? */
const needsBugInputs = (contracts, tracker) => contracts.some((c) => c?.meta && typeof c.meta === 'object' && requiredSpec(c.meta, { tracker }) === 'bug_spec');
/** Is any of these contracts a bug? Only then can the tracker change the outcome, so only then is it read. */
const anyBug = (contracts) => contracts.some((c) => c?.meta && typeof c.meta === 'object' && c.meta.track === 'bug');
/** The tracker for these contracts: read from the default branch when one is a bug, else the default (it cannot matter). */
const trackerFor = (contracts, root, base, env) => (anyBug(contracts) ? trackerAt(root, base, env) : Promise.resolve({ tracker: 'github' }));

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
 * May open PR `number` stand for the spec in G1 (#371, operator decision 2026-12-15)? It must be the shape
 * land-spec.mjs makes, an open same-repo `spec/<slug>` branch into the default branch `def`, changing exactly one
 * file, `specPath` (added or modified, no rename), and its author must pass issue-contract's author rule (authorTrust) under the
 * loadOperatorConfig source: an operator, or a registered fleet App or trusted_apps bot. A team member's membership
 * and a pinned App's id are read live, as issue-contract reads them.
 * → { ok: true } | { ok: false, why } | { error } (a read failed, or the author cannot be decided)
 */
async function specPrQualifies({ api, repo, number, specPath, slug, config, def }) {
  const pr = await api.request('GET', `/repos/${repo}/pulls/${number}`);
  if (pr.status !== 200) return { error: `GET /repos/${repo}/pulls/${number} gave HTTP ${pr.status}` };
  const j = pr.json ?? {};
  if (j.state !== 'open' || String(j.head?.repo?.full_name ?? '').toLowerCase() !== repo.toLowerCase() || !isSpecHead(j.head?.ref, slug)) {
    return { ok: false, why: 'not an open spec branch of this repository' };
  }
  // Merging it must land the spec on the default branch (review-435 M3): a PR retargeted elsewhere does not approve it.
  if (j.base?.ref !== def || String(j.base?.repo?.full_name ?? '').toLowerCase() !== repo.toLowerCase()) {
    return { ok: false, why: `its base is not ${def} of this repository` };
  }
  const files = await api.request('GET', `/repos/${repo}/pulls/${number}/files?per_page=100`);
  if (files.status !== 200 || !Array.isArray(files.json)) return { error: `GET /repos/${repo}/pulls/${number}/files gave HTTP ${files.status}` };
  // One page of up to 100: a PR that changes more files than one fails the length check either way.
  const [f] = files.json;
  if (files.json.length !== 1 || f?.filename !== specPath || !['added', 'modified'].includes(f?.status)) {
    return { ok: false, why: `does not change exactly ${specPath}` };
  }
  const author = { type: j.user?.type, login: typeof j.user?.login === 'string' ? j.user.login : '', id: j.user?.id };
  const membership = {};
  const appIds = {};
  if (author.type === 'User' && config.operatorsTeam && LOGIN_RE.test(author.login)) {
    membership[author.login.toLowerCase()] = await readTeamMembership(api, config.operatorsTeam, author.login);
  }
  if (author.type === 'Bot') {
    const app = author.login.replace(/\[bot\]$/i, '').toLowerCase();
    if (APP_SLUG_RE.test(app) && Object.prototype.hasOwnProperty.call(config.fleetAppIds ?? {}, app)) {
      let state = 'unreadable';
      try {
        const { status, json } = await api.request('GET', `/apps/${app}`);
        if (status === 200 && Number.isSafeInteger(json?.id) && String(json?.slug ?? '').toLowerCase() === app) state = json.id;
        else if (status === 404) state = 'none';
      } catch { state = 'unreadable'; }
      appIds[app] = state;
    }
  }
  const trust = authorTrust(author, { ...config, appIds }, membership);
  if (trust.trusted) return { ok: true };
  if (trust.reason === 'unreadable') return { error: `the author of #${number} cannot be checked: ${oneLine(trust.detail, 200)}` };
  return { ok: false, why: oneLine(trust.detail, 200) };
}

/**
 * The lowest-numbered open PR of this repository whose head is `spec/<slug>` or `spec/<fleet>/<slug>` and that
 * qualifies under specPrQualifies (#371): a decoy from someone else, or a PR that changes more than the spec, is never
 * named. A PR from a fork never counts: it does not hold the spec on a branch of this repository. A read that fails
 * before a qualifying PR is found is an error, so G1b ("has no open PR") is never a guess.
 * → { pr: number|null, error?: string }
 */
async function findSpecPr({ repo, slug, specPath, def, cwd, env }) {
  const r = await run(resolveGh(env), ['pr', 'list', '--repo', repo, '--state', 'open', '--limit', '1000', '--json', 'number,headRefName,isCrossRepository'], { cwd, env, timeout: 60000 });
  if (r.code !== 0) return { pr: null, error: oneLine(r.stderr) || `gh pr list exited ${r.code}` };
  let list;
  try { list = JSON.parse(r.stdout); } catch { return { pr: null, error: 'gh pr list did not answer JSON' }; }
  if (!Array.isArray(list)) return { pr: null, error: 'gh pr list did not answer a list' };
  const numbers = list
    .filter((p) => p && p.isCrossRepository !== true && Number.isSafeInteger(p.number) && p.number > 0 && isSpecHead(p.headRefName, slug))
    .map((p) => p.number)
    .sort((a, b) => a - b);
  if (!numbers.length) return { pr: null };
  const api = ghApiClient({ gh: ghRunner({ bin: resolveGh(env), env: childEnv(env) }) });
  let config;
  try { config = await loadOperatorConfig({ repo, env: childEnv(env), api }); } catch (e) { return { pr: null, error: oneLine(e?.message || e) }; }
  if (config?.status !== 'ok') return { pr: null, error: `the operator source cannot be read, so no spec PR author can be checked: ${oneLine(config?.detail, 200)}` };
  for (const number of numbers) {
    let q;
    try { q = await specPrQualifies({ api, repo, number, specPath, slug, config, def }); } catch (e) { q = { error: oneLine(e?.message || e) }; }
    if (q.error) return { pr: null, error: q.error };
    if (q.ok) return { pr: number };
  }
  return { pr: null };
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
async function prPhase({ issues, repo, root, env, out, err, prBody = null }) {
  // The co-commit justification is read from GitHub's rendering of the body (#422), as the merge gate reads body_html.
  // A body that cannot be rendered fails the check, as a failed contract fetch does.
  let prBodyHtml = null;
  if (prBody !== null) {
    const rendered = await renderMarkdown({ repo, env, text: prBody });
    if (rendered.error) { err.write(`start-gate: GitHub could not render the --pr-body-file, so its co-commit justification cannot be read: ${rendered.error}\n`); return 1; }
    prBodyHtml = rendered.html;
  }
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
  if (!(await baseMatchesGitHub({ repo, def, base, env, err }))) return 1;
  const tr = await trackerFor(contracts, root, base, env);
  if (tr.error) { err.write(`start-gate: cannot read the tracker setting: ${tr.error}\n`); return 1; }
  let sensitiveGlobs = [];
  // #515: a co-commit justification never clears a sensitive path, so a PR body (which may carry one) needs the globs too.
  const bugInputs = needsBugInputs(contracts, tr.tracker);
  if (bugInputs || prBody !== null) {
    const sg = await sensitiveGlobsOf({ repo, env });
    if (sg.error) { err.write(`start-gate: cannot read security_sensitive_globs, so ${bugInputs ? 'bug escalation' : 'which undeclared paths a co-commit justification may clear'} cannot be decided: ${sg.error}\n`); return 1; }
    sensitiveGlobs = sg.globs;
  }
  // verifyContract's diff and test-file scan run git in this process. contract-check builds every one of those git
  // environments itself, through historyLockedEnv (its NO_REPLACE()), so nothing is set on process.env here (#442).
  let res;
  {
    res = verifyContract({
      repoRoot: root, issueContracts: contracts, issueNumbers: issues, baseRef: base, phase: 'pr',
      specSource: { kind: 'git', root, ref: base }, headSource: { kind: 'git', root, ref: 'HEAD' },
      tracker: tr.tracker, sensitiveGlobs, prBody: prBody ?? '', prBodyHtml,
    });
  }
  out.write(`${JSON.stringify({ ...res, base: { default_branch: def, sha: base } }, null, 2)}\n`);
  for (const w of res.warnings) err.write(`start-gate: warning: ${w}\n`);
  if (!res.ok) for (const e of res.errors) err.write(`start-gate: ${e}\n`);
  return res.exitCode;
}

/**
 * GitHub's rendering of a PR body: POST /markdown, mode gfm, with the repository as context, the renderer that gives a
 * PR its body_html (#422). → { html } | { error }
 */
export async function renderMarkdown({ repo, env, text }) {
  try {
    const gh = ghRunner({ bin: resolveGh(env), env: childEnv(env) });
    const html = await gh(['api', '-X', 'POST', 'markdown', '--input', '-'], JSON.stringify({ text, mode: 'gfm', context: repo }));
    return { html: String(html) };
  } catch (e) {
    return { error: oneLine(e?.message || e) };
  }
}

// ---------------------------------------------------------------------------------------------
// --pr-body-file (#377): the PR body, read as untrusted input
// ---------------------------------------------------------------------------------------------

/**
 * Read at most `maxBytes` + 1 bytes from an open file → the bytes. The extra byte tells a file that grew past the cap
 * (after fstat said it was within it) from one exactly at it, without reading the rest.
 */
export function readCapped(fd, maxBytes) {
  const buf = Buffer.alloc(maxBytes + 1);
  let n = 0;
  for (;;) {
    const got = fs.readSync(fd, buf, n, buf.length - n, null);
    if (got === 0) break;
    n += got;
    if (n === buf.length) break;
  }
  return buf.subarray(0, n);
}

/**
 * Read the PR body for --phase pr. The cap is GitHub's 65,536-character PR body limit: mm-preflight.sh judges the body
 * the API returns, which GitHub never lets exceed it (contract-check's own --pr-body-file reads without a cap). The file
 * must be a regular file (a symlink is refused, and O_NOFOLLOW keeps a swap between the check and the open from
 * following one), at most 4 bytes per character of the limit (one check, on the bounded read itself, so a file that
 * grows after a stat is caught by the same rule), valid UTF-8, and at most MAX_PR_BODY_CHARS characters. A leading BOM
 * is kept, as contract-check's readFileSync(..., 'utf8') keeps it, so a body gets the merge gate's verdict.
 * → { body } | { error }.
 */
export function readPrBodyFile(file, cwd) {
  const p = path.resolve(cwd, String(file));
  const shown = JSON.stringify(oneLine(file, 120));
  let st;
  try { st = fs.lstatSync(p); } catch (e) { return { error: `--pr-body-file ${shown} cannot be read: ${e?.code || oneLine(e?.message || e)}` }; }
  if (st.isSymbolicLink()) return { error: `--pr-body-file ${shown} is a symbolic link; pass the file itself` };
  if (!st.isFile()) return { error: `--pr-body-file ${shown} is not a regular file` };
  let bytes;
  let fd = null;
  try {
    fd = fs.openSync(p, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) return { error: `--pr-body-file ${shown} changed while it was read` };
    bytes = readCapped(fd, MAX_PR_BODY_CHARS * 4);
    if (bytes.length > MAX_PR_BODY_CHARS * 4) return { error: `--pr-body-file ${shown} is more than ${MAX_PR_BODY_CHARS * 4} bytes, more than a ${MAX_PR_BODY_CHARS}-character PR body can be` };
  } catch (e) {
    return { error: `--pr-body-file ${shown} cannot be read: ${e?.code || oneLine(e?.message || e)}` };
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
  let body;
  try { body = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return { error: `--pr-body-file ${shown} is not valid UTF-8` }; }
  if (body.length > MAX_PR_BODY_CHARS) return { error: `--pr-body-file ${shown} is ${body.length} characters, more than GitHub's ${MAX_PR_BODY_CHARS}-character PR body limit` };
  return { body };
}

// ---------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------

export async function main(argv, { out = process.stdout, err = process.stderr, env = process.env, cwd = process.cwd() } = {}) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, strict: true, tokens: true, options: { repo: { type: 'string' }, phase: { type: 'string' }, 'pr-body-file': { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
    // A repeated --phase would let the last one win silently: `--phase pr --phase start` would pass as the start gate
    // (review round 4 N15). The same for two PR bodies.
    for (const name of ['phase', 'pr-body-file']) {
      if (parsed.tokens.filter((t) => t.kind === 'option' && t.name === name).length > 1) throw new Error(`--${name} given more than once`);
    }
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
  // The PR body (#377): --phase pr only, read and checked here, before any git or gh call.
  let prBody = null;
  if (values['pr-body-file'] !== undefined) {
    if (phase !== 'pr') { err.write(`start-gate: --pr-body-file goes with --phase pr only\n${USAGE}`); return 2; }
    const read = readPrBodyFile(values['pr-body-file'], cwd);
    if (read.error) { err.write(`start-gate: ${read.error}\n`); return 2; }
    prBody = read.body;
  }

  const top = await git(cwd, ['rev-parse', '--show-toplevel'], env);
  if (top.code !== 0 || !top.stdout.trim()) { err.write(`start-gate: ${cwd} is not inside a git checkout\n`); return 1; }
  const root = top.stdout.trim();

  // 2. fetch, without following tags
  const fetched = await git(root, ['fetch', '--no-tags', '--quiet', 'origin'], env);
  if (fetched.code !== 0) { err.write(`start-gate: git fetch failed: ${oneLine(fetched.stderr)}\n`); return 1; }

  if (phase === 'pr') return prPhase({ issues: [...new Set(positionals)], repo, root, env, out, err, prBody });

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
  if (!(await baseMatchesGitHub({ repo, def, base, env, err }))) return 1;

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

  // 5. the contract check, on the file just written, against that commit, with the bug branch's inputs (P6)
  const tr = await trackerFor([doc?.contract], root, base, env);
  if (tr.error) { err.write(`start-gate: cannot read the tracker setting: ${tr.error}\n`); return 1; }
  const ccArgs = [CONTRACT_CHECK, '--repo-root', root, '--phase', 'start', '--spec-source', 'git', '--base', base, '--issue-json', rel, '--tracker', tr.tracker];
  let globsDir = null;
  if (needsBugInputs([doc?.contract], tr.tracker)) {
    const sg = await sensitiveGlobsOf({ repo, env });
    if (sg.error) { err.write(`start-gate: cannot read security_sensitive_globs, so bug escalation cannot be decided: ${sg.error}\n`); return 1; }
    // A private temp file, never the worktree's tmp/: nothing else writes it between here and contract-check.
    globsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'start-gate-'));
    // A JSON array: no comment syntax, so every entry (one starting with `#` included) reaches contract-check as written.
    const globsFile = path.join(globsDir, 'sensitive-globs.json');
    fs.writeFileSync(globsFile, JSON.stringify(sg.globs), { mode: 0o600, flag: 'wx' });
    ccArgs.push('--sensitive-globs-file', globsFile);
  }
  let cc;
  try {
    cc = await run(process.execPath, ccArgs, { cwd: root, env });
  } finally {
    if (globsDir) fs.rmSync(globsDir, { recursive: true, force: true });
  }
  const rc = cc.code;
  if (rc === 0) return 0;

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
      const { pr, error } = await findSpecPr({ repo, slug: specSlug(p), specPath: p, def, cwd: root, env });
      // A failed lookup checked nothing, so it says only that: G1b ("has no open PR") would be a guess.
      if (error) err.write(`start-gate: ${p} is not on ${def}, and the spec PR lookup failed: ${error}\n`);
      else err.write(`${pr ? MESSAGES.G1(n, pr) : MESSAGES.G1b(n, p, def)}\n`);
    }
    return rc;
  }
  if (rc === 6) {
    // G3 for each bug-spec block the trust rule ignored, naming its reason, then G2.
    const ignored = Array.isArray(doc?.contract?.ignored) ? doc.contract.ignored.filter((x) => x && x.block === 'bug_spec') : [];
    for (const x of ignored.slice(0, MAX_G3)) err.write(`${MESSAGES.G3(n, IGNORE_REASONS.has(x.reason) ? x.reason : 'unreadable')}\n`);
    err.write(`${MESSAGES.G2(n)}\n`);
    return rc;
  }
  if (rc === 7) { err.write(`${MESSAGES.G4(n)}\n`); return rc; }
  if (rc === 8) {
    // G5 naming the first path that hits (contract-check's `escalations`, touches before the diff).
    let first = null;
    try { first = JSON.parse(cc.stdout).escalations?.[0]?.path ?? null; } catch { first = null; }
    if (typeof first !== 'string' || !first) {
      err.write(`${cc.stderr.trim() || 'start-gate: contract-check exited 8 but named no path'}\n`);
      return rc;
    }
    err.write(`${MESSAGES.G5(n, defang(oneLine(first, 200)))}\n`);
    return rc;
  }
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
