#!/usr/bin/env node
// security-verdict.mjs — signed `nyx-review` verdicts (engsys#197, option B).
//
// WHAT IT IS. A security-lane session posts its `nyx-review` verdict with an HMAC-SHA256 over the repo,
// PR number, head SHA, verdict, a timestamp, a nonce and a hash of the review text. Merge-monster
// (mm-preflight.sh --security-verdict) recomputes the MAC and accepts a verdict only when it verifies
// against the CURRENT head SHA. The key lives in a fleet-owned file (mode 0600); the launcher hands
// only the PATH of that file to security-lane sessions (ENGSYS_SECURITY_VERDICT_KEY_FILE), never to
// interactive roles, so a verdict posted from an interactive session carries no valid MAC.
//
// WHAT IT IS NOT. Defence in depth, NOT a security boundary. The key file is readable by any process
// running as the same OS user, so an attended session with a shell can read it and forge a MAC. It stops
// accidental and naive forgery (an interactive or unverified-config session posting a verdict by
// habit, a copied verdict replayed on a new head SHA, a tampered review body), not a hostile session
// on the same account. The boundary is a separate GitHub identity for the security lane (option A,
// tracked in engsys#197's follow-up). docs/fleet-guide.md and the merge-monster skill say the same.
//
// THE AUTHOR CHECK (engsys#220, option A). When the merge config names the security lane's own GitHub App
// (ready_requirements.security_verdict_app), verify also takes `--app-slug` (and `--app-id`), and a `nyx-review`
// claim counts only when GitHub reports its author as that App's bot: the REST comment's `user.login` is
// `<slug>[bot]`, `user.type` is `Bot` and `performed_via_github_app` names the same App. Those fields come from the
// API, never from the comment text. A verdict posted with the shared fleet App token fails that check whatever its
// MAC, so the HMAC above becomes the second layer and the App's private key the boundary. The comments must then be
// the REST shape (GET /repos/{o}/{r}/issues/{n}/comments); gh's GraphQL `comments` carry no App and all fail it.
//
// EDITED COMMENTS (engsys#220 review). GitHub keeps `user` and `performed_via_github_app` as the ORIGINAL poster
// after an edit, and anyone with write access to the repo (the fleet App included) can edit a comment. So an author
// check alone would accept the security bot's FINDINGS rewritten into a PASS by a session holding the HMAC key. With
// an App configured, each comment must also carry `edited`, a boolean the caller reads from GraphQL (`lastEditedAt`
// set, or `includesCreatedEdit`), and a claim from the security bot that was ever edited, or whose `edited` is
// anything but `false`, fails the whole gate (verdict_comment_edited, verdict_edit_state_unknown) whatever else is
// there: dropping only that comment would let an edit erase a later FINDINGS and revive an earlier PASS. An operator
// clears it by deleting the edited comment; a fresh verdict then decides. Deletion itself is not detected: a deleted
// FINDINGS no longer blocks (docs/fleet-guide.md § 6.1).
//
// Comment layout (the first marker keeps the existing `nyx-review` convention):
//   <!-- nyx-review -->
//   NYX-VERDICT: PASS | FINDINGS
//   <!-- nyx-verdict-sig v1 sha=<40 hex> verdict=<PASS|FINDINGS> ts=<unix seconds> nonce=<16 hex> body=<64 hex> mac=<64 hex> -->
//   <review text>
//
// Usage:
//   security-verdict.mjs keygen --key-file PATH           create PATH (0600, never overwrites)
//   security-verdict.mjs post --repo O/N --pr N --sha SHA --verdict PASS|FINDINGS --body-file F|-
//                                                         (needs ENGSYS_SECURITY_VERDICT_KEY_FILE; `-` reads the review
//                                                         text on stdin: how the baton guard hands it over, engsys#231;
//                                                         with ENGSYS_SECURITY_APP_ENV_FILE set, gh posts as the
//                                                         security App, engsys#220)
//   security-verdict.mjs verify --repo O/N --pr N --sha SHA --key-file PATH [--require] [--max-age-hours H]
//                               [--app-slug SLUG [--app-id N]]
//                                                         (comments as JSON on stdin: gh's `comments` array, or the REST
//                                                         comments when --app-slug is given)
// verify prints one JSON object. Exit: 0 ok (or nothing to check) | 1 not verified | 4 verified FINDINGS |
// 2 usage | 3 error (unreadable key, gh failure): never act on 3.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { isMainEntry } from './is-main.mjs';

