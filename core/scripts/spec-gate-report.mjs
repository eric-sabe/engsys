#!/usr/bin/env node
// spec-gate-report.mjs — the report-only spec gate and issue contract check for repos where Merge Monster does not run
// (#372). The workflow `spec-gate-report.yml` runs it on every pull request; it reports and never blocks.
//
// Zero-dependency ESM, Node >= 20. Design: docs/specs/intent-gradient-universal-specs.md, Architecture § 8 and
// Security § 7 (accepted risks). The merge gate (mm-preflight.sh) stays the authority where Merge Monster runs.
//
//   node spec-gate-report.mjs --repo <owner/name> --pr <n> [--dry-run]
//
// Every input comes from the GitHub API, never from the PR's head checkout: the workflow checks out the default
// branch's commit only, and runs this script from there, so a PR cannot change the check that judges it.
//   - pulls/<n> (full+json, for body_html), the paginated pulls/<n>/files list, failing closed when it is not the
//     whole PR (changed_files, at most 3000), and the closing issues (GraphQL closingIssuesReferences);
//   - the spec gate, classifySpecGate: preflight's spec_only and spec_edit rules (the path pattern, the case-folded
//     spec match, both sides of a rename), and each changed spec's frontmatter validated at the head, an error the
//     base blob already has being only a warning;
//   - the issue contract: contract-check (verifyContract, pr phase) at base.sha...head.sha for every closing issue
//     of this repository with a trusted meta, schema 1 included (operator decision, 2026-12-15), each fetched with
//     issue-contract's fetchIssue. Spec texts are snapshots read through the contents API at each SHA.
// The operator source is only a committed .claude/merge-monster.yml or .claude/engsys-operators.yml on the default
// branch (readCommittedConfig, read first): Actions has no host config, and GET /user fails with GITHUB_TOKEN. With
// neither file, the issue contract concludes neutral ("no operator source on the default branch") and no issue is
// fetched; an operators_team source is reported the same way, since the default token cannot read org teams. The
// spec gate needs no operator identity and always runs. Host sources never take part: issue reads run with an
// environment that holds only PATH, the token and an empty HOME.
//
// It reads at most MAX_BLOB_READS spec blobs per run, and re-reads the PR before posting: if its head moved, it posts
// nothing and exits 1.
//
// It posts up to two check runs on the PR's head SHA:
//   - "spec gate: operator approval needed" (neutral) when the spec gate holds the PR, or "spec gate" (success) when it
//     does not. A new frontmatter error, or inputs that cannot be read, conclude failure, with the reason.
//   - "issue contract": success, failure (with the paths outside `touches`), or neutral (with why it did not run, or
//     naming the closing issues with no trusted meta, which it could not check).
// The operator's own merge is the approval: there is no approval path, label or review that clears a check run.
// Exit 0 when the check runs were posted (or printed, with --dry-run), 1 when they could not be, 2 bad arguments.
//
// NA-IG-10: every gh spawn is execFile with an argument array; the repo and number are validated first. Untrusted
// text (paths, titles) reaches the check runs only inside escaped code spans, and the log only as JSON.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';
import { verifyContract } from '../lib/contract-check.mjs';
import { ghApiClient, nextLink, parseIncluded } from '../lib/gate-check.mjs';
import { isMainEntry } from '../lib/is-main.mjs';
import { REPO_RE, contractRecord, fetchIssue, ghRunner, operatorKeys, readCommittedConfig, resolveGh } from '../lib/issue-contract.mjs';
import { parseSpecFrontmatter, validateSpecFrontmatter } from '../lib/spec-slice.mjs';

const { parseYaml } = createRequire(import.meta.url)('../lib/yaml.cjs');

/** GitHub lists at most this many files of a PR; a longer PR cannot be classified. */
export const MAX_FILES = 3000;
/**
 * The most spec reads through the contents API one run makes (review-436 M1). A fork PR can change thousands of spec
 * files, and each would cost one or two reads per push against the repository's hourly API budget, which other
 * workflows share. Past it, the checks that still need reads conclude failure with TOO_MANY_SPECS.
 */
export const MAX_BLOB_READS = 100;
export const TOO_MANY_SPECS = `too many spec files to validate: this PR needs more than ${MAX_BLOB_READS} spec reads through the contents API`;
/**
 * The most closing issues of this repository one run fetches (review-436 follow-up). Each costs several API calls to
 * decide its trust, and a PR body can name up to 100, so past this the issue contract concludes failure unread.
 */
