#!/usr/bin/env node
// land-spec.mjs — lands a product spec on `spec/<slug>` by plumbing, idempotently, and opens its PR (NA-IG-6, NA-IG-10).
//
// Zero-dependency ESM, Node >= 20. Design: docs/specs/intent-gradient-universal-specs.md, Architecture § 3
// ("Landing specs"), § 4 (Scripts), Security § 1 (the "Prompt-injected agent" row: forged markers).
//
//   node land-spec.mjs --repo <owner/name> docs/specs/<slug>.md
//
// Specs land by a docs-only PR, and that merge is the operator's approval. The model must not hand-run git to get
// there, so this one script:
//   1. checks the path (`docs/specs/<slug>.md`, a regular file, no symlink anywhere on it, opened with O_NOFOLLOW and
//      read from that one descriptor), the content (no line that starts with a forged trust marker) and the
//      frontmatter (status draft or active, one `status:` line, tier S, M or L, validateSpecFrontmatter ok), all on
//      the exact bytes that will be committed;
//   2. runs gitleaks on those bytes (commit-tree skips the pre-commit hook);
//   3. reads the repository's default branch and its tip from the GitHub API (never from the clone), fetches that
//      commit by SHA, and builds ONE commit on it holding only the spec (temporary index in a private directory,
//      `commit-tree`, mode 100644): the operator's checkout, HEAD, index and other files are never touched;
//   4. pushes `<sha>:refs/heads/spec/<slug>` (multi-fleet: `spec/<fleet>/<slug>`) with
//      `--force-with-lease=<ref>:<the PR head as the API reports it>`, hooks included;
//   5. opens the PR (`gh pr create`) with a title and body made from the validated slug, spec_id and issue numbers.
// It never approves, merges or labels a PR. It keeps the working-tree draft until the PR merges; a re-run after the
// merge removes an untracked draft whose bytes match the landed blob and says so. A spec the default branch already holds
// as shipped, concluded or archived is never landed again (spec_already_shipped).
//
// Idempotent: with an open PR on the branch it updates the branch and makes no second PR. It adopts only a PR that is
// its own (same repository, head exactly the branch, base the default branch, no closing keyword in the body and no closing
// issue at all (closingIssuesReferences, the sidebar included), and a
// head commit of its own shape: one parent on the default branch, one changed path: the spec).
//
// --from <spike|proto>/<slug> concludes a spike or prototype in two commits (Architecture § 3, NA-IG-5): in the contained
// worktree (clean apart from the spec, the local tip equal to origin's) it stamps final_sha (the tip) and concluded_on,
// refuses an empty or template Outcome (spec-slice's isOutcomeFilled, the one definition), makes the conclusion commit
// (only the spec, one parent: final_sha) by plumbing, pushes it with a lease, reports whether the first commit after the
// merge base changed only the spec (NA-IG-1), then lands that same blob on spec/<slug> by the product path above.
// --discard-uncommitted (with --from, for /promote <slug> kill: outcome killed, or inconclusive for a spike, and only in a
// linked worktree) accepts a dirty worktree: it lists the uncommitted paths under "Discarded uncommitted work:" at the end
// of ## Outcome (after the filled-Outcome check, so the list never fills it), and discards exactly the paths that list
// names, by literal pathspecs, only once the conclusion commit that records them is on origin. A re-run keeps the tip's
// list byte for byte.
//
// Exit codes: 0 landed; 1 refused (the reason token comes first on stderr); 3 the lease failed or the PR / branch is
// not this script's; 4 a git or gh failure after validation. The last stdout line of a landing is
// `landed <branch> pr=<n> url=<url>`.
//
// NA-IG-10: every git and gh spawn is execFile with an argument array; git always gets scrubbedGitEnv(), replace refs
// off, literal pathspecs and `core.fsmonitor=false`; nothing reaches a shell string.

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_BRANCH_RE } from '../lib/contract-check.mjs';
import { ghApiClient } from '../lib/gate-check.mjs';
import { historyLockedEnv, scrubbedGitEnv } from '../lib/git-env.mjs';
import { isMainEntry } from '../lib/is-main.mjs';
import { CONTRACT_TOKENS, REPO_RE, ghRunner, resolveGh, slugFromRemote } from '../lib/issue-contract.mjs';
import { MARKER as NYX_REVIEW_MARKER } from '../lib/security-verdict.mjs';
import { BRANCH_RE, DUPLICATE_KEYS, FENCE_RE, SLUG_RE, isOutcomeFilled, parseSpecFrontmatter, validateSpecFrontmatter } from '../lib/spec-slice.mjs';
import { DEFAULT_LABEL, createMarkerRe, normalizeUntrusted } from '../lib/untrusted.mjs';
import { isSpecHead } from './start-gate.mjs';

// ---------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------

/** The comment-marker names a spec line may not start with (Security § 1): one list, built from the markers' own exports. */
const NYX_REVIEW_TOKEN = NYX_REVIEW_MARKER.replace(/^<!--\s*/, '').replace(/\s*-->$/, '');
export const REFUSED_MARKERS = Object.freeze({
  /** `<!-- <token>` at the start of a line: issue-contract's tokens, security-verdict's marker, and gate-check's request. */
  commentTokens: Object.freeze([...CONTRACT_TOKENS, NYX_REVIEW_TOKEN, 'gate-request']),
  /** The untrusted envelope: untrusted.mjs's marker regexp for this label (`createMarkerRe`, a fresh one per use). */
  envelopeLabel: DEFAULT_LABEL,
});

/** A fleet id, as claim.mjs and federation.mjs read it (the test pins this to claim.mjs's export). */
export const FLEET_ID_RE = /^[a-z][a-z0-9-]{1,20}$/;
/**
 * A closing keyword followed by an issue reference: a PR body that has one is not land-spec's (Amendment, Requirement 5).
 * Every form GitHub closes on: `#N`, `owner/repo#N` and an issue URL. A second check: the authoritative one is the PR's own
 * `closingIssuesReferences`, which also covers an issue linked in the sidebar.
 */