export const MARKER = '<!-- nyx-review -->';
export const VERDICTS = ['PASS', 'FINDINGS'];
const DOMAIN = 'engsys-nyx-verdict-v1';
const MIN_KEY_BYTES = 32;
const DEFAULT_MAX_AGE_SEC = 7 * 24 * 3600;
const FUTURE_SKEW_SEC = 300;

const SIG_RE =
  /^<!-- nyx-verdict-sig v1 sha=([0-9a-f]{40}) verdict=(PASS|FINDINGS) ts=(\d{1,12}) nonce=([0-9a-f]{16}) body=([0-9a-f]{64}) mac=([0-9a-f]{64}) -->$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
// A GitHub App slug as it appears in `<slug>[bot]`: letters, digits and inner hyphens, given without `[bot]`.
export const APP_SLUG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,98}[A-Za-z0-9])?$/;

/** Create the key file: 32 random bytes as hex, mode 0600, exclusive create. Never overwrites. */
export function generateKeyFile(file) {
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
  try {
    fs.writeSync(fd, `${crypto.randomBytes(MIN_KEY_BYTES).toString('hex')}\n`);
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(file, 0o600);
}

/**
 * Read the key. Fails closed (throws) unless the path is a regular file (not a symlink) owned by this
 * user with no group/other permission bits, holding at least 32 bytes of hex.
 */
export function readKeyFile(file) {
  if (typeof file !== 'string' || !file) throw new Error('no key file configured');
  // Opened with O_NOFOLLOW and checked with fstat on the descriptor we read from, so a symlink (or a swap
  // between a check and a read) can't redirect the read to another file.
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (err) {
    if (err.code === 'ELOOP') throw new Error(`key file ${file} is not a regular file (symlink)`);
    throw err;
  }
  let hex;
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error(`key file ${file} is not a regular file`);
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new Error(`key file ${file} is not owned by this user`);
    if ((st.mode & 0o077) !== 0) throw new Error(`key file ${file} must not be readable by group or other (mode ${(st.mode & 0o777).toString(8)})`);
    hex = fs.readFileSync(fd, 'utf8').trim();
  } finally {
    fs.closeSync(fd);
  }
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length < MIN_KEY_BYTES * 2 || hex.length % 2 !== 0) throw new Error(`key file ${file} does not hold a hex key of at least ${MIN_KEY_BYTES} bytes`);
  return Buffer.from(hex, 'hex');
}

/** The review text as signed: CRs removed and outer whitespace trimmed (GitHub normalizes line endings). */
export function normalizeBody(text) {
  return String(text ?? '').replace(/\r/g, '').trim();
}

function bodyHash(text) {
  return crypto.createHash('sha256').update(normalizeBody(text)).digest('hex');
}

function macOf(key, { repo, pr, sha, verdict, ts, nonce, body }) {
  const msg = [DOMAIN, String(repo).toLowerCase(), String(pr), String(sha).toLowerCase(), verdict, String(ts), nonce, body].join('\n');
  return crypto.createHmac('sha256', key).update(msg).digest('hex');
}