export const MAX_CLOSING_ISSUES = 20;
/** The check run names (Architecture § 8, #372). */
export const CHECK = Object.freeze({ GATED: 'spec gate: operator approval needed', SPEC: 'spec gate', CONTRACT: 'issue contract' });
/** A spec_only path: a top-level docs/specs/<name>.md, as preflight's DOCS_ONLY_RE. */
const SPEC_ONLY_RE = /^docs\/specs\/[^/]+\.md$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const PR_RE = /^[1-9][0-9]{0,9}$/;
/** contract-check's lexicalSpecPath, as preflight's `specpath`: trimmed, under docs/specs/, ending .md. */
export const isSpecPath = (p) => typeof p === 'string' && ((t) => t.startsWith('docs/specs/') && t.endsWith('.md'))(p.trim());
/** The same rule with ASCII case folded, for gating only (`Docs/Specs/a.MD` is docs/specs/a.md on a case-insensitive checkout). */
export const isSpecPathFolded = (p) => typeof p === 'string' && isSpecPath(p.replace(/[A-Z]/g, (c) => c.toLowerCase()));

const unique = (xs) => [...new Set(xs)].sort();
const pathsOf = (f) => [f?.filename, ...(f?.previous_filename != null ? [f.previous_filename] : [])];

/**
 * The spec gate's classification, preflight's rules (mm-preflight.sh, "The spec gate"). `files` is the pulls/<n>/files
 * list, `changedFiles` the PR's changed_files, `closingCount` how many closing references the PR has (any repository),
 * `specEdits` contract-check's specEdits when it ran, else null.
 *   - spec_only: the list is the whole PR (1 to 3000 entries), every path (both sides of a rename) is a top-level
 *     docs/specs/<name>.md with no control character, and the PR closes nothing;
 *   - else a list that is not the whole PR is an error (whether a spec changed cannot be known);
 *   - spec_edit: every changed path that is a spec once its case is folded; with the contract run, contract-check's
 *     specEdits stand for the exact-case ones (a cited spec's closeout is not an edit).
 * → { gated: false, kind: null, files: [] } | { gated: true, kind: 'spec_only'|'spec_edit', files } | { error, detail }
 */
export function classifySpecGate({ files, changedFiles, closingCount, specEdits = null }) {
  const complete = Array.isArray(files) && Number.isSafeInteger(changedFiles) && changedFiles <= MAX_FILES && files.length === changedFiles;
  const all = complete ? files.flatMap(pathsOf) : [];
  if (complete && closingCount === 0 && changedFiles >= 1 && all.every((p) => typeof p === 'string' && !CONTROL_RE.test(p) && SPEC_ONLY_RE.test(p))) {
    return { gated: true, kind: 'spec_only', files: unique(all) };
  }
  if (!complete) {
    return { error: 'file_list_unreadable', detail: `the file list has ${Array.isArray(files) ? files.length : 'no'} entries, the PR changes ${changedFiles} (GitHub lists at most ${MAX_FILES}): whether it changes a spec cannot be known` };
  }
  const folded = unique(all.filter(isSpecPathFolded));
  const gated = Array.isArray(specEdits) ? unique([...specEdits, ...folded.filter((p) => !isSpecPath(p))]) : folded;
  return gated.length ? { gated: true, kind: 'spec_edit', files: gated } : { gated: false, kind: null, files: [] };
}

/** A path inside an escaped code span for a check run: no backtick, no control character, at most 200 characters. */
export function code(s) {
  return `\`${String(s ?? '').replace(/[`\u0000-\u001f\u007f\u2028\u2029]/g, '?').slice(0, 200)}\``;
}

// ---------------------------------------------------------------------------------------------
// GitHub reads
// ---------------------------------------------------------------------------------------------

/** GET with a status check; throws naming what was read. */
async function getJson(api, p, what) {
  const { status, json } = await api.request('GET', p);
  if (status !== 200) throw new Error(`${what}: HTTP ${status}${json?.message ? ` (${String(json.message).slice(0, 120)})` : ''}`);
  return json;
}