export const CLOSING_RE = /\b(close[sd]?|fix(e[sd])?|resolve[sd]?)\b\s*:?\s*(#|[\w.-]+\/[\w.-]+#|https?:\/\/\S+\/issues\/)\d/i;
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SPEC_PATH_RE = /^docs\/specs\/([^/]+)\.md$/;
/** A spec larger than this is not a spec. */
const MAX_SPEC_BYTES = 2 * 1024 * 1024;
const MAX_BUFFER = 64 * 1024 * 1024;
const LANDABLE_STATUSES = ['draft', 'active'];
const LANDABLE_TIERS = ['S', 'M', 'L'];
/** The PR-head re-read after a push: retries while GitHub still answers the old head (it updates a PR's head asynchronously). */
const VIEW_RETRIES = 4;
const VIEW_RETRY_MS = 2000;

export const EXIT = Object.freeze({ LANDED: 0, REFUSED: 1, LEASE: 3, FAILED: 4 });

const USAGE = `usage:
  land-spec.mjs --repo <owner/name> docs/specs/<slug>.md
      Lands a product spec: sets status: active in one commit on the default branch's tip (read from the GitHub API),
      pushes it to spec/<slug> (spec/<fleet>/<slug> when FLEET_ID is set) and opens the PR. Re-running it with the PR
      open updates the branch and opens no second PR. It never approves, merges or labels a PR.
      --repo is required and is never inferred from the clone. The path is relative to the repository's top level.
  land-spec.mjs --repo <owner/name> docs/specs/<slug>.md --from <spike|proto>/<slug>
      Concludes a spike or prototype in two commits. In its worktree (clean apart from the spec, the local tip equal to
      origin's) the session has set status: concluded and outcome and filled ## Outcome, uncommitted. This stamps
      final_sha (the tip) and concluded_on, makes the conclusion commit (only the spec, parent final_sha) on the branch,
      pushes it with a lease, reports whether the first commit after the merge base changed only the spec, then lands
      the same blob on spec/<slug> and opens the PR as above. Re-running it after the conclusion commit is pushed only
      lands the spec.
  land-spec.mjs --repo <owner/name> docs/specs/<slug>.md --from <spike|proto>/<slug> --discard-uncommitted
      /promote <slug> kill only (outcome: killed, or inconclusive for a spike): the worktree may be dirty. The
      uncommitted paths are listed under "Discarded uncommitted work:" in ## Outcome, the conclusion commit is pushed,
      and then exactly the listed paths are discarded (restored from the tip or removed; ignored files kept).
  land-spec.mjs --help

exit codes: 0 landed; 1 refused (the reason token is first on stderr); 3 lease failed or a foreign PR or branch;
4 a git or gh failure after validation. The last stdout line is: landed <branch> pr=<n> url=<url>
`;

const oneLine = (s, n = 300) => String(s ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, n);

/** A refusal or failure with its exit code and reason token. */
class LandError extends Error {
  constructor(code, token, detail = '') {
    super(`${token}: ${detail}`);
    this.exitCode = code;
    this.token = token;
    this.detail = detail;
  }
}
const refuse = (token, detail) => new LandError(EXIT.REFUSED, token, detail);
const foreign = (token, detail) => new LandError(EXIT.LEASE, token, detail);
const failed = (token, detail) => new LandError(EXIT.FAILED, token, detail);

// ---------------------------------------------------------------------------------------------
// The path: no link is followed (Amendment, Requirement 1)
// ---------------------------------------------------------------------------------------------

/**
 * The slug of a spec path argument, or null: `docs/specs/<slug>.md` with a slug of spec-slice's SLUG_RE. A path with
 * a `..`, a second directory level, an uppercase letter, a backslash or a leading `/` has no match.
 */
export function slugOfSpecPath(arg) {
  if (typeof arg !== 'string') return null;
  const m = SPEC_PATH_RE.exec(arg);
  return m && SLUG_RE.test(m[1]) ? m[1] : null;
}

/**
 * Read the spec from `top`: lstat of every component (none may be a symlink; `docs` and `docs/specs` directories, the
 * file regular), then open with O_NOFOLLOW, fstat and read from that one descriptor. Returns
 * { bytes, dev, ino } (the identity of what was read, for a later removal). Throws invalid_spec_path.
 */
export function readSpecFile(top, rel) {
  const bad = (why) => refuse('invalid_spec_path', `${rel}: ${why}`);
  const parts = rel.split('/');
  let at = top;
  for (let i = 0; i < parts.length; i++) {
    at = path.join(at, parts[i]);
    let st;
    try { st = fs.lstatSync(at); } catch { throw bad(i === parts.length - 1 ? 'no such file' : `${parts.slice(0, i + 1).join('/')} does not exist`); }
    if (st.isSymbolicLink()) throw bad(`${parts.slice(0, i + 1).join('/')} is a symlink; land-spec follows no link`);
    if (i < parts.length - 1 && !st.isDirectory()) throw bad(`${parts.slice(0, i + 1).join('/')} is not a directory`);
    if (i === parts.length - 1 && !st.isFile()) throw bad('not a regular file');
  }
  if (typeof fs.constants.O_NOFOLLOW !== 'number') throw bad('this platform cannot open a file without following links');
  let fd;
  try {
    fd = fs.openSync(at, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (e) {
    throw bad(`cannot be opened without following a link (${e.code || 'error'})`);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw bad('not a regular file');
    if (st.size > MAX_SPEC_BYTES) throw refuse('invalid_spec_content', `${rel} is larger than ${MAX_SPEC_BYTES} bytes`);
    const bytes = Buffer.alloc(st.size);
    let got = 0;
    while (got < bytes.length) {
      const n = fs.readSync(fd, bytes, got, bytes.length - got, got);
      if (n === 0) break;
      got += n;
    }
    // The path, resolved, must still be this path: a directory swapped for a link after the lstat is caught here.
    let real;
    try { real = fs.realpathSync(at); } catch { throw bad('vanished while it was read'); }
    if (real !== path.join(fs.realpathSync(top), ...parts)) throw bad(`resolves to ${real}, outside docs/specs/`);
    return { bytes: bytes.subarray(0, got), dev: st.dev, ino: st.ino };
  } finally {
    fs.closeSync(fd);
  }
}

// ---------------------------------------------------------------------------------------------
// Content: no forged trust marker (Amendment, Requirement 3)
// ---------------------------------------------------------------------------------------------

const LINE_BREAK_RE = /\r\n|[\n\r\u2028\u2029\u0085]/;
const escapeRe = (s) => s.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');
const TOKEN_ALT = REFUSED_MARKERS.commentTokens.map(escapeRe).join('|');
const COMMENT_MARKER_RE = new RegExp(`^<!--\\s*(${TOKEN_ALT})`, 'i');
const TOKEN_START_RE = new RegExp(`^(${TOKEN_ALT})`, 'i');
const BARE_OPENER_RE = /^<!--\s*$/;
/** What may stand before an envelope marker on a line that still "starts with" it: rule and quote decoration, never a letter or a backtick. */
const ENVELOPE_PREFIX_RE = /^[\s=\-_*#>~|+:.]*$/;
const lstrip = (s) => s.replace(/^\s+/, '');

/** The raw line and its normalized form (NFKC, invisible characters stripped, homoglyphs folded), without repeats. */
const variantsOf = (line) => [...new Set([line, normalizeUntrusted(line)])];

/** The marker a line starts with (after leading whitespace, case-insensitively), or null. */
function startsWithMarker(line) {
  for (const v of variantsOf(line)) {
    const s = lstrip(v);
    const m = COMMENT_MARKER_RE.exec(s);
    if (m) return m[1].toLowerCase();
    const e = createMarkerRe(REFUSED_MARKERS.envelopeLabel).exec(s); // a fresh regexp, never the shared g-flag MARKER_RE
    if (e && ENVELOPE_PREFIX_RE.test(s.slice(0, e.index))) return 'untrusted-envelope';
  }
  return null;
}
/** Does the line open an HTML comment and say nothing more (`<!--`), so that the next line carries the marker? */
const opensBareComment = (line) => variantsOf(line).some((v) => BARE_OPENER_RE.test(lstrip(v)));
/** The marker a line carries when it follows a bare `<!--` line. */
function startsWithToken(line) {
  for (const v of variantsOf(line)) {
    const m = TOKEN_START_RE.exec(lstrip(v));
    if (m) return m[1].toLowerCase();
  }
  return null;
}

/**
 * One reading of the lines. `commentAware` makes a fence line inside an HTML comment block (opened by a line starting
 * `<!--` without `-->`) not count, as CommonMark reads an HTML block; without it only fences count. Returns
 * { hits: [{ line, marker, next? }], openFence: line|null }. A line inside a fence is never a hit.
 */
function scanLines(lines, { commentAware, ignoreFences = false, from = 0 }) {
  const hits = [];
  let fence = null; // { marker, line } while inside a fenced block
  let comment = false;
  for (let i = from; i < lines.length; i++) {
    const l = lines[i];
    const f = FENCE_RE.exec(l);
    if (!ignoreFences && fence) {
      if (f && f[1][0] === fence.marker[0] && f[1].length >= fence.marker.length && !f[2].trim()) fence = null;
      continue;
    }
    if (commentAware && comment) {
      if (l.includes('-->')) comment = false;
    } else if (!ignoreFences && f && !(f[1][0] === '`' && f[2].includes('`'))) {
      fence = { marker: f[1], line: i + 1 };
      continue;
    }
    const marker = startsWithMarker(l);
    if (marker) {
      hits.push({ line: i + 1, marker });
    } else if (opensBareComment(l)) {
      // `<!--` alone, then the marker on the next non-blank line: the same forgery, split across lines. Blank and
      // whitespace-only lines in between do not end the comment, and parseIssueMeta reads such a block as valid.
      let j = i + 1;
      while (j < lines.length && /^\s*$/.test(lines[j])) j++;
      const next = lines[j];
      const token = next === undefined ? null : startsWithToken(next);
      if (token) hits.push({ line: i + 1, marker: token, next: j + 1 });
    }
    if (commentAware && !comment && lstrip(l).startsWith('<!--') && !l.slice(l.indexOf('<!--') + 4).includes('-->')) comment = true;
  }
  return { hits, openFence: fence ? fence.line : null };
}

/**
 * The refusals a spec's text earns for forged markers (Security § 1, "Prompt-injected agent"). A line that STARTS (after
 * leading whitespace, case-insensitively, with any `<!--\s*`) with a refused comment marker or with an untrusted
 * envelope marker is a hit, outside a fenced block; a bare `<!--` line followed by a marker line is one too. The same
 * text in backticks, mid-line or in a closed fence is allowed, so a spec can discuss the markers. An unclosed fence is
 * itself refused (`unclosed_fence`), and everything after it is scanned as if it were not fenced, because a reader that
 * ends the fence earlier sees those lines. Returns { problems: [{ token, line, detail }] } (empty when the text is fine).
 */
export function findForgedMarkers(text) {
  const lines = String(text ?? '').split(LINE_BREAK_RE);
  const problems = [];
  const seen = new Set();
  const add = (token, line, detail) => {
    const key = `${token}:${line}`;
    if (!seen.has(key)) { seen.add(key); problems.push({ token, line, detail }); }
  };
  const passes = [scanLines(lines, { commentAware: false }), scanLines(lines, { commentAware: true })];
  for (const { openFence } of passes) {
    if (openFence !== null) {
      add('unclosed_fence', openFence, `the fence opened on line ${openFence} is never closed (a ~~~ fence is closed only by ~~~, a \`\`\` fence only by \`\`\`)`);
      // The lines after it, read as unfenced: the marker a reader that ends the fence early would see.
      for (const h of scanLines(lines, { commentAware: false, ignoreFences: true, from: openFence }).hits) {
        add('forged_marker', h.line, `line ${h.line}${h.next ? ` (the marker is on line ${h.next})` : ''} starts with ${h.marker}`);
      }
    }
  }
  for (const { hits } of passes) {
    for (const h of hits) add('forged_marker', h.line, `line ${h.line}${h.next ? ` (the marker is on line ${h.next})` : ''} starts with ${h.marker}`);
  }
  problems.sort((a, b) => a.line - b.line || a.token.localeCompare(b.token));
  return { problems };
}

// ---------------------------------------------------------------------------------------------
// Frontmatter: the exact committed bytes (Amendment, Requirement 2)
// ---------------------------------------------------------------------------------------------

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/; // the same match parseSpecFrontmatter makes

/**
 * Set the one frontmatter `status:` line to `active` and check the committed text. Accepts only `status: draft` or
 * `status: active`; refuses zero or two `status:` lines, any other status, an invalid frontmatter (the validator's
 * errors) and a tier other than S, M or L. Everything but that one line is the draft's own bytes.
 * → { text, frontmatter } or throws a refusal.
 */
export function activate(text) {
  const m = FRONTMATTER_RE.exec(text);
  if (!m) throw refuse('frontmatter_missing', 'the spec has no frontmatter (a --- block on the first line)');
  const start = m[0].indexOf('\n') + 1;
  const block = m[1];
  const pieces = block.split('\n');
  const isStatus = (p) => /^status\s*:/.test(p.replace(/\r$/, ''));
  const at = pieces.flatMap((p, i) => (isStatus(p) ? [i] : []));
  if (at.length > 1) throw refuse('duplicate_frontmatter_key', `status: set by ${at.length} lines; exactly one is allowed`);
  if (at.length === 0) throw refuse('status_missing', 'the frontmatter has no status: line');
  const before = parseSpecFrontmatter(text).frontmatter.status;
  if (!LANDABLE_STATUSES.includes(before)) {
    throw refuse('status_not_landable', `status is ${JSON.stringify(oneLine(before, 40))}; land-spec lands only status: draft or status: active (a shipped, concluded or archived spec is not landed again)`);
  }
  pieces[at[0]] = `status: active${pieces[at[0]].endsWith('\r') ? '\r' : ''}`;
  const out = text.slice(0, start) + pieces.join('\n') + text.slice(start + block.length);

  // Everything below is read from the bytes about to be committed.
  const { frontmatter } = parseSpecFrontmatter(out);
  if (frontmatter.status !== 'active' || (frontmatter[DUPLICATE_KEYS] ?? []).includes('status')) {
    throw refuse('frontmatter_invalid', 'status: does not read as active after it was set');
  }
  const v = validateSpecFrontmatter(frontmatter);
  if (!v.ok) {
    const token = v.errors.some((e) => /duplicate_frontmatter_key/.test(e)) ? 'duplicate_frontmatter_key' : 'frontmatter_invalid';
    throw refuse(token, `the frontmatter is invalid:\n${v.errors.map((e) => `  - ${e}`).join('\n')}`);
  }
  if (!LANDABLE_TIERS.includes(frontmatter.tier)) {
    throw refuse('tier_not_landable', `tier is ${JSON.stringify(oneLine(frontmatter.tier, 20))}; land-spec lands tier S, M or L (a spike or prototype spec lands with --from)`);
  }
  return { text: out, frontmatter };
}

/** The PR title and body, made only from the validated slug, spec_id and issue numbers. */
export function prText({ slug, frontmatter }) {
  const issues = (Array.isArray(frontmatter.issues) ? frontmatter.issues : []).map(String);
  return {
    title: `spec(${slug}): ${frontmatter.spec_id}`,
    body: issues.length > 0 ? `${issues.map((n) => `Refs #${n}`).join('\n')}\n` : `Spec ${frontmatter.spec_id}: docs/specs/${slug}.md\n`,
  };
}

// ---------------------------------------------------------------------------------------------
// Spawning (argv only, scrubbed environment)
// ---------------------------------------------------------------------------------------------

/**
 * Run git with `args` in `cwd`. Resolves { code, stdout, stderr } and never rejects. The environment is
 * scrubbedGitEnv() (no GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE ... from the caller) without GIT_NAMESPACE, replace
 * refs off and literal pathspecs; `index` (a temporary index file) is set after the scrub. `core.fsmonitor=false` keeps a configured
 * fsmonitor command from running.
 */
function runGit(args, { cwd, env, index, input, timeout = 120000 }) {
  return new Promise((resolve) => {
    // The scrub comes first; the private index file (the one location variable this script sets) comes after it.
    const child = execFile('git', ['-c', 'core.fsmonitor=false', ...args], {
      cwd,
      env: { ...historyLockedEnv(scrubbedGitEnv(env)), GIT_NAMESPACE: undefined, GIT_LITERAL_PATHSPECS: '1', GIT_OPTIONAL_LOCKS: '0', ...(index ? { GIT_INDEX_FILE: index } : {}) },
      encoding: 'utf8',
      timeout,
      maxBuffer: MAX_BUFFER,
    }, (e, stdout, stderr) => {
      resolve({ code: e ? (Number.isInteger(e.code) ? e.code : 1) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? e?.message ?? '') });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

/** Run a non-git program (gh, gitleaks). Resolves { code, stdout, stderr, missing }. */
function runTool(bin, args, { cwd, env, timeout = 120000 }) {
  return new Promise((resolve) => {
    const child = execFile(bin, args, { cwd, env, encoding: 'utf8', timeout, maxBuffer: MAX_BUFFER }, (e, stdout, stderr) => {
      resolve({ code: e ? (Number.isInteger(e.code) ? e.code : 1) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? e?.message ?? ''), missing: e?.code === 'ENOENT' });
    });
    child.stdin.on('error', () => {});
    child.stdin.end();
  });
}

/** The environment of gh: repo-location variables scrubbed too, and no replace refs for any git it starts. */
const toolEnv = (env) => ({ ...historyLockedEnv(scrubbedGitEnv(env)), GIT_NAMESPACE: undefined }); // any git that gh starts reads history as the gates do (#442)

// ---------------------------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------------------------

/** git's stdout, or a LandError(4) naming what failed. */
async function gitOk(ctx, args, what, opts = {}) {
  const r = await runGit(args, { cwd: ctx.top, env: ctx.env, ...opts });
  if (r.code !== 0) throw failed('git_failed', `${what}: ${oneLine(r.stderr)}`);
  return r.stdout;
}

/** The secret scan that stands in for the skipped pre-commit hook: gitleaks on the exact blob. */
export async function scanSecrets(ctx, bytes, slug) {
  const dir = fs.mkdtempSync(path.join(ctx.work, 'scan-')); // one directory per scan: --from scans twice in one run
  fs.writeFileSync(path.join(dir, `${slug}.md`), bytes, { mode: 0o600 });
  const r = await runTool('gitleaks', ['dir', '--redact', '--no-banner', '--no-color', dir], { cwd: ctx.work, env: ctx.env });
  if (r.missing) {
    ctx.err.write([
      '',
      '  WARNING: gitleaks is NOT installed, so the local secret scan was skipped.',
      '     The spec commit was NOT scanned for secrets locally (land-spec builds it without the pre-commit hook).',
      '     Install it so leaks are caught before they reach a push:',
      '         brew install gitleaks      # macOS',
      '         https://github.com/gitleaks/gitleaks#installing',
      '     (CI still runs the secret-scan job as a backstop.)',
      '',
      '',
    ].join('\n'));
    return;
  }
  if (r.code !== 0) {
    throw refuse('secret_found', `gitleaks reported a potential secret in the spec (exit ${r.code}); remove it, rotate the credential, and re-run:\n${(r.stdout + r.stderr).trim().slice(0, 2000)}`);
  }
}

/**
 * The host a remote URL names, lowercased, or '' for a local path, by git's own rule: a `file://` URL is local; any other URL
 * with `://` names the host after an optional `user@`; with no `://`, a `:` before the first `/` makes it scp-like
 * (`[user@]host:path`, whatever its first character: `~git@evil.example:a/b` is ssh to evil.example); anything else is a
 * local path. `ext::` style transports give their transport name, never the GitHub host.
 */
export function remoteHost(url) {
  const u = String(url ?? '').trim();
  if (/^file:\/\//i.test(u)) return '';
  let m = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?(\[[^\]]*\]|[^:/]+)/i.exec(u);
  if (m) return m[1].toLowerCase();
  const colon = u.indexOf(':');
  const slash = u.indexOf('/');
  if (colon === -1 || (slash !== -1 && slash < colon)) return '';
  return u.slice(0, colon).replace(/^.*@/, '').toLowerCase();
}

/**
 * The host ssh connects to for `host` (`ssh -G`'s `hostname` line, so an alias in ~/.ssh/config such as `github-work` resolves
 * to its HostName), or null when ssh is missing, the lookup fails, or `host` is not a plain host name.
 */
async function sshHostname(ctx, host) {
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(host)) return null;
  const r = await runTool('ssh', ['-G', host], { cwd: ctx.top, env: ctx.toolEnv, timeout: 10000 });
  if (r.code !== 0) return null;
  const m = /^hostname[ \t]+(\S+)[ \t]*$/im.exec(r.stdout);
  return m ? m[1].toLowerCase() : null;
}

/** origin's fetch and push URLs must all name `repo` (Requirement 4), on the host gh targets (github.com unless GH_HOST). */
export async function checkOrigin(ctx) {
  const same = (a, b) => a.toLowerCase() === b.toLowerCase();
  const ghHost = String(ctx.env.GH_HOST || 'github.com').trim().toLowerCase();
  for (const push of [false, true]) {
    const r = await runGit(['remote', 'get-url', ...(push ? ['--push'] : []), '--all', '--', 'origin'], { cwd: ctx.top, env: ctx.env });
    const urls = r.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
    if (r.code !== 0 || urls.length === 0) throw refuse('origin_mismatch', `origin has no ${push ? 'push' : 'fetch'} URL; land-spec pushes to origin, which must be ${ctx.repo}`);
    for (const u of urls) {
      const slug = slugFromRemote(u);
      if (!slug || !same(slug, ctx.repo)) throw refuse('origin_mismatch', `origin's ${push ? 'push' : 'fetch'} URL names ${slug || 'no repository this script can read'}, not ${ctx.repo}; fix the remote, or pass the right --repo`);
      // A local path has no host (it cannot be GitHub's, and the PR re-read below would refuse a head GitHub does not hold).
      let host = remoteHost(u);
      // an ssh URL (scp-like or ssh://) may name a host alias: compare the host ssh would connect to; a failed lookup keeps the name
      if (host && host !== ghHost && (/^ssh:\/\//i.test(u) || !u.includes('://'))) host = (await sshHostname(ctx, host)) ?? host;
      // GitHub's own SSH-over-443 host (ssh.github.com) serves the same repositories as github.com.
      if (host === 'ssh.github.com' && ghHost === 'github.com') host = ghHost;
      if (host && host !== ghHost) throw refuse('origin_mismatch', `origin's ${push ? 'push' : 'fetch'} URL is on ${JSON.stringify(oneLine(host, 80))}, not ${ghHost} (the host gh opens the PR on); fix the remote`);
    }
  }
}

/** One commit's shape: its parents, and the raw diff against the first parent. */
async function commitShape(ctx, sha) {
  const parents = (await gitOk(ctx, ['rev-list', '--parents', '-n', '1', sha], `reading the parents of ${sha}`)).trim().split(/\s+/).slice(1);
  const raw = await gitOk(ctx, ['diff-tree', '-r', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-commit-id', '--raw', '-z', sha], `listing the paths ${sha} changes`);
  const toks = raw.split('\0').filter((t) => t !== '');
  const entries = [];
  for (let i = 0; i + 1 < toks.length; i += 2) {
    const m = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])\d*$/.exec(toks[i]);
    entries.push(m ? { srcMode: m[1], dstMode: m[2], src: m[3], dst: m[4], status: m[5], path: toks[i + 1] } : { path: toks[i + 1], malformed: true });
  }
  if (toks.length % 2 !== 0) entries.push({ path: '', malformed: true });
  return { parents, entries };
}

/** Is `shape` land-spec's: one parent, one changed path (the spec), added or modified, mode 100644? */
function isOwnShape(shape, specPath) {
  const [e] = shape.entries;
  return shape.parents.length === 1 && shape.entries.length === 1 && !e.malformed && e.path === specPath && e.dstMode === '100644' && (e.status === 'A' || e.status === 'M');
}

/** Fetch one commit by SHA (never a ref, never tags, replace refs off, FETCH_HEAD not written). */
async function fetchCommit(ctx, sha, what) {
  const r = await runGit(['fetch', '--no-tags', '--no-write-fetch-head', '--quiet', 'origin', sha], { cwd: ctx.top, env: ctx.env });
  if (r.code !== 0) throw failed('fetch_failed', `fetching ${what} (${sha}) from origin: ${oneLine(r.stderr)}`);
  const c = await runGit(['rev-parse', '--verify', '--quiet', `${sha}^{commit}`], { cwd: ctx.top, env: ctx.env });
  if (c.code !== 0 || c.stdout.trim() !== sha) throw failed('fetch_failed', `${what} (${sha}) is not a commit after the fetch`);
}

/** GET a repos/ path through the API client. → { status, json }. Throws failed. */
async function apiGet(ctx, route) {
  try {
    return await ctx.api.request('GET', route);
  } catch (e) {
    throw failed('gh_failed', `GET ${route}: ${oneLine(e?.message || e)}`);
  }
}

/** The default branch and its tip, from the API (P3's rule). */
async function defaultBranchTip(ctx) {
  const repoRes = await apiGet(ctx, `/repos/${ctx.repo}`);
  if (repoRes.status !== 200) throw failed('gh_failed', `GET /repos/${ctx.repo} gave HTTP ${repoRes.status}`);
  const def = repoRes.json?.default_branch;
  if (typeof def !== 'string' || !DEFAULT_BRANCH_RE.test(def)) throw failed('gh_failed', `unusable default branch name ${JSON.stringify(oneLine(def, 80))}`);
  const br = await apiGet(ctx, `/repos/${ctx.repo}/branches/${def}`);
  const sha = br.json?.commit?.sha;
  if (br.status !== 200 || typeof sha !== 'string' || !SHA_RE.test(sha)) throw failed('gh_failed', `GET /repos/${ctx.repo}/branches/${def} gave no usable tip commit (HTTP ${br.status})`);
  return { def, tip: sha };
}

/** The open PRs whose head is this spec's branch (or a fleet's: isSpecHead), with the fields the adoption rule reads. */
async function listSpecPrs(ctx) {
  const r = await runTool(ctx.gh, ['pr', 'list', '-R', ctx.repo, '--state', 'open', '--limit', '1000', '--json', 'number,url,headRefName,baseRefName,isCrossRepository,headRefOid,body,closingIssuesReferences'], { cwd: ctx.top, env: ctx.toolEnv });
  if (r.code !== 0) throw failed('gh_failed', `gh pr list: ${oneLine(r.stderr) || `exit ${r.code}`}`);
  let list;
  try { list = JSON.parse(r.stdout); } catch { throw failed('gh_failed', 'gh pr list did not answer JSON'); }
  if (!Array.isArray(list)) throw failed('gh_failed', 'gh pr list did not answer a list');
  return list.filter((p) => p && isSpecHead(p.headRefName, ctx.slug)).sort((a, b) => (a.number ?? 0) - (b.number ?? 0));
}

/** Refuse unless every PR on this spec's head is land-spec's own; return the one to adopt (or null). */
function adoptablePr(ctx, prs, def) {
  for (const p of prs) {
    const why = [];
    if (p.isCrossRepository !== false) why.push('it comes from a fork');
    if (p.headRefName !== ctx.branch) why.push(`its head is ${JSON.stringify(oneLine(p.headRefName, 80))}, not ${ctx.branch}`);
    if (p.baseRefName !== def) why.push(`its base is ${JSON.stringify(oneLine(p.baseRefName, 80))}, not ${def}`);
    if (CLOSING_RE.test(String(p.body ?? ''))) why.push('its body closes an issue (a spec PR says `Refs #N`)');
    if (!Array.isArray(p.closingIssuesReferences)) why.push('its closing issues could not be read');
    else if (p.closingIssuesReferences.length > 0) why.push(`it closes ${p.closingIssuesReferences.length} issue(s) (in its body or linked in the sidebar)`);
    if (!Number.isSafeInteger(p.number) || p.number < 1) why.push('it has no usable number');
    if (why.length) throw foreign('spec_pr_foreign', `open PR #${oneLine(p.number, 12)} on ${oneLine(p.headRefName, 80)} is not land-spec's: ${why.join('; ')}. Nothing was pushed.`);
  }
  return prs[0] ?? null;
}

/** The blob at `rel` in commit `sha`: { mode, sha } or null. */
async function blobAt(ctx, sha, rel) {
  const out = await gitOk(ctx, ['ls-tree', '-z', sha, '--', rel], `reading ${rel} at ${sha}`);
  const m = /^(\d{6}) (\w+) ([0-9a-f]+)\t/.exec(out);
  return m ? { mode: m[1], type: m[2], sha: m[3] } : null;
}

/** Is `rel` tracked in the operator's index? (A failure counts as tracked: a file is never removed on a guess.) */
async function isTracked(ctx, rel) {
  const r = await runGit(['ls-files', '-z', '--', rel], { cwd: ctx.top, env: ctx.env });
  return r.code !== 0 || r.stdout.length > 0;
}

/** The PR URL in gh's stdout → { number, url }, or null. */
function parsePrUrl(stdout, repo) {
  const last = String(stdout).trim().split(/\r?\n/).filter(Boolean).pop() ?? '';
  const m = /^(https:\/\/[^\s/]+\/([^\s/]+\/[^\s/]+)\/pull\/([1-9]\d*))$/.exec(last);
  return m && m[2].toLowerCase() === repo.toLowerCase() ? { number: Number(m[3]), url: m[1] } : null;
}

/** Remove the working-tree draft after the landing merged: only an untracked file, and only the very file that was read. */
async function removeMergedDraft(ctx, read) {
  const rel = ctx.specPath;
  if (await isTracked(ctx, rel)) {
    ctx.out.write(`kept ${rel}: it is tracked, and land-spec never removes a tracked file\n`);
    return;
  }
  const abs = path.join(ctx.top, rel);
  let st;
  try { st = fs.lstatSync(abs); } catch { return; }
  if (!st.isFile() || st.dev !== read.dev || st.ino !== read.ino) {
    ctx.out.write(`kept ${rel}: it changed since it was read\n`);
    return;
  }
  fs.unlinkSync(abs);
  ctx.out.write(`removed the untracked draft ${rel}: its bytes match the spec landed on ${ctx.def}\n`);
}

async function land(ctx, argvPath) {
  // --- 1. local validation: nothing below touches the network, git state or gh until all of it passes ---
  const slug = slugOfSpecPath(argvPath);
  if (!slug) throw refuse('invalid_spec_path', `${JSON.stringify(oneLine(argvPath, 120))} must be docs/specs/<slug>.md (relative to the repository's top level; a slug is lowercase letters, digits and hyphens)`);
  ctx.slug = slug;
  ctx.specPath = `docs/specs/${slug}.md`;
  const fleet = (ctx.env.FLEET_ID ?? '').trim();
  if (fleet && !FLEET_ID_RE.test(fleet)) throw refuse('invalid_fleet_id', `FLEET_ID ${JSON.stringify(oneLine(fleet, 40))} must match ${FLEET_ID_RE.source}`);
  ctx.branch = fleet ? `spec/${fleet}/${slug}` : `spec/${slug}`;

  const top = await runGit(['rev-parse', '--show-toplevel'], { cwd: ctx.cwd, env: ctx.env });
  if (top.code !== 0 || !top.stdout.trim()) throw refuse('not_a_checkout', `${ctx.cwd} is not inside a git checkout`);
  ctx.top = top.stdout.trim();

  const read = readSpecFile(ctx.top, ctx.specPath);
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(read.bytes); } catch { throw refuse('invalid_spec_content', `${ctx.specPath} is not valid UTF-8`); }
  if (text.includes('\0')) throw refuse('invalid_spec_content', `${ctx.specPath} holds a NUL byte`);

  const { problems } = findForgedMarkers(text);
  if (problems.length > 0) {
    throw refuse(problems[0].token, `${ctx.specPath} cannot be landed:\n${problems.map((p) => `  - ${p.token}: ${p.detail}`).join('\n')}\nA line that starts with a trust marker is refused; the same text in backticks, mid-line or in a closed fence is fine.`);
  }
  const { text: landed, frontmatter } = activate(text);
  // origin first: a refusal's token is the first thing on stderr, before any gitleaks warning (Requirement 9)
  await checkOrigin(ctx);
  return landBlob(ctx, { blobBytes: Buffer.from(landed, 'utf8'), frontmatter, read });
}

/**
 * Steps 2 to 5 of a landing, shared by product specs and `--from`: the secret scan of the exact bytes, the base and the PR
 * from the API, the one commit on the default tip holding only the spec, the push with a lease, and the PR. `read` is the
 * working-tree draft a product landing may remove after its merge; `--from` passes null (the spec lives on its branch).
 */
async function landBlob(ctx, { blobBytes, frontmatter, read }) {
  const { err, slug } = ctx;
  await scanSecrets(ctx, blobBytes, slug);
  const { title, body } = prText({ slug, frontmatter });

  // --- 2. the base and the PR, from the API ---
  const { def, tip } = await defaultBranchTip(ctx);
  ctx.def = def;
  await fetchCommit(ctx, tip, `the tip of ${def}`);
  const blobSha = (await gitOk(ctx, ['hash-object', '--stdin', '--no-filters'], 'hashing the spec', { input: blobBytes })).trim();

  const prs = await listSpecPrs(ctx);
  const pr = adoptablePr(ctx, prs, def);

  // The spec already is what the default branch holds (the PR merged): finish up, never a second PR for the same bytes.
  const onDefault = await blobAt(ctx, tip, ctx.specPath);
  if (!pr) {
    if (onDefault && onDefault.mode === '100644' && onDefault.sha === blobSha) {
      const merged = await runTool(ctx.gh, ['pr', 'list', '-R', ctx.repo, '--state', 'merged', '--head', ctx.branch, '--limit', '1', '--json', 'number,url'], { cwd: ctx.top, env: ctx.toolEnv });
      let m = null;
      try { m = merged.code === 0 ? JSON.parse(merged.stdout)?.[0] : null; } catch { m = null; }
      if (read) await removeMergedDraft(ctx, read);
      const num = Number.isSafeInteger(m?.number) ? m.number : 'none';
      ctx.out.write(`landed ${ctx.branch} pr=${num} url=${typeof m?.url === 'string' ? oneLine(m.url, 300) : 'none'}\n`);
      return EXIT.LANDED;
    }
  }
  // A spec the default branch already holds as shipped, concluded or archived is never landed again, with or without an open PR
  // to adopt: the kept draft is stale once the implementation shipped it, and landing it would reopen the spec as active
  // (Architecture § 2 has no such move).
  if (onDefault) {
    const shipped = await gitOk(ctx, ['cat-file', 'blob', onDefault.sha], `reading ${ctx.specPath} on ${def}`);
    const status = parseSpecFrontmatter(shipped).frontmatter.status;
    if (!LANDABLE_STATUSES.includes(status)) {
      throw refuse('spec_already_shipped', `the spec on ${def} is ${JSON.stringify(oneLine(status, 40))}; a change to it is a new spec or an operator-approved edit, not a re-landing. The working-tree ${ctx.specPath} is a stale draft: delete it. Nothing was pushed.`);
    }
  }

  // The expected tip of the branch, for the lease: the PR's head as the API reports it, or (no open PR) the branch's own
  // head when it holds a commit of land-spec's shape (a push whose PR create failed), or nothing: the branch must be absent.
  let expected = '';
  let existing = null; // { sha, shape }
  if (pr) {
    if (typeof pr.headRefOid !== 'string' || !SHA_RE.test(pr.headRefOid)) throw failed('gh_failed', `PR #${pr.number} has no usable head commit`);
    expected = pr.headRefOid;
  } else {
    const br = await apiGet(ctx, `/repos/${ctx.repo}/branches/${ctx.branch}`);
    if (br.status === 200) {
      const sha = br.json?.commit?.sha;
      if (typeof sha !== 'string' || !SHA_RE.test(sha)) throw failed('gh_failed', `GET branches/${ctx.branch} gave no usable commit`);
      expected = sha;
    } else if (br.status !== 404) {
      throw failed('gh_failed', `GET /repos/${ctx.repo}/branches/${ctx.branch} gave HTTP ${br.status}`);
    }
  }
  if (expected) {
    await fetchCommit(ctx, expected, pr ? `the head of PR #${pr.number}` : `the head of ${ctx.branch}`);
    const shape = await commitShape(ctx, expected);
    const [parent] = shape.parents;
    const ancestor = shape.parents.length === 1 ? await runGit(['merge-base', '--is-ancestor', parent, tip], { cwd: ctx.top, env: ctx.env }) : null;
    if (!isOwnShape(shape, ctx.specPath) || ancestor?.code !== 0) {
      const detail = `${pr ? `the head of PR #${pr.number}` : `the existing branch ${ctx.branch}`} (${expected.slice(0, 12)}) is not a commit land-spec makes (one parent on ${def}, one changed path: ${ctx.specPath}, mode 100644). Nothing was pushed.`;
      throw foreign(pr ? 'spec_pr_foreign_commit' : 'spec_branch_foreign', detail);
    }
    existing = { sha: expected, shape };
  }

  // --- 3. the commit, by plumbing, in a private index ---
  let pushed = false;
  let headSha = expected;
  const same = existing && existing.shape.parents[0] === tip && existing.shape.entries[0].dst === blobSha;
  const message = `${title}\n\nLands ${ctx.specPath} as status: ${frontmatter.status === 'concluded' ? 'concluded' : 'active'}.`;
  if (same) {
    // Nothing to push, so the existing commit is the one merged: its message must be land-spec's own (a commit of the same tree
    // and parent can still carry `Closes #7`, which a merge commit or a rebase merge acts on).
    const msg = (await gitOk(ctx, ['log', '-1', '--format=%B', existing.sha], `reading the message of ${existing.sha}`)).trim();
    if (msg !== message) {
      throw foreign(pr ? 'spec_pr_foreign_commit' : 'spec_branch_foreign', `${pr ? `the head of PR #${pr.number}` : `the existing branch ${ctx.branch}`} (${existing.sha.slice(0, 12)}) holds this spec, but its message is not land-spec's. Nothing was pushed.`);
    }
  }
  if (!same) {
    const index = path.join(ctx.work, 'index');
    await gitOk(ctx, ['read-tree', `${tip}^{tree}`], 'reading the default branch tree into a private index', { index });
    const blob = (await gitOk(ctx, ['hash-object', '-w', '--stdin', '--no-filters'], 'writing the spec blob', { input: blobBytes })).trim();
    if (blob !== blobSha) throw failed('git_failed', 'the blob written is not the blob hashed');
    await gitOk(ctx, ['update-index', '--add', '--cacheinfo', `100644,${blob},${ctx.specPath}`], 'placing the spec in the private index', { index });
    const tree = (await gitOk(ctx, ['write-tree'], 'writing the tree', { index })).trim();
    const ident = await runGit(['var', 'GIT_AUTHOR_IDENT'], { cwd: ctx.top, env: ctx.env });
    const idEnv = ident.code === 0 ? {} : { GIT_AUTHOR_NAME: 'engsys land-spec', GIT_AUTHOR_EMAIL: 'land-spec@engsys.invalid', GIT_COMMITTER_NAME: 'engsys land-spec', GIT_COMMITTER_EMAIL: 'land-spec@engsys.invalid' };
    const commit = (await gitOk({ ...ctx, env: { ...ctx.env, ...idEnv } }, ['-c', 'commit.gpgsign=false', 'commit-tree', tree, '-p', tip, '-m', title, '-m', message.slice(title.length + 2)], 'writing the commit')).trim();
    if (!SHA_RE.test(commit)) throw failed('git_failed', 'commit-tree did not answer a commit');

    // The commit is checked before anything leaves this machine: one parent, the API's tip, one path, mode 100644.
    const shape = await commitShape(ctx, commit);
    if (shape.parents.length !== 1 || shape.parents[0] !== tip) throw failed('commit_shape', `the commit's parent is not ${tip}`);
    if (!isOwnShape(shape, ctx.specPath) || shape.entries[0].dst !== blobSha) throw failed('commit_shape', `the commit changes ${shape.entries.map((e) => e.path).join(', ') || 'nothing'}, not only ${ctx.specPath}`);

    // --- 4. the push: explicit refspec, lease on the expected tip, the operator's hooks included ---
    const ref = `refs/heads/${ctx.branch}`;
    const push = await runGit(['push', '--porcelain', `--force-with-lease=${ref}:${expected}`, 'origin', `${commit}:${ref}`], { cwd: ctx.top, env: ctx.env, timeout: 600000 });
    if (push.code !== 0) {
      if (/\[rejected\]/.test(push.stdout) || /stale info/.test(push.stderr)) {
        throw foreign('lease_failed', `${ctx.branch} moved since it was read (expected ${expected ? expected.slice(0, 12) : 'no such branch'}); the remote is unchanged. Re-run to adopt it, or look at what changed it.\n${oneLine(push.stderr, 400)}`);
      }
      throw failed('push_failed', `git push to ${ctx.branch} failed: ${oneLine(push.stderr, 600)}`);
    }
    if (push.stderr.trim()) err.write(push.stderr.endsWith('\n') ? push.stderr : `${push.stderr}\n`);
    pushed = true;
    headSha = commit;
  }
  ctx.out.write(pushed ? `pushed ${ctx.branch} (${headSha.slice(0, 12)}) on ${tip.slice(0, 12)} of ${def}\n` : `${ctx.branch} already holds this spec on the tip of ${def}; nothing to push\n`);

  // --- 5. the PR: the one that is open, or a new one ---
  let number;
  let url;
  if (pr) {
    number = pr.number;
    url = typeof pr.url === 'string' ? oneLine(pr.url, 300) : '';
    ctx.out.write(`updated PR #${number} (no second PR is opened)\n`);
  } else {
    const bodyFile = path.join(ctx.work, 'pr-body.md');
    fs.writeFileSync(bodyFile, body, { mode: 0o600 });
    const created = await runTool(ctx.gh, ['pr', 'create', '--repo', ctx.repo, '--base', def, '--head', ctx.branch, '--title', title, '--body-file', bodyFile], { cwd: ctx.top, env: ctx.toolEnv });
    if (created.code !== 0) {
      throw failed('pr_create_failed', `${ctx.branch} is pushed, but gh pr create failed: ${oneLine(created.stderr) || `exit ${created.code}`}. Re-run land-spec: it adopts the pushed branch and opens exactly one PR. The draft is kept.`);
    }
    const parsed = parsePrUrl(created.stdout, ctx.repo);
    if (!parsed) throw failed('pr_create_failed', `${ctx.branch} is pushed, but gh pr create printed no PR URL for ${ctx.repo}: ${oneLine(created.stdout, 200)}. Re-run land-spec.`);
    ({ number, url } = parsed);
    ctx.out.write(`opened PR #${number}\n`);
  }
  // The PR reported is on the commit pushed (or found): re-read its head, since the branch can move between the push and here.
  // GitHub updates a PR's head asynchronously after a push: while it still answers the head from before the push (or no answer),
  // ask again, a few times over about 8 s; any other head is a move, refused at once.
  let view;
  let viewed = null;
  for (let attempt = 0; ; attempt++) {
    view = await runTool(ctx.gh, ['pr', 'view', String(number), '-R', ctx.repo, '--json', 'headRefOid'], { cwd: ctx.top, env: ctx.toolEnv });
    try { viewed = view.code === 0 ? JSON.parse(view.stdout)?.headRefOid : null; } catch { viewed = null; }
    const lagging = typeof viewed !== 'string' || (pushed && viewed === expected);
    if (viewed === headSha || !lagging || attempt >= VIEW_RETRIES) break;
    await new Promise((resolve) => { setTimeout(resolve, VIEW_RETRY_MS); });
  }
  if (viewed !== headSha) {
    throw foreign('spec_pr_moved', `PR #${number}'s head is ${typeof viewed === 'string' ? oneLine(viewed, 64) : `unreadable (${oneLine(view.stderr, 200) || `exit ${view.code}`})`}, not ${headSha} that land-spec ${pushed ? 'pushed' : 'found'}; ${ctx.branch} moved. Look at what changed it before merging anything.`);
  }
  ctx.out.write(`${url}\n`);
  if (read) ctx.out.write(`kept ${ctx.specPath} in the working tree: revise it and re-run until the PR merges; after the merge you may re-run this same command to remove the draft (/implement-issue moves it aside on its own)\n`);
  ctx.out.write(`landed ${ctx.branch} pr=${number} url=${url}\n`);
  return EXIT.LANDED;
}


// ---------------------------------------------------------------------------------------------
// --from <branch>: conclude a spike or prototype in two commits (Architecture § 3, NA-IG-5)
// ---------------------------------------------------------------------------------------------

/** The outcomes each exploration tier concludes with. */
export const OUTCOMES_BY_TIER = Object.freeze({ X: Object.freeze(['go', 'no-go', 'inconclusive']), P: Object.freeze(['promoted', 'killed']) });

/**
 * Set `final_sha` and `concluded_on` in the frontmatter (replacing a line the session wrote, else after `outcome:`, else
 * before the closing `---`) and check the result: exactly the bytes of the conclusion commit. Refuses a status other than
 * concluded, an outcome that is not its tier's, duplicate keys, an invalid frontmatter and an Outcome section that is
 * empty or still the template text (isOutcomeFilled, the one definition contract-check uses too). → { text, frontmatter }.
 */
export function stampConclusion(text, { finalSha, concludedOn }) {
  const m = FRONTMATTER_RE.exec(text);
  if (!m) throw refuse('frontmatter_missing', 'the spec has no frontmatter (a --- block on the first line)');
  const before = parseSpecFrontmatter(text).frontmatter;
  if ((before[DUPLICATE_KEYS] ?? []).length) throw refuse('duplicate_frontmatter_key', `${before[DUPLICATE_KEYS].join(', ')} set more than once`);
  if (!['X', 'P'].includes(before.tier)) throw refuse('tier_not_exploration', `tier is ${JSON.stringify(oneLine(before.tier, 20))}; --from concludes a tier X or P spec`);
  if (before.status !== 'concluded') throw refuse('status_not_concluded', `status is ${JSON.stringify(oneLine(before.status, 40))}; set status: concluded and an outcome, fill ## Outcome, then re-run`);
  if (!OUTCOMES_BY_TIER[before.tier].includes(before.outcome)) throw refuse('outcome_invalid', `outcome is ${JSON.stringify(oneLine(before.outcome, 40))}; a tier ${before.tier} spec concludes ${OUTCOMES_BY_TIER[before.tier].join(', ')}`);
  if (!isOutcomeFilled(text)) throw refuse('outcome_empty', '## Outcome is empty or still the template text ("Not yet concluded."); fill it before concluding (NA-IG-5)');
  const eol = m[0].includes('\r\n') ? '\r\n' : '\n';
  const start = m[0].indexOf('\n') + 1;
  const lines = m[1].split(/\r?\n/);
  let anchor = lines.findIndex((l) => /^outcome\s*:/.test(l)); // a new key goes after outcome:, then after the key before it
  for (const [key, value] of [['final_sha', finalSha], ['concluded_on', concludedOn]]) {
    const at = lines.findIndex((l) => new RegExp(`^${key}\\s*:`).test(l));
    if (at !== -1) { lines[at] = `${key}: ${value}`; anchor = at; continue; }
    anchor = anchor === -1 ? lines.length : anchor + 1;
    lines.splice(anchor, 0, `${key}: ${value}`);
  }
  const out = text.slice(0, start) + lines.join(eol) + text.slice(start + m[1].length);
  const { frontmatter } = parseSpecFrontmatter(out);
  if (frontmatter.final_sha !== finalSha || frontmatter.concluded_on !== concludedOn) throw refuse('frontmatter_invalid', 'the stamped keys do not read back');
  const v = validateSpecFrontmatter(frontmatter);
  if (!v.ok) throw refuse('frontmatter_invalid', `the frontmatter is invalid:\n${v.errors.map((e) => `  - ${e}`).join('\n')}`);
  return { text: out, frontmatter };
}

/** The one outcome per tier that `--discard-uncommitted` concludes with: it is `/promote <slug> kill`'s (Product § 7). */
export const DISCARD_OUTCOMES = Object.freeze({ X: 'inconclusive', P: 'killed' });
/** The line that heads the list of discarded paths in `## Outcome` (Architecture § 3, step 1). */
export const DISCARD_HEADING = 'Discarded uncommitted work:';
const MAX_DISCARD_ITEMS = 100;
const MAX_DISCARD_ITEM = 300;

/** One discarded path as a list item: JSON-quoted (control characters escaped) and inert as Markdown and HTML. */
export function discardItem(p) {
  let q = JSON.stringify(String(p)).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  const cps = Array.from(q);
  if (cps.length > MAX_DISCARD_ITEM) q = `${cps.slice(0, MAX_DISCARD_ITEM - 1).join('')}…`;
  return `- ${q.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/([`[\]|*_~])/g, '\\$1')}`;
}

/**
 * The `## Outcome` section of `lines`: its heading is the first `## Outcome` outside a fence or a multi-line comment (the
 * one isOutcomeFilled reads), and it ends at the next level-2 heading that is outside a fence or comment too. → { start,
 * end, outside } (outside[k]: line start+1+k is neither in a fence nor in a comment). Refuses a section with no heading,
 * or one that ends inside an open fence or comment (a list appended there would be code or hidden).
 */
function outcomeSection(lines) {
  let fence = null;
  let comment = false;
  let start = -1;
  for (let i = 0; i < lines.length && start === -1; i++) {
    const l = lines[i];
    const f = FENCE_RE.exec(l);
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && !f[2].trim()) fence = null;
    } else if (comment) {
      if (l.includes('-->')) comment = false;
    } else if (f && !(f[1][0] === '`' && f[2].includes('`'))) {
      fence = f[1];
    } else if (/^##[ \t]+Outcome[ \t]*$/.test(l)) {
      start = i;
    } else if (/^ {0,3}<!--/.test(l)) {
      comment = !l.slice(l.indexOf('<!--') + 4).includes('-->');
    }
  }
  if (start === -1) throw refuse('outcome_empty', 'the spec has no ## Outcome section to list the discarded work in');
  fence = null;
  comment = false;
  let end = lines.length;
  const outside = [];
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    const f = FENCE_RE.exec(l);
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && !f[2].trim()) fence = null;
      outside.push(false);
    } else if (comment) {
      if (l.includes('-->')) comment = false;
      outside.push(false);
    } else if (f && !(f[1][0] === '`' && f[2].includes('`'))) {
      fence = f[1];
      outside.push(false);
    } else if (/^##(?!#)[ \t]/.test(l)) {
      end = i;
      break;
    } else if (/^ {0,3}<!--/.test(l)) {
      comment = !l.slice(l.indexOf('<!--') + 4).includes('-->');
      outside.push(!comment);
    } else {
      outside.push(true);
    }
  }
  if (fence || comment) throw refuse('outcome_open_block', `## Outcome ends inside an open ${fence ? 'code fence' : 'HTML comment'}; close it, then re-run (the list of discarded work goes after it)`);
  return { start, end, outside };
}