/** Compose the full comment body for a verdict. Throws on malformed input (never signs a bad claim). */
export function signVerdict({ key, repo, pr, sha, verdict, reviewText = '', now = () => Date.now(), nonce = crypto.randomBytes(8).toString('hex') }) {
  if (!Buffer.isBuffer(key) || key.length < MIN_KEY_BYTES) throw new Error('bad key');
  if (!REPO_RE.test(String(repo))) throw new Error(`bad repo ${JSON.stringify(repo)}`);
  if (!Number.isInteger(Number(pr)) || Number(pr) <= 0) throw new Error(`bad PR number ${JSON.stringify(pr)}`);
  if (!SHA_RE.test(String(sha).toLowerCase())) throw new Error('sha must be a full 40-hex head SHA');
  if (!VERDICTS.includes(verdict)) throw new Error(`verdict must be one of ${VERDICTS.join(', ')}`);
  const ts = Math.floor(now() / 1000);
  const fields = { repo, pr: Number(pr), sha: String(sha).toLowerCase(), verdict, ts, nonce, body: bodyHash(reviewText) };
  const mac = macOf(key, fields);
  return [
    MARKER,
    `NYX-VERDICT: ${verdict}`,
    `<!-- nyx-verdict-sig v1 sha=${fields.sha} verdict=${verdict} ts=${ts} nonce=${nonce} body=${fields.body} mac=${mac} -->`,
    '',
    normalizeBody(reviewText),
    '',
  ].join('\n');
}

/** True for a comment that claims to be a nyx-review verdict (starts with the marker). */
export function claimsNyxReview(body) {
  // The exact marker only (`<!-- nyx-review -->`), at the start: `<!-- nyx-review-anything` is not a claim.
  return /^\s*<!-- nyx-review -->/.test(String(body ?? ''));
}

/**
 * Check ONE comment body. Returns { state, reason, ... } where state is:
 *   'valid'   MAC verifies for this repo/PR and sha === headSha
 *   'stale'   MAC verifies but for another head SHA (never counts for the current head)
 *   'invalid' no/odd signature, bad MAC, tampered text, wrong repo/PR, verdict mismatch, bad timestamp
 */