/** pulls/<n> with body_html (the full+json media type, as mm-preflight.sh reads it). */
async function readPull(gh, repo, pr) {
  const { status, json } = parseIncluded(await gh(['api', '-i', '-X', 'GET', '-H', 'Accept: application/vnd.github.full+json', `/repos/${repo}/pulls/${pr}`]));
  if (status !== 200) throw new Error(`reading pulls/${pr}: HTTP ${status}`);
  return json;
}

/** The whole pulls/<n>/files list, following Link: rel="next", at most MAX_FILES entries. */
async function readFiles(api, repo, pr) {
  const out = [];
  let next = `/repos/${repo}/pulls/${pr}/files?per_page=100`;
  for (let page = 0; next && page < MAX_FILES / 100 + 1; page++) {
    const { status, json, headers } = await api.request('GET', next);
    if (status !== 200 || !Array.isArray(json)) throw new Error(`reading the file list: HTTP ${status}`);
    out.push(...json);
    next = nextLink(headers?.link);
  }
  return out;
}

/** The PR's closing references: { total, issues: [numbers of this repository's issues] }. Throws on a partial read. */
async function readClosing(api, repo, pr) {
  const [owner, name] = repo.split('/');
  const data = await api.graphql(
    'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){closingIssuesReferences(first:100){totalCount nodes{number repository{nameWithOwner}}}}}}',
    { owner, name, number: Number(pr) },
  );
  const refs = data?.repository?.pullRequest?.closingIssuesReferences;
  if (!refs || !Number.isSafeInteger(refs.totalCount) || !Array.isArray(refs.nodes) || refs.nodes.length !== refs.totalCount) {
    throw new Error('the closing issue list could not be read whole');
  }
  const issues = refs.nodes.filter((n) => String(n?.repository?.nameWithOwner ?? '').toLowerCase() === repo.toLowerCase() && Number.isSafeInteger(n.number)).map((n) => n.number);
  return { total: refs.totalCount, issues: [...new Set(issues)].sort((a, b) => a - b) };
}

/**
 * A file of the repository at a commit, through the contents API, as preflight's fetch_blob: each path segment
 * percent-encoded, the answer naming exactly that path, base64, at most 1 MiB. → { text } | { absent: true } |
 * { notRegular: true }; throws on anything else.
 */
export async function fetchBlob(api, repo, sha, p, budget = null) {
  if (budget) {
    if (!(budget.left > 0)) throw new Error(TOO_MANY_SPECS);
    budget.left -= 1;
  }
  const enc = p.split('/').map(encodeURIComponent).join('/');
  const { status, json } = await api.request('GET', `/repos/${repo}/contents/${enc}?ref=${sha}`);
  if (status === 404) return { absent: true };
  if (status !== 200) throw new Error(`${p} at ${sha.slice(0, 12)}: HTTP ${status}`);
  if (Array.isArray(json) || json?.type !== 'file' || json?.path !== p) return { notRegular: true };
  if (json.encoding !== 'base64' || typeof json.content !== 'string' || !Number.isSafeInteger(json.size)) throw new Error(`${p} at ${sha.slice(0, 12)}: no base64 content`);
  if (json.size > 1048576) throw new Error(`${p} at ${sha.slice(0, 12)} is over the contents API's 1 MiB`);
  const bytes = Buffer.from(json.content.replace(/\s+/g, ''), 'base64');
  if (bytes.length !== json.size) throw new Error(`${p} at ${sha.slice(0, 12)}: ${bytes.length} bytes, the API says ${json.size}`);
  return { text: bytes.toString('utf8') };
}

/** validateSpecFrontmatter's errors for a spec text. */
const frontmatterErrors = (text) => validateSpecFrontmatter(parseSpecFrontmatter(text).frontmatter).errors;

/**
 * Each changed spec validated at the head, an error the same path's base blob already has being a warning (preflight's
 * validate_specs). `entries`: [{ status, filename }]. → { errors: [string], warnings: [string] }; throws on a read
 * failure and past the read `budget` ({ left }), and an entry that is not a regular file at the head is an error.
 */