/**
 * `text` with `paths` listed at the end of its `## Outcome` section (outcomeSection) under DISCARD_HEADING. A list an
 * earlier run wrote there is replaced, so a re-run writes the same bytes. Every other byte is kept.
 */
export function withDiscardList(text, paths) {
  const unique = [...new Set(paths)].sort();
  const items = unique.slice(0, MAX_DISCARD_ITEMS).map(discardItem);
  if (unique.length > MAX_DISCARD_ITEMS) items.push(`- and ${unique.length - MAX_DISCARD_ITEMS} more`);
  return withDiscardItems(text, items);
}

/**
 * The item lines of the list under DISCARD_HEADING in `text`'s Outcome, byte for byte (the "and N more" line and cut
 * items included), or [] when there is none. A re-run copies these from the tip, so it never rewrites the record.
 */
export function discardBlockOf(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  let sec;
  try { sec = outcomeSection(lines); } catch { return []; }
  const section = lines.slice(sec.start + 1, sec.end);
  const at = section.findIndex((l, k) => sec.outside[k] && l === DISCARD_HEADING);
  if (at === -1) return [];
  let k = at + 1;
  if (section[k] === '') k++;
  const items = [];
  while (k < section.length && section[k].startsWith('- ')) items.push(section[k++]);
  return items;
}