export function checkVerdictBody({ key, repo, pr, headSha, body, now = () => Date.now(), maxAgeSec = DEFAULT_MAX_AGE_SEC }) {
  const lines = normalizeBody(body).split('\n');
  if ((lines[0] ?? '').trim() !== MARKER) return { state: 'invalid', reason: 'marker_not_first_line' };
  const vm = /^NYX-VERDICT:\s*(PASS|FINDINGS)\s*$/.exec(lines[1] ?? '');
  if (!vm) return { state: 'invalid', reason: 'verdict_line_missing' };
  const sm = SIG_RE.exec((lines[2] ?? '').trim());
  if (!sm) return { state: 'invalid', reason: 'signature_missing_or_malformed' };
  const [, sha, signedVerdict, tsStr, nonce, bodyH, mac] = sm;
  if (signedVerdict !== vm[1]) return { state: 'invalid', reason: 'verdict_line_differs_from_signed_verdict' };
  const reviewText = lines.slice(3).join('\n');
  if (bodyHash(reviewText) !== bodyH) return { state: 'invalid', reason: 'review_text_tampered' };
  const ts = Number(tsStr);
  const nowSec = Math.floor(now() / 1000);
  if (ts > nowSec + FUTURE_SKEW_SEC) return { state: 'invalid', reason: 'timestamp_in_future' };
  const want = macOf(key, { repo, pr, sha, verdict: signedVerdict, ts, nonce, body: bodyH });
  const a = Buffer.from(want, 'hex');
  const b = Buffer.from(mac, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { state: 'invalid', reason: 'bad_mac' };
  // From here the MAC verified: `verdict`, `ts`, `nonce` and `sha` are authentic whatever the state below.
  const authentic = { verdict: signedVerdict, ts, nonce, sha };
  if (sha !== String(headSha).toLowerCase()) return { state: 'stale', reason: 'signed_for_another_head', ...authentic };
  if (maxAgeSec > 0 && nowSec - ts > maxAgeSec) return { state: 'stale', reason: 'expired', ...authentic };
  return { state: 'valid', ...authentic };
}

/**
 * The security App a verdict must come from: `{ slug, id? }`, checked. Throws on a malformed slug or id, so a
 * configuration mistake never turns into an author check that accepts nothing (or anything).
 */
export function securityApp(slug, id) {
  const s = String(slug ?? '');
  if (!APP_SLUG_RE.test(s)) throw new Error(`security App slug ${JSON.stringify(slug)} is not an App slug (give it without [bot])`);
  if (id === undefined || id === null || id === '') return { slug: s.toLowerCase() };
  if (!/^[1-9][0-9]{0,15}$/.test(String(id))) throw new Error(`security App id ${JSON.stringify(id)} is not a positive integer`);
  return { slug: s.toLowerCase(), id: Number(id) };
}

/**
 * Did GitHub post this comment as the security App's bot? Only the API's author fields count: `user.login` must be
 * `<slug>[bot]`, `user.type` must be `Bot`, and `performed_via_github_app.slug` must be the slug (and its `id` the
 * App id, when one is configured). Returns '' when it did, else the first field that differs.
 */
export function authorMismatch(comment, app) {
  const user = comment?.user;
  const via = comment?.performed_via_github_app;
  if (!user || typeof user.login !== 'string') return 'no_rest_author';
  if (user.type !== 'Bot') return 'author_not_a_bot';
  if (user.login.toLowerCase() !== `${app.slug}[bot]`) return 'author_not_security_app';
  if (!via || typeof via.slug !== 'string' || via.slug.toLowerCase() !== app.slug) return 'app_not_security_app';
  if (app.id !== undefined && Number(via.id) !== app.id) return 'app_id_differs';
  return '';
}

/**
 * Decide the security gate for a PR from its comments (gh's `comments` array: {body, createdAt, author}).
 * Only comments whose MAC verifies ("authentic") take part; they are ranked by their SIGNED timestamp, never
 * by the comment's createdAt (anyone can re-post an old authentic body, which would otherwise outrank a
 * later verdict), a repeated nonce counts once, and on equal timestamps FINDINGS outranks PASS. The latest
 * authentic verdict L decides:
 *   - L is FINDINGS, for ANY head -> not ok (exit 4), in both modes. It is sticky: pushing a new commit
 *     does not clear it, only a fresh signed verdict for the current head (later than L) does.
 *   - L is PASS signed for the current head -> ok (verified).
 *   - otherwise (nothing authentic, or L is a PASS for an earlier head or expired):
 *       `require` -> not ok (no_valid_verdict);
 *       a nyx-review claim that is invalid (unsigned, forged, tampered) -> not ok (forged_or_unsigned): a
 *       claimed verdict that does not verify never passes silently;
 *       else ok, state 'none'.
 * Invalid comments are ignored when an authentic verdict decides. Returns { ok, state, reason, exit, counts };
 * exit: 0 ok | 1 not ok | 4 findings.
 *
 * With `app` ({ slug, id? } from securityApp, engsys#220), a claim whose author is not that App's bot
 * (authorMismatch) is never authentic, whatever its MAC: it is counted in counts.wrongAuthor and treated as an
 * invalid claim (reason verdict_not_from_security_app when nothing authentic decides). A claim from that bot whose
 * `edited` is not `false` (counts.edited, counts.editUnknown) fails the gate outright: verdict_comment_edited or
 * verdict_edit_state_unknown, exit 1, whatever else the comments hold. Without `app` the result is the same as before
 * engsys#220, key for key.
 */
export function evaluateSecurityVerdicts({ key, repo, pr, headSha, comments, require = false, now = () => Date.now(), maxAgeSec = DEFAULT_MAX_AGE_SEC, app = null }) {
  if (!SHA_RE.test(String(headSha ?? '').toLowerCase())) return { ok: false, state: 'error', reason: 'head_sha_unknown', exit: 1, counts: {} };
  const counts = { claimed: 0, valid: 0, stale: 0, invalid: 0, duplicate: 0 };
  if (app) Object.assign(counts, { wrongAuthor: 0, edited: 0, editUnknown: 0 });
  const nonces = new Set();
  let latest = null;
  for (const c of Array.isArray(comments) ? comments : []) {
    if (!claimsNyxReview(c?.body)) continue;
    counts.claimed += 1;
    if (app && authorMismatch(c, app)) { counts.wrongAuthor += 1; continue; } // engsys#220: never authentic, MAC or not
    if (app && c.edited !== false) { counts[c.edited === true ? 'edited' : 'editUnknown'] += 1; continue; } // engsys#220 review
    const r = checkVerdictBody({ key, repo, pr, headSha, body: c.body, now, maxAgeSec });
    if (r.nonce === undefined) { counts.invalid += 1; continue; } // MAC did not verify
    if (nonces.has(r.nonce)) { counts.duplicate += 1; continue; } // a re-post of an authentic body
    nonces.add(r.nonce);
    counts[r.state] += 1;
    if (!latest || r.ts > latest.ts || (r.ts === latest.ts && r.verdict === 'FINDINGS')) latest = r;
  }
  // engsys#220 review: an edited (or unknown) security-bot claim fails the gate before anything else decides
  if (app && counts.edited > 0) return { ok: false, state: 'invalid', reason: 'verdict_comment_edited', exit: 1, counts };
  if (app && counts.editUnknown > 0) return { ok: false, state: 'invalid', reason: 'verdict_edit_state_unknown', exit: 1, counts };
  if (latest?.verdict === 'FINDINGS') {
    return {
      ok: false,
      state: 'findings',
      reason: latest.sha === String(headSha).toLowerCase() ? 'signed_findings_for_head' : 'signed_findings_on_earlier_head_unresolved',
      exit: 4,
      counts,
    };
  }
  if (latest?.state === 'valid') return { ok: true, state: 'verified', reason: 'signed_pass_for_head', exit: 0, counts };
  if (require) return { ok: false, state: 'missing', reason: 'no_valid_verdict', exit: 1, counts };
  if (app && counts.wrongAuthor > 0) return { ok: false, state: 'invalid', reason: 'verdict_not_from_security_app', exit: 1, counts };
  if (counts.invalid > 0) return { ok: false, state: 'invalid', reason: 'forged_or_unsigned', exit: 1, counts };
  return { ok: true, state: 'none', reason: counts.stale > 0 ? 'only_stale_verdicts' : 'no_verdict_claimed', exit: 0, counts };
}

// ---------------------------------------------------------------------------------------------- CLI

function die(msg, code) {
  process.stderr.write(`security-verdict: ${msg}\n`);
  process.exit(code);
}

export async function main(argv = process.argv.slice(2), { exec = execFileSync, env = process.env, readStdin = () => fs.readFileSync(0, 'utf8'), now = () => Date.now() } = {}) {
  const [cmd, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: {
      'key-file': { type: 'string' }, repo: { type: 'string' }, pr: { type: 'string' }, sha: { type: 'string' },
      verdict: { type: 'string' }, 'body-file': { type: 'string' }, require: { type: 'boolean', default: false },
      'max-age-hours': { type: 'string' }, 'app-slug': { type: 'string' }, 'app-id': { type: 'string' },
    },
    strict: true,
  });
  if (cmd === 'keygen') {
    if (!values['key-file']) die('usage: keygen --key-file PATH', 2);
    try { generateKeyFile(values['key-file']); } catch (e) { die(`keygen: ${e.message}`, 3); }
    return 0;
  }
  if (cmd === 'post') {
    const { repo, pr, sha, verdict } = values;
    if (!repo || !pr || !sha || !verdict || !values['body-file']) die('usage: post --repo O/N --pr N --sha SHA --verdict PASS|FINDINGS --body-file F|-', 2);
    // Only a security-lane session is handed the key file path (the launcher unsets it everywhere else).
    const keyFile = env.ENGSYS_SECURITY_VERDICT_KEY_FILE;
    if (!keyFile) die('not a security-lane session (ENGSYS_SECURITY_VERDICT_KEY_FILE is unset); refusing to sign a verdict', 1);
    let key;
    try { key = readKeyFile(keyFile); } catch (e) { die(e.message, 3); }
    // engsys#220: a line the launcher told where the security lane's own GitHub App is (ENGSYS_SECURITY_APP_ENV_FILE)
    // posts as that App: both gh calls run through the fleet's gh shim with GH_APP_ENV_FILE pointed at it, and
    // GH_APP_CACHE=none, so the token is minted for the call and never written to the shared token cache. Nothing
    // else in the session uses that App. Unset: gh runs with the session's own environment, as before.
    const appEnvFile = env.ENGSYS_SECURITY_APP_ENV_FILE;
    const ghEnv = appEnvFile ? { env: { ...env, GH_APP_ENV_FILE: appEnvFile, GH_APP_CACHE: 'none' } } : {};
    // Never sign a verdict for a SHA that is not the PR's head right now.
    let head;
    try {
      // Both gh calls fit inside the baton guard's 30 s kill (10 s + 15 s), so a fenced post never dies mid-flight.
      head = exec('gh', ['pr', 'view', String(pr), '-R', repo, '--json', 'headRefOid', '--jq', '.headRefOid'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000, ...ghEnv }).trim().toLowerCase();
    } catch (e) { die(`could not read the PR head: ${e.message}`, 3); }
    if (head !== String(sha).toLowerCase()) die(`--sha ${sha} is not the PR head ${head}; refusing to sign`, 1);
    let comment;
    try {
      const reviewText = values['body-file'] === '-' ? readStdin() : fs.readFileSync(values['body-file'], 'utf8');
      comment = signVerdict({ key, repo, pr, sha, verdict, reviewText, now });
    } catch (e) { die(e.message, 2); }
    // The signed body goes to a fresh private directory (0700), created exclusively with mode 0600: never next to the
    // review file (which may be stdin), never following or reusing an existing path.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nyx-verdict-'));
    const tmp = path.join(tmpDir, 'signed.md');
    let failed = null;
    try {
      fs.writeFileSync(tmp, comment, { mode: 0o600, flag: 'wx' });
      exec('gh', ['pr', 'comment', String(pr), '-R', repo, '--body-file', tmp], { stdio: ['ignore', 'inherit', 'inherit'], timeout: 15000, ...ghEnv });
    } catch (e) { failed = e; } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
    if (failed) die(`gh pr comment failed: ${failed.message}`, 3); // after the cleanup: die() exits at once
    return 0;
  }
  if (cmd === 'verify') {
    const { repo, pr, sha } = values;
    if (!repo || !pr || !sha || !values['key-file']) die('usage: verify --repo O/N --pr N --sha SHA --key-file PATH [--require] [--max-age-hours H] [--app-slug SLUG [--app-id N]]', 2);
    if (values['app-id'] !== undefined && values['app-slug'] === undefined) die('--app-id needs --app-slug', 2);
    let app = null;
    if (values['app-slug'] !== undefined) {
      try { app = securityApp(values['app-slug'], values['app-id']); } catch (e) { die(e.message, 2); }
    }
    let key;
    try { key = readKeyFile(values['key-file']); } catch (e) {
      process.stdout.write(`${JSON.stringify({ ok: false, state: 'error', reason: `key_unavailable: ${e.message}` })}\n`);
      return 3;
    }
    let comments;
    try { comments = JSON.parse(readStdin()); } catch { die('stdin must be the PR comments as a JSON array', 2); }
    const maxAgeSec = values['max-age-hours'] != null ? Number(values['max-age-hours']) * 3600 : DEFAULT_MAX_AGE_SEC;
    if (!Number.isFinite(maxAgeSec) || maxAgeSec < 0) die('--max-age-hours must be a non-negative number', 2);
    const r = evaluateSecurityVerdicts({ key, repo, pr, headSha: sha, comments, require: values.require, now, maxAgeSec, app });
    process.stdout.write(`${JSON.stringify(r)}\n`);
    return r.exit;
  }
  return die('usage: security-verdict.mjs keygen|post|verify ...', 2);
}

if (isMainEntry(import.meta.url)) {
  main().then((code) => process.exit(code), (e) => die(e.message, 3));
}