export async function validateSpecs(api, repo, { headSha, baseSha, entries, budget = null }) {
  const errors = [];
  const warnings = [];
  for (const { status, filename: p } of entries) {
    if (status === 'removed') continue;
    const head = await fetchBlob(api, repo, headSha, p, budget);
    if (head.notRegular) { errors.push(`${p}: not a regular file at the head (a symlink, a submodule or a directory)`); continue; }
    if (head.absent) throw new Error(`${p} is missing at the head ${headSha.slice(0, 12)}`);
    const headErrs = frontmatterErrors(head.text);
    if (!headErrs.length) continue;
    let baseErrs = [];
    if (!['added', 'renamed', 'copied'].includes(status)) {
      const base = await fetchBlob(api, repo, baseSha, p, budget);
      if (base.text !== undefined) baseErrs = frontmatterErrors(base.text);
      else if (base.notRegular) throw new Error(`${p} at the base ${baseSha.slice(0, 12)} is not a regular file`);
    }
    for (const e of headErrs) (baseErrs.includes(e) ? warnings : errors).push(`${p}: ${e}${baseErrs.includes(e) ? ' (already in the base)' : ''}`);
  }
  return { errors, warnings };
}

// ---------------------------------------------------------------------------------------------
// The issue contract
// ---------------------------------------------------------------------------------------------

/** An environment with no host source: PATH, the token and an empty HOME (no ~/.claude, no fleet variables). */
function cleanEnv(env, home) {
  const out = { HOME: home };
  for (const k of ['PATH', 'GH_TOKEN', 'GITHUB_TOKEN', 'GH_HOST']) if (env[k] !== undefined) out[k] = env[k];
  return out;
}

/**
 * The operator source on the default branch only (#372 decision): `{ neutral }` when there is none, or it is a team,
 * or it names no operator; `{ ok, globs }` for an allowlist; throws when the config cannot be read or is malformed.
 */
export async function committedOperatorSource(api, repo) {
  const committed = await readCommittedConfig({ repo, api });
  const file = committed.files.mergeMonster ?? committed.files.operators;
  if (!file) return { neutral: 'no operator source on the default branch: commit .claude/engsys-operators.yml (or a .claude/merge-monster.yml with operators) to check issue contracts' };
  const keys = operatorKeys(file.text, file.source);
  if (keys.operatorsTeam) return { neutral: `the operator source on the default branch is operators_team ${code(keys.operatorsTeam)}, which GITHUB_TOKEN cannot read (org teams need a token with Members: read): the issue contract is not checked` };
  if (!keys.operators.length) return { neutral: `the operator source on the default branch (${code(file.source)}) names no operator` };
  let globs = [];
  if (committed.files.mergeMonster) {
    const cfg = parseYaml(String(committed.files.mergeMonster.text ?? ''));
    const g = cfg && typeof cfg === 'object' && Object.prototype.hasOwnProperty.call(cfg, 'security_sensitive_globs') ? cfg.security_sensitive_globs : [];
    if (g !== null && g !== undefined) {
      if (!Array.isArray(g) || g.some((x) => typeof x !== 'string' || !x.trim())) throw new Error(`${committed.files.mergeMonster.source}: security_sensitive_globs must be a list of non-empty strings`);
      globs = [...new Set(g.map((x) => x.trim()))];
    }
  }
  return { ok: true, globs };
}

/**
 * contract-check for the trusted closing issues, on API snapshots (preflight's contract step, here for every trusted
 * meta, schema 1 included). → { neutral } | { verdict, unchecked } | { failure }. `unchecked` lists the closing issues with
 * no trusted meta (review-436 M4), which contract-check could not judge.
 */