/** `text` with `items` (list lines) under DISCARD_HEADING at the end of its Outcome, replacing an earlier list. */
function withDiscardItems(text, items) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const { start, end, outside } = outcomeSection(lines);
  let section = lines.slice(start + 1, end);
  const at = section.findIndex((l, k) => outside[k] && l === DISCARD_HEADING);
  if (at !== -1) {
    // The block this function writes: a blank line, the heading, a blank line, the items.
    const begin = at > 0 && section[at - 1] === '' ? at - 1 : at;
    let stop = at + 1;
    if (section[stop] === '') stop++;
    while (stop < section.length && section[stop].startsWith('- ')) stop++;
    section = [...section.slice(0, begin), ...section.slice(stop)];
  }
  let tail = section.length;
  while (tail > 0 && section[tail - 1].trim() === '') tail--;
  const trailing = section.slice(tail);
  const block = items.length ? ['', DISCARD_HEADING, '', ...items] : [];
  const out = [...lines.slice(0, start + 1), ...section.slice(0, tail), ...block, ...(trailing.length ? trailing : (end < lines.length ? [''] : [])), ...lines.slice(end)];
  return out.join(eol);
}

/**
 * The paths a conclusion's Outcome lists under DISCARD_HEADING, decoded from discardItem's form. An item that does not
 * decode (cut at MAX_DISCARD_ITEM, or the "and N more" line) is left out, so its path counts as unlisted.
 */
export function parseDiscardList(text) {
  const out = [];
  for (const l of discardBlockOf(text)) {
    const raw = l.slice(2).replace(/\\([`[\]|*_~])/g, '$1').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    try {
      const p = JSON.parse(raw);
      if (typeof p === 'string' && discardItem(p) === l) out.push(p);
    } catch { /* the "and N more" line, or an item cut at MAX_DISCARD_ITEM */ }
  }
  return out;
}

/** The worktree checked out on refs/heads/<branch> (git worktree list --porcelain -z), or null. */
async function worktreeOn(ctx, branch) {
  const r = await runGit(['worktree', 'list', '--porcelain', '-z'], { cwd: ctx.top, env: ctx.env });
  if (r.code !== 0) return null;
  let wt = null;
  for (const field of r.stdout.split('\0')) {
    if (field.startsWith('worktree ')) wt = field.slice('worktree '.length);
    else if (field === `branch refs/heads/${branch}` && wt) return wt;
  }
  return null;
}

/** The paths `git status` reports in `wt` (untracked included, ignored not): [{ xy, path }]. */
async function worktreeStatus(ctx, wt) {
  const r = await runGit(['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all'], { cwd: wt, env: ctx.env });
  if (r.code !== 0) throw failed('git_failed', `git status in ${wt}: ${oneLine(r.stderr)}`);
  return r.stdout.split('\0').filter(Boolean).map((e) => ({ xy: e.slice(0, 2), path: e.slice(3) }));
}

/**
 * The first commit after the merge base with the default tip, on the branch's first-parent line, and the paths it
 * changes against its own first parent (NA-IG-1: it must be the spec-first commit, changing only the spec). Diffing
 * against the current merge base instead would count a later merge of the default branch against it. A root commit (a
 * spec committed on an orphan branch, with the default branch merged in later) is diffed against the empty tree, so the
 * check reports pass or FAIL and never throws. → { sha, paths }.
 */
async function firstCommitAfterBase(ctx, defTip, tip) {
  const mb = await runGit(['merge-base', defTip, tip], { cwd: ctx.top, env: ctx.env });
  const base = mb.stdout.trim();
  if (mb.code !== 0 || !SHA_RE.test(base)) return null;
  const list = await gitOk(ctx, ['rev-list', '--reverse', '--first-parent', `${base}..${tip}`], 'listing the branch commits');
  const first = list.split('\n').map((x) => x.trim()).find(Boolean);
  if (!first) return null;
  const parents = (await gitOk(ctx, ['rev-list', '--parents', '-n', '1', first], `reading the parents of ${first.slice(0, 12)}`)).trim().split(' ').slice(1);
  const against = parents.length ? [`${first}^1`, first] : ['--root', first];
  const names = await gitOk(ctx, ['diff-tree', '-r', '--no-renames', '--no-commit-id', '--name-only', '-z', ...against], `listing the paths ${first.slice(0, 12)} changes`);
  return { sha: first, paths: names.split('\0').filter(Boolean) };
}

/** Write `bytes` to `abs` through a temporary file with a random name in the same directory, then rename it over. */
async function writeSpecAtomically(abs, bytes) {
  const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.${randomBytes(8).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o644 });
  try {
    fs.renameSync(tmp, abs);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * Is `remote` a conclusion commit land-spec made on `local`: one parent (`local`), only the spec changed, and the spec it
 * holds reads concluded with final_sha = `local`? Fetched by SHA first. Anything unreadable is no.
 */
async function isPushedConclusion(ctx, remote, local) {
  try {
    await fetchCommit(ctx, remote, 'the conclusion commit on origin');
    const shape = await commitShape(ctx, remote);
    if (!isOwnShape(shape, ctx.specPath) || shape.parents[0] !== local) return false;
    const blob = await blobAt(ctx, remote, ctx.specPath);
    const fm = parseSpecFrontmatter(await gitOk(ctx, ['cat-file', 'blob', blob.sha], 'reading the concluded spec')).frontmatter;
    return fm.status === 'concluded' && fm.final_sha === local;
  } catch {
    return false;
  }
}

/**
 * Discard exactly the paths the pushed Outcome lists (`listed`), each by a literal pathspec (runGit sets
 * GIT_LITERAL_PATHSPECS): a path the tip holds is restored from it (`git restore --source=HEAD --staged --worktree`),
 * any other is unstaged and removed (`git rm --cached`, `git clean -f`). Ignored files are never touched. Runs only after
 * the conclusion commit that lists the paths is on origin. A path the list does not name (written after the list, past
 * its 100 items, or cut at MAX_DISCARD_ITEM) is kept and named in a warning.
 */
async function discardWorktree(ctx, wt, branch, listed) {
  const head = await runGit(['symbolic-ref', '-q', 'HEAD'], { cwd: wt, env: ctx.env });
  if (head.stdout.trim() !== `refs/heads/${branch}`) throw failed('worktree_moved', `${wt} is no longer on ${branch}; nothing was discarded`);
  const dirty = [...new Set((await worktreeStatus(ctx, wt)).map((e) => e.path))];
  const todo = dirty.filter((p) => listed.has(p));
  const kept = dirty.filter((p) => !listed.has(p));
  const g = { ...ctx, top: wt };
  if (todo.length) {
    const inHead = new Set((await gitOk(g, ['ls-tree', '-r', '-z', '--name-only', 'HEAD', '--', ...todo], 'listing the listed paths the tip holds')).split('\0').filter(Boolean));
    const tracked = todo.filter((p) => inHead.has(p));
    const other = todo.filter((p) => !inHead.has(p));
    if (other.length) {
      // Unstage only what the index holds under exactly that name: `git rm --cached` refuses a path the index holds as
      // a directory (a tracked directory replaced by a file).
      const inIndex = new Set((await gitOk(g, ['ls-files', '-z', '--', ...other], 'listing the listed new paths the index holds')).split('\0').filter(Boolean));
      const staged = other.filter((p) => inIndex.has(p));
      if (staged.length) await gitOk(g, ['rm', '-q', '--cached', '--', ...staged], `unstaging the listed new paths in ${wt}`);
      await gitOk(g, ['clean', '-f', '-q', '--', ...other], `removing the listed untracked paths in ${wt}`);
    }
    // A directory standing where the tip has a file: `git restore` would remove the whole subtree, ignored and unlisted
    // files included. It is restored only once the listed paths under it are gone and it is empty (rmdir); otherwise it
    // is kept and named below.
    const restore = tracked.filter((p) => {
      let st;
      try { st = fs.lstatSync(path.join(wt, p)); } catch { return true; }
      if (!st.isDirectory()) return true;
      try { fs.rmdirSync(path.join(wt, p)); return true; } catch { return false; }
    });
    if (restore.length) await gitOk(g, ['restore', '--source=HEAD', '--staged', '--worktree', '--', ...restore], `restoring the listed paths in ${wt}`);
  }
  const left = new Set((await worktreeStatus(ctx, wt)).map((e) => e.path));
  const stuck = todo.filter((p) => left.has(p));
  ctx.out.write(`discarded ${todo.length - stuck.length} uncommitted path(s) in ${wt}\n`);
  if (kept.length) ctx.err.write(`warning: not discarded (not in the Outcome list): ${kept.slice(0, 10).map((p) => JSON.stringify(oneLine(p, 120))).join(', ')}${kept.length > 10 ? `, and ${kept.length - 10} more` : ''} in ${wt}. They keep their work; remove them by hand once nothing in them is needed.\n`);
  if (stuck.length) ctx.err.write(`warning: still in ${wt} after the discard: ${stuck.slice(0, 10).map((p) => JSON.stringify(oneLine(p, 120))).join(', ')}\n`);
}

async function concludeFrom(ctx, argvPath, from, { discard = false } = {}) {
  // --- 1. local validation: nothing below touches the network, a ref or gh until all of it passes ---
  if (typeof from !== 'string' || from.startsWith('-') || !BRANCH_RE.test(from)) {
    throw refuse('invalid_branch', `--from ${JSON.stringify(oneLine(from, 120))} must match ${BRANCH_RE.source}`);
  }
  const slug = slugOfSpecPath(argvPath);
  if (!slug) throw refuse('invalid_spec_path', `${JSON.stringify(oneLine(argvPath, 120))} must be docs/specs/<slug>.md`);
  if (from.split('/').at(-1) !== slug) throw refuse('branch_mismatch', `--from ${from} does not end in the slug ${slug} of ${argvPath}`);
  ctx.slug = slug;
  ctx.specPath = `docs/specs/${slug}.md`;
  const fleet = (ctx.env.FLEET_ID ?? '').trim();
  if (fleet && !FLEET_ID_RE.test(fleet)) throw refuse('invalid_fleet_id', `FLEET_ID ${JSON.stringify(oneLine(fleet, 40))} must match ${FLEET_ID_RE.source}`);
  ctx.branch = fleet ? `spec/${fleet}/${slug}` : `spec/${slug}`;

  const top = await runGit(['rev-parse', '--show-toplevel'], { cwd: ctx.cwd, env: ctx.env });
  if (top.code !== 0 || !top.stdout.trim()) throw refuse('not_a_checkout', `${ctx.cwd} is not inside a git checkout`);
  ctx.top = top.stdout.trim();
  const fmt = await runGit(['check-ref-format', '--branch', from], { cwd: ctx.top, env: ctx.env });
  if (fmt.code !== 0) throw refuse('invalid_branch', `${from} is not a valid branch name (git check-ref-format --branch)`);
  const wt = await worktreeOn(ctx, from);
  if (!wt) throw refuse('no_worktree', `no worktree is checked out on ${from}; run land-spec --from where its worktree is (resume it with explore-start.mjs --resume ${slug})`);

  const read = readSpecFile(wt, ctx.specPath);
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(read.bytes); } catch { throw refuse('invalid_spec_content', `${ctx.specPath} is not valid UTF-8`); }
  if (text.includes('\0')) throw refuse('invalid_spec_content', `${ctx.specPath} holds a NUL byte`);
  const fm = parseSpecFrontmatter(text).frontmatter;
  if (fm.branch !== from) throw refuse('branch_mismatch', `${ctx.specPath} names branch: ${JSON.stringify(oneLine(fm.branch, 120))}, not ${from}`);
  const prefix = from.split('/')[0];
  if ((prefix === 'spike' ? 'X' : 'P') !== fm.tier) throw refuse('branch_mismatch', `a ${prefix}/ branch holds a tier ${prefix === 'spike' ? 'X' : 'P'} spec, not tier ${JSON.stringify(oneLine(fm.tier, 8))}`);
  if (discard) {
    // Only /promote <slug> kill discards, and only in a linked worktree: never in the operator's main checkout.
    if (fm.outcome !== DISCARD_OUTCOMES[fm.tier]) {
      throw refuse('discard_not_kill', `--discard-uncommitted is /promote <slug> kill's: a tier ${fm.tier} spec concludes outcome: ${DISCARD_OUTCOMES[fm.tier]} with it, not ${JSON.stringify(oneLine(fm.outcome, 40))}`);
    }
    const gitDir = await gitOk({ ...ctx, top: wt }, ['rev-parse', '--absolute-git-dir'], `reading the git directory of ${wt}`);
    const common = await gitOk({ ...ctx, top: wt }, ['rev-parse', '--git-common-dir'], `reading the common git directory of ${wt}`);
    const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
    if (real(gitDir.trim()) === real(path.resolve(wt, common.trim()))) {
      throw refuse('discard_main_checkout', `${wt} is the repository's main checkout, not a contained worktree; nothing is discarded there`);
    }
  }

  // The worktree: clean apart from the spec; the local tip on origin.
  const dirty = (await worktreeStatus(ctx, wt)).filter((e) => !(e.path === ctx.specPath && /^[ M][ M]$/.test(e.xy)));
  if (discard) {
    // The check reads the Outcome without any list in it (one the session wrote is replaced below), so a list can
    // never be what fills an empty Outcome (NA-IG-5).
    let bare = text;
    try { bare = withDiscardItems(text, []); } catch { /* no readable Outcome: isOutcomeFilled refuses it */ }
    if (!isOutcomeFilled(bare)) throw refuse('outcome_empty', '## Outcome is empty or still the template text ("Not yet concluded."); fill it before concluding (NA-IG-5)');
  } else if (dirty.length) throw refuse('worktree_dirty', `${wt} has changes besides ${ctx.specPath}: ${dirty.slice(0, 10).map((e) => JSON.stringify(oneLine(`${e.xy} ${e.path}`, 120))).join(', ')}. Run a checkpoint first (explore-checkpoint.mjs ${slug}).`);
  const localR = await runGit(['rev-parse', '--verify', '--quiet', `refs/heads/${from}^{commit}`], { cwd: ctx.top, env: ctx.env });
  let local = localR.stdout.trim();
  if (localR.code !== 0 || !SHA_RE.test(local)) throw failed('git_failed', `reading the tip of ${from}`);
  const ls = await runGit(['ls-remote', '--heads', 'origin', `refs/heads/${from}`], { cwd: ctx.top, env: ctx.env });
  if (ls.code !== 0) throw failed('ls_remote_failed', `git ls-remote origin: ${oneLine(ls.stderr)}`);
  const remote = (ls.stdout.split('\n').find((l) => l.endsWith(`\trefs/heads/${from}`)) ?? '').split('\t')[0];
  if (remote !== local && SHA_RE.test(remote) && await isPushedConclusion(ctx, remote, local)) {
    // A run that pushed the conclusion commit and stopped before moving the local branch: catch the branch up (CAS).
    await gitOk(ctx, ['update-ref', `refs/heads/${from}`, remote, local], `moving ${from} to the pushed conclusion commit`);
    ctx.out.write(`moved ${from} to the conclusion commit already on origin (${remote.slice(0, 12)})\n`);
    local = remote;
  }
  if (remote !== local) throw refuse('branch_not_pushed', `origin/${from} is ${remote ? remote.slice(0, 12) : 'absent'}, the local tip is ${local.slice(0, 12)}; run a checkpoint so they match, then re-run`);

  // Already concluded (a re-run after the conclusion commit was pushed): the tip is spec-only on its final_sha.
  const atTip = await blobAt(ctx, local, ctx.specPath);
  const tipText = atTip ? await gitOk(ctx, ['cat-file', 'blob', atTip.sha], `reading ${ctx.specPath} at ${local.slice(0, 12)}`) : '';
  const tipFm = parseSpecFrontmatter(tipText).frontmatter;
  if (discard) {
    // A pushed conclusion's list is the record: a re-run reads it from the tip and never rebuilds it from a dirty set
    // that may have changed since (that would differ from the tip and refuse already_concluded). A first run lists what
    // is dirty now. Only listed paths are ever discarded (discardWorktree).
    if (tipFm.status === 'concluded') {
      const items = discardBlockOf(tipText);
      if (items.length) text = withDiscardItems(text, items);
    } else if (dirty.length) {
      text = withDiscardList(text, dirty.map((e) => e.path));
    }
    // Only what the written Outcome names, decoded back from it, is ever discarded: an overflow or a cut item is kept.
    ctx.discardListed = new Set(parseDiscardList(text));
  }
  let stamped;
  let frontmatter;
  let finalSha;
  let conclusion;
  if (tipFm.status === 'concluded') {
    // The tip is a conclusion commit: never conclude again (a second one would record the first as final_sha). The working
    // file is the tip's bytes, or the same edit before stamping (a run that stopped between the push and the file rewrite).
    const shape = await commitShape(ctx, local);
    if (!isOwnShape(shape, ctx.specPath) || shape.parents[0] !== tipFm.final_sha) {
      throw refuse('not_a_conclusion', `${from} reads concluded at ${local.slice(0, 12)}, but that commit is not a spec-only commit on its final_sha`);
    }
    ({ text: stamped, frontmatter } = stampConclusion(tipText, { finalSha: tipFm.final_sha, concludedOn: tipFm.concluded_on }));
    if (stamped !== tipText) throw refuse('not_a_conclusion', `${ctx.specPath} at ${local.slice(0, 12)} does not read back as stamped`);
    let sameEdit = text === tipText;
    if (!sameEdit) {
      try { sameEdit = stampConclusion(text, { finalSha: tipFm.final_sha, concludedOn: tipFm.concluded_on }).text === tipText; } catch { sameEdit = false; }
    }
    if (!sameEdit) throw refuse('already_concluded', `${from} is already concluded at ${local.slice(0, 12)}, and the working ${ctx.specPath} differs from it; a concluded spec is not concluded twice. Restore the file (it must read as the tip's) and re-run to land it.`);
    if (text !== tipText) {
      await writeSpecAtomically(path.join(wt, ctx.specPath), Buffer.from(tipText, 'utf8'));
      await gitOk({ ...ctx, top: wt }, ['reset', '-q'], 'resetting the worktree index to the conclusion commit');
    }
    finalSha = tipFm.final_sha;
    conclusion = local;
    ctx.out.write(`${from} is already concluded at ${local.slice(0, 12)} (final_sha ${finalSha.slice(0, 12)}); landing its spec\n`);
  } else {
    finalSha = local;
    ({ text: stamped, frontmatter } = stampConclusion(text, { finalSha, concludedOn: new Date().toISOString().slice(0, 10) }));
  }
  const { problems } = findForgedMarkers(stamped);
  if (problems.length > 0) {
    throw refuse(problems[0].token, `${ctx.specPath} cannot be landed:\n${problems.map((p) => `  - ${p.token}: ${p.detail}`).join('\n')}\nA line that starts with a trust marker is refused; the same text in backticks, mid-line or in a closed fence is fine.`);
  }
  const bytes = Buffer.from(stamped, 'utf8');
  await checkOrigin(ctx);

  if (!conclusion) {
    // --- 2. the conclusion commit, by plumbing: the tip's tree with only the spec changed, parent = final_sha ---
    await scanSecrets(ctx, bytes, slug);
    const index = path.join(ctx.work, 'conclusion-index');
    await gitOk(ctx, ['read-tree', `${local}^{tree}`], 'reading the branch tree into a private index', { index });
    const blob = (await gitOk(ctx, ['hash-object', '-w', '--stdin', '--no-filters'], 'writing the spec blob', { input: bytes })).trim();
    await gitOk(ctx, ['update-index', '--add', '--cacheinfo', `100644,${blob},${ctx.specPath}`], 'placing the spec in the private index', { index });
    const tree = (await gitOk(ctx, ['write-tree'], 'writing the tree', { index })).trim();
    const ident = await runGit(['var', 'GIT_AUTHOR_IDENT'], { cwd: ctx.top, env: ctx.env });
    const idEnv = ident.code === 0 ? {} : { GIT_AUTHOR_NAME: 'engsys land-spec', GIT_AUTHOR_EMAIL: 'land-spec@engsys.invalid', GIT_COMMITTER_NAME: 'engsys land-spec', GIT_COMMITTER_EMAIL: 'land-spec@engsys.invalid' };
    const msg = `${prefix}(${slug}): conclude, outcome ${frontmatter.outcome}`;
    conclusion = (await gitOk({ ...ctx, env: { ...ctx.env, ...idEnv } }, ['-c', 'commit.gpgsign=false', 'commit-tree', tree, '-p', local, '-m', msg], 'writing the conclusion commit')).trim();
    const shape = await commitShape(ctx, conclusion);
    if (!isOwnShape(shape, ctx.specPath) || shape.parents[0] !== local || shape.entries[0].dst !== blob) {
      throw failed('commit_shape', `the conclusion commit is not one spec-only commit on ${local.slice(0, 12)}`);
    }
    // --- 3. push it with a lease on the tip that was read, the project's pre-push hook included ---
    const ref = `refs/heads/${from}`;
    const push = await runGit(['push', '--porcelain', `--force-with-lease=${ref}:${local}`, 'origin', `${conclusion}:${ref}`], { cwd: wt, env: ctx.env, timeout: 600000 });
    if (push.code !== 0) {
      if (/\[rejected\]/.test(push.stdout) || /stale info/.test(push.stderr)) throw foreign('lease_failed', `${from} moved on origin since it was read; nothing was pushed and the worktree is unchanged`);
      throw failed('push_failed', `git push of the conclusion commit to ${from} failed: ${oneLine(push.stderr, 600)}. Nothing changed locally; re-run once the push can succeed.`);
    }
    // The local branch and the worktree follow: the ref moves by compare-and-swap, the index to the new tip, the file to the stamped bytes.
    await gitOk(ctx, ['update-ref', `refs/heads/${from}`, conclusion, local], `moving ${from} to the conclusion commit`);
    await gitOk({ ...ctx, top: wt }, ['reset', '-q'], 'resetting the worktree index to the conclusion commit');
    await writeSpecAtomically(path.join(wt, ctx.specPath), bytes);
    ctx.out.write(`concluded ${from}: conclusion commit ${conclusion.slice(0, 12)} on final_sha ${finalSha.slice(0, 12)}, pushed\n`);
  }

  // --- 1b. --discard-uncommitted: only now, with the conclusion (and its list of the paths) on origin ---
  if (discard) await discardWorktree(ctx, wt, from, ctx.discardListed);

  // --- 5 (reported before the PR, so `landed` stays the last line): the first commit after the merge base ---
  const { tip: defTip } = await defaultBranchTip(ctx);
  await fetchCommit(ctx, defTip, 'the tip of the default branch');
  const first = await firstCommitAfterBase(ctx, defTip, conclusion);
  const pass = first && first.paths.length === 1 && first.paths[0] === ctx.specPath;
  ctx.out.write(pass
    ? `first-commit check: pass (${first.sha.slice(0, 12)} changes only ${ctx.specPath})\n`
    : `first-commit check: FAIL (${first ? `${first.sha.slice(0, 12)} changes ${first.paths.map((p) => JSON.stringify(oneLine(p, 120))).join(', ')}` : 'no commit after the merge base'}; NA-IG-1 wants the spec, and only the spec, first)\n`);
  ctx.out.write(`final_sha=${finalSha} conclusion=${conclusion} first_commit_check=${pass ? 'pass' : 'fail'}\n`);

  // --- 4. the spec/<slug> commit from the same blob, and the PR ---
  return landBlob(ctx, { blobBytes: bytes, frontmatter, read: null });
}

// ---------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------

export async function main(argv, { out = process.stdout, err = process.stderr, env = process.env, cwd = process.cwd() } = {}) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, strict: true, options: { repo: { type: 'string' }, from: { type: 'string' }, 'discard-uncommitted': { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
  } catch (e) {
    err.write(`usage: ${oneLine(e.message)}\n${USAGE}`);
    return EXIT.REFUSED;
  }
  const { values, positionals } = parsed;
  if (values.help) { out.write(USAGE); return EXIT.LANDED; }
  if (positionals.length !== 1) { err.write(`usage: exactly one spec path is required\n${USAGE}`); return EXIT.REFUSED; }
  if (values.repo === undefined || values.repo === '') { err.write(`repo_required: --repo owner/name is required; the repository is never inferred from the clone\n${USAGE}`); return EXIT.REFUSED; }
  if (!REPO_RE.test(values.repo) || /\/\.\.?$/.test(values.repo)) { err.write(`invalid_repo: --repo must be owner/name, got ${JSON.stringify(oneLine(values.repo, 120))}\n`); return EXIT.REFUSED; }
  const discard = values['discard-uncommitted'] === true;
  if (discard && values.from === undefined) { err.write(`discard_needs_from: --discard-uncommitted concludes a spike or prototype; it needs --from <spike|proto>/<slug>\n${USAGE}`); return EXIT.REFUSED; }

  const ghBin = resolveGh(env);
  const tEnv = toolEnv(env);
  const ctx = {
    repo: values.repo, env, cwd, out, err, gh: ghBin, toolEnv: tEnv,
    api: ghApiClient({ gh: ghRunner({ bin: ghBin, env: tEnv }) }),
    work: fs.mkdtempSync(path.join(os.tmpdir(), 'land-spec-')),
  };
  try {
    fs.chmodSync(ctx.work, 0o700);
    return values.from !== undefined ? await concludeFrom(ctx, positionals[0], values.from, { discard }) : await land(ctx, positionals[0]);
  } catch (e) {
    if (e instanceof LandError) {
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