async function issueContract({ api, gh, repo, pull, files, closing, env, cwd, budget = null }) {
  let source;
  try { source = await committedOperatorSource(api, repo); } catch (e) { return { failure: `the operator config on the default branch could not be read: ${e?.message ?? e}` }; }
  if (source.neutral) return { neutral: source.neutral };
  if (!closing.issues.length) return { neutral: 'the PR closes no issue of this repository, so there is no contract to check' };
  if (closing.issues.length > MAX_CLOSING_ISSUES) return { tooManyClosing: closing.issues.length };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-gate-home-'));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-gate-run-'));
  try {
    const contracts = [];
    const numbers = []; // each contract's issue number, for the cited spec's issues: check (#496)
    const unchecked = [];
    for (const n of closing.issues) {
      const { doc, config } = await fetchIssue({ number: n, repo, cwd, env: cleanEnv(env, home), gh });
      const unreadable = doc.status !== 'ok' || typeof doc.issue?.body !== 'string' || (doc.unreadable ?? []).length > 0;
      if (unreadable) return { failure: `the trust of issue #${n} could not be decided (${doc.status !== 'ok' ? `status ${doc.status}` : (doc.unreadable ?? []).map((u) => u.where).join(', ') || 'its body was not returned'})` };
      const record = contractRecord(doc, config);
      if (record.meta) {
        contracts.push(record);
        numbers.push(n);
      }
      else unchecked.push(n);
    }
    if (!contracts.length) return { neutral: `no closing issue (${closing.issues.map((n) => `#${n}`).join(', ')}) has a trusted engsys meta` };
    // Each spec the contract needs, as preflight reads them: the cited ones at the base and the head, and every changed
    // docs/specs file at the base only (contract-check lists an existing one as a spec edit).
    const cited = unique(contracts.flatMap((c) => (Array.isArray(c.meta.spec_refs) ? c.meta.spec_refs : []))
      .filter((r) => typeof r === 'string').map((r) => r.split('#')[0].trim().replace(/\/{2,}/g, '/')));
    const changed = files.flatMap(pathsOf).filter((p) => typeof p === 'string');
    const changedSpecs = unique(changed.map((p) => p.replace(/\/{2,}/g, '/')).filter((p) => /^docs\/specs\/.*\.md$/.test(p)));
    const baseSnap = {};
    const headSnap = {};
    for (const p of unique([...cited, ...changedSpecs])) {
      if (!p.startsWith('docs/specs/') || !p.endsWith('.md') || /(^|\/)\.\.?(\/|$)/.test(p)) continue;
      const added = files.some((f) => f.filename === p && ['added', 'renamed', 'copied'].includes(f.status));
      for (const [side, sha, snap] of [['base', pull.base.sha, baseSnap], ['head', pull.head.sha, headSnap]]) {
        if (side === 'head' && !cited.includes(p)) continue;
        const blob = await fetchBlob(api, repo, sha, p, budget);
        if (blob.notRegular) return { failure: `${p} at the ${side} is not a regular file` };
        if (blob.text !== undefined && (side === 'head' || !added)) snap[p] = blob.text;
      }
    }
    const verdict = verifyContract({
      repoRoot: work, issueContracts: contracts, issueNumbers: numbers, changedFiles: changed, phase: 'pr', checkTestIds: false,
      specSource: { kind: 'snapshot', files: baseSnap }, headSource: { kind: 'snapshot', files: headSnap },
      prBody: typeof pull.body === 'string' ? pull.body : '', prBodyHtml: typeof pull.body_html === 'string' ? pull.body_html : null,
      sensitiveGlobs: source.globs,
    });
    return { verdict, unchecked };
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------------------------

const list = (xs, max = 50) => xs.slice(0, max).map((x) => `- ${code(x)}`).join('\n') + (xs.length > max ? `\n- and ${xs.length - max} more` : '');

/** The spec gate's check run from its classification and validation. */
export function specGateRun({ gate, validation = { errors: [], warnings: [] }, error = null }) {
  if (error === TOO_MANY_SPECS) return { name: CHECK.SPEC, conclusion: 'failure', title: 'Too many spec files to validate', summary: `The spec gate does not pass: ${TOO_MANY_SPECS}. Split the PR.` };
  if (error) return { name: CHECK.SPEC, conclusion: 'failure', title: 'The spec gate could not decide', summary: `The spec gate could not read its inputs, so it does not pass: ${code(error)}` };
  const notes = [
    ...(validation.errors.length ? ['', '**Spec frontmatter errors at the head:**', list(validation.errors)] : []),
    ...(validation.warnings.length ? ['', 'Errors the base already has (warnings):', list(validation.warnings)] : []),
  ];
  if (!gate.gated) {
    return validation.errors.length
      ? { name: CHECK.SPEC, conclusion: 'failure', title: 'A changed spec has frontmatter errors', summary: ['No spec change needs an operator\'s approval, but a changed spec does not validate.', ...notes].join('\n') }
      : { name: CHECK.SPEC, conclusion: 'success', title: 'No spec change needs an operator\'s approval', summary: ['This PR adds no spec and edits none beyond a cited spec\'s closeout.', ...notes].join('\n') };
  }
  const what = gate.kind === 'spec_only'
    ? 'This PR changes only specs and closes no issue (spec_only).'
    : 'This PR adds a spec, or edits an existing spec beyond a cited spec\'s closeout (spec_edit).';
  return {
    name: CHECK.GATED,
    conclusion: validation.errors.length ? 'failure' : 'neutral',
    title: validation.errors.length ? 'Operator approval needed; a changed spec has frontmatter errors' : 'Operator approval needed',
    summary: [what, 'Merging it approves the spec: the operator\'s own merge is the approval. This check only reports and holds nothing.', '', '**Spec files:**', list(gate.files), ...notes].join('\n'),
  };
}

/**
 * The issue contract's check run. Untrusted text (paths, messages that may carry them) reaches the summary only through
 * code() and list() (review-436 M3); `neutral` texts are built from the default branch's committed config, its
 * values code()d where they are made.
 */
export function contractRun(result) {
  if (result.neutral) return { name: CHECK.CONTRACT, conclusion: 'neutral', title: 'The issue contract was not checked', summary: result.neutral };
  if (result.tooManyClosing) {
    return { name: CHECK.CONTRACT, conclusion: 'failure', title: 'Too many closing issues to check', summary: `The issue contract does not pass: this PR closes ${Number(result.tooManyClosing)} issues of this repository, and it checks at most ${MAX_CLOSING_ISSUES} (each costs several API reads to decide its trust). None was fetched. Close fewer issues per PR.` };
  }
  if (result.failure === TOO_MANY_SPECS) return { name: CHECK.CONTRACT, conclusion: 'failure', title: 'Too many spec files to validate', summary: `The issue contract does not pass: ${TOO_MANY_SPECS}. Split the PR.` };
  if (result.failure) return { name: CHECK.CONTRACT, conclusion: 'failure', title: 'The issue contract could not be checked', summary: `The issue contract could not be checked, so it does not pass: ${code(result.failure)}` };
  const v = result.verdict;
  const unchecked = Array.isArray(result.unchecked) ? result.unchecked.filter((n) => Number.isSafeInteger(n)) : [];
  const uncheckedNote = unchecked.length
    ? ['', `**Not checked** (no trusted engsys meta; the merge gate would refuse these as missing_issue_meta): ${unchecked.map((n) => `#${n}`).join(', ')}`]
    : [];
  if (v.ok) {
    const permitted = v.undeclaredTouches.length ? ['', 'Permitted by the co-commit justification:', list(v.undeclaredTouches)] : [];
    const warnings = v.warnings.length ? ['', 'Warnings:', list(v.warnings)] : [];
    if (unchecked.length) {
      return { name: CHECK.CONTRACT, conclusion: 'neutral', title: `${unchecked.length} closing issue(s) have no trusted meta and were not checked`, summary: ['contract-check passed for the closing issues with a trusted meta, but not every closing issue has one.', ...uncheckedNote, ...permitted, ...warnings].join('\n') };
    }
    return { name: CHECK.CONTRACT, conclusion: 'success', title: 'The diff stays within the closing issues\' touches', summary: ['contract-check passed for every closing issue, each with a trusted meta.', ...permitted, ...warnings].join('\n') };
  }
  const outside = v.unjustifiedTouches.length ? v.unjustifiedTouches : v.undeclaredTouches;
  return {
    name: CHECK.CONTRACT,
    conclusion: 'failure',
    title: outside.length ? `${outside.length} path(s) outside the closing issues' touches` : `contract-check: ${v.status}`,
    summary: [
      `contract-check: ${code(v.status)}.`,
      ...(outside.length ? ['', '**Paths outside `touches`:**', list(outside)] : []),
      '', 'Errors:', list(v.errors.map((e) => e.split('\n')[0]), 20),
      ...uncheckedNote,
    ].join('\n'),
  };
}

/**
 * Read the PR, decide both checks, and post them on its head SHA (or return them, with `post: false`).
 * → { head, runs: [{ name, conclusion, title, summary }] }
 */
export async function report({ repo, pr, api, gh, env = process.env, cwd = process.cwd(), post = true }) {
  const pull = await readPull(gh, repo, pr);
  const headSha = pull?.head?.sha;
  if (!/^[0-9a-f]{40}$/.test(headSha ?? '') || !/^[0-9a-f]{40}$/.test(pull?.base?.sha ?? '')) throw new Error('pulls/<n> named no head or base commit');
  if (String(pull?.base?.repo?.full_name ?? '').toLowerCase() !== repo.toLowerCase()) throw new Error(`the PR's base is not ${repo}`);
  let files = null;
  let closing = null;
  let readError = null;
  try {
    files = await readFiles(api, repo, pr);
    closing = await readClosing(api, repo, pr);
  } catch (e) {
    readError = e?.message ?? String(e);
  }

  let contract;
  let specEdits = null;
  const budget = { left: MAX_BLOB_READS };
  if (readError) contract = { failure: readError };
  else {
    const first = classifySpecGate({ files, changedFiles: pull.changed_files, closingCount: closing.total });
    if (first.error) contract = { failure: first.detail };
    else if (first.kind === 'spec_only') contract = { neutral: 'a spec-only PR that closes no issue has no contract to check' };
    else {
      try { contract = await issueContract({ api, gh, repo, pull, files, closing, env, cwd, budget }); } catch (e) { contract = { failure: e?.message ?? String(e) }; }
      if (contract.verdict) specEdits = contract.verdict.specEdits ?? [];
    }
  }

  let spec;
  if (readError) spec = specGateRun({ error: readError });
  else {
    const gate = classifySpecGate({ files, changedFiles: pull.changed_files, closingCount: closing.total, specEdits });
    if (gate.error) spec = specGateRun({ error: gate.detail });
    else {
      const entries = (gate.kind === 'spec_only' ? files : files.filter((f) => isSpecPath(f.filename))).map((f) => ({ status: f.status, filename: f.filename }));
      try {
        spec = specGateRun({ gate, validation: await validateSpecs(api, repo, { headSha, baseSha: pull.base.sha, entries, budget }) });
      } catch (e) {
        spec = specGateRun({ error: e?.message ?? String(e) });
      }
    }
  }
  const runs = [spec, contractRun(contract)];
  if (post) {
    // The verdicts are for headSha. If the PR moved while they were made, post nothing (review-436 M2, preflight's
    // head_moved): the run for the new head reports it. The workflow's concurrency group cancels this run too.
    const again = await readPull(gh, repo, pr);
    if (again?.head?.sha !== headSha) throw new Error(`head_moved: the PR's head moved from ${headSha.slice(0, 12)} while it was checked; nothing was posted`);
    for (const r of runs) {
      const { status, json } = await api.request('POST', `/repos/${repo}/check-runs`, {
        name: r.name, head_sha: headSha, status: 'completed', conclusion: r.conclusion, output: { title: r.title, summary: r.summary.slice(0, 60000) },
      });
      if (status !== 201) throw new Error(`posting the "${r.name}" check run: HTTP ${status}${json?.message ? ` (${String(json.message).slice(0, 120)})` : ''}`);
    }
  }
  return { head: headSha, runs };
}

// ---------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------

const USAGE = `usage: spec-gate-report.mjs --repo <owner/name> --pr <n> [--dry-run]
  Reports the spec gate and the issue contract of a pull request as check runs on its head (report-only; #372).
  --dry-run prints the check runs as JSON instead of posting them.
exit: 0 posted (or printed), 1 could not, 2 bad arguments
`;

export async function main(argv, { out = process.stdout, err = process.stderr, env = process.env, cwd = process.cwd(), gh = null } = {}) {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, strict: true, options: { repo: { type: 'string' }, pr: { type: 'string' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } }));
  } catch (e) {
    err.write(`spec-gate-report: ${e.message}\n${USAGE}`);
    return 2;
  }
  if (values.help) { out.write(USAGE); return 0; }
  if (!REPO_RE.test(values.repo ?? '') || /\/\.\.?$/.test(values.repo)) { err.write(`spec-gate-report: --repo must be owner/name\n${USAGE}`); return 2; }
  if (!PR_RE.test(values.pr ?? '')) { err.write(`spec-gate-report: --pr must be a PR number\n${USAGE}`); return 2; }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-gate-gh-'));
  try {
    const run = gh ?? ghRunner({ bin: resolveGh({}), env: cleanEnv(env, home) });
    const api = ghApiClient({ gh: run });
    const res = await report({ repo: values.repo, pr: values.pr, api, gh: run, env, cwd, post: !values['dry-run'] });
    out.write(`${JSON.stringify({ head: res.head, runs: res.runs.map((r) => ({ name: r.name, conclusion: r.conclusion, title: r.title })), posted: !values['dry-run'] })}\n`);
    if (values['dry-run']) out.write(`${JSON.stringify(res.runs, null, 2)}\n`);
    return 0;
  } catch (e) {
    err.write(`spec-gate-report: ${JSON.stringify(String(e?.message ?? e).slice(0, 500))}\n`);
    return 1;
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

if (isMainEntry(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
