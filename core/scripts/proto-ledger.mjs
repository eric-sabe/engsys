#!/usr/bin/env node
// proto-ledger.mjs — the prototype brief's `## Shortcut ledger`, generated from refs, neutralized, written atomically
// (NA-IG-6).
//
// Zero-dependency ESM, Node >= 20. Design: docs/specs/intent-gradient-universal-specs.md, Architecture § 4 (the
// proto-ledger row), § 5 ("Marker scan", the near-miss definition), Product § 6 step 4.
//
//   node proto-ledger.mjs <slug>
//
// A hand-kept ledger drifts, so the code markers are the only source of truth: every `PROTO(<slug>):` marker ever added
// on proto/<slug> is one row, `present` or `removed@<sha>` (`unscanned` when the tip's file is binary or over 1 MB). It
// reads refs only, never the working tree:
//   - the branch is the local proto/<slug> (proto/<fleet>/<slug> with FLEET_ID) that a worktree has checked out; its
//     merge base is taken with origin's default branch, read live (`git ls-remote --symref origin HEAD`);
//   - the history is each first-parent commit after the merge base: for every file it changes (outside docs/specs/), the
//     marker lines of the old and the new blob are compared, so a marker added and later removed keeps its row. A
//     marker still in the tip's file is `present`; otherwise it is `removed@<the last commit that removed it>`;
//   - a near-miss (a line the Architecture § 5 marker pattern matches, after removing Unicode format characters, that
//     is not in canonical form `PROTO(<slug>): <text>`) in a file the branch changed is exit 2, naming file:line;
//   - a file the branch changed that is over 1 MB is not scanned and gets a warning, exit 0.
// Rows are neutralized before they are written: defang(), `&`, `<` and `>` escaped as entities, `|`, `[` and `]`
// escaped, bare URLs, `www.` hosts and email addresses kept from autolinking, control characters dropped, each row at
// most 200 characters. The brief (the worktree's docs/specs/<slug>.md, never a
// symlink) must hold exactly one begin line and one end line (`<!-- proto-ledger:begin -->`, `<!-- proto-ledger:end -->`,
// begin first), else exit 2. Only the lines between them change, written to a temporary file and renamed over the brief.
// Control-path and credential checks are explore-checkpoint.mjs's, not this script's.
//
// explore-checkpoint.mjs runs this in-process before its commit (P11) and passes `tip`: a candidate commit whose only
// parent is the branch tip, holding the work about to be committed. No ref names it and it is never pushed; it is still
// a git object, so the ledger reads objects only. A marker that commit removes cannot name the commit that carries the
// ledger, so its row reads `removed (this checkpoint)` until the next checkpoint writes the SHA. `tip` is not a CLI flag.
//
// Exit codes: 0 written (or unchanged); 1 refused (bad slug, no worktree, not a prototype, symlinked brief); 2 a near-miss
// or a begin/end line count other than one each; 4 a git failure.

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { isMainEntry } from '../lib/is-main.mjs';
import { SLUG_RE, parseSpecFrontmatter } from '../lib/spec-slice.mjs';
import { defang } from '../lib/untrusted.mjs';
import { ensureCommit, originHead } from './explore-checkpoint.mjs';
import { runGit, worktreeFor } from './explore-start.mjs';
import { FLEET_ID_RE, readSpecFile } from './land-spec.mjs';

export const EXIT = Object.freeze({ OK: 0, REFUSED: 1, LEDGER: 2, FAILED: 4 });
/** The brief's two marker lines (spec-proto.md.tmpl writes exactly one of each). */
export const LEDGER_BEGIN = '<!-- proto-ledger:begin -->';
export const LEDGER_END = '<!-- proto-ledger:end -->';
/** Architecture § 5's marker pattern, applied after Unicode format characters are removed. */
export const MARKER_PATTERN = /(^|[^A-Za-z0-9_])PROTO\s*\([a-z0-9][a-z0-9-]*\)\s*:\s+\S/gi;
export const MAX_ROW = 200;
/** The status of a marker removed by the candidate commit explore-checkpoint passes (the commit cannot name itself). */
export const REMOVED_PENDING = 'removed (this checkpoint)';
export const DATA_WARN_BYTES = 1024 * 1024;
const MAX_PATH_CELL = 80;
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const FORMAT_RE = /\p{Cf}/gu;
/** Every line break a reader or an editor may honour: a marker after a lone CR or a U+2028 is still a marker. */
const LINES_RE = /\r\n|[\r\n\u2028\u2029\u0085]/;

const USAGE = `usage:
  proto-ledger.mjs <slug>
      Regenerates the ## Shortcut ledger of docs/specs/<slug>.md in the worktree on proto/<slug>, between its single
      begin and end lines, from the PROTO(<slug>): markers ever added on the branch (committed work only): one row per
      marker, present or removed@<sha>.
  proto-ledger.mjs --help

exit codes: 0 written or unchanged; 1 refused; 2 a near-miss spelling (file:line named) or not exactly one begin and
one end line; 4 a git failure.
`;

const oneLine = (s, n = 300) => String(s ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, n);

class LedgerError extends Error {
  constructor(code, token, detail = '') {
    super(`${token}: ${detail}`);
    this.exitCode = code;
    this.token = token;
    this.detail = detail;
  }
}
const refuse = (token, detail) => new LedgerError(EXIT.REFUSED, token, detail);
const failed = (token, detail) => new LedgerError(EXIT.FAILED, token, detail);
const ledgerError = (token, detail) => new LedgerError(EXIT.LEDGER, token, detail);

// ---------------------------------------------------------------------------------------------
// Markers (pure)
// ---------------------------------------------------------------------------------------------

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const canonicalRe = (slug) => new RegExp(`(?:^|[^A-Za-z0-9_])PROTO\\(${escapeRe(slug)}\\):[ \\t]+(\\S.*)$`);

/** The canonical marker texts on the lines of `text` (what follows `PROTO(<slug>): `, trimmed), in order, repeats kept. */
export function markerTexts(text, slug) {
  const re = canonicalRe(slug);
  const out = [];
  for (const line of String(text ?? '').split(LINES_RE)) {
    const m = re.exec(line);
    if (m) out.push(m[1].trim());
  }
  return out;
}

/**
 * The near-miss lines of `text`: [{ line, text }] for each line where the § 5 pattern matches (after removing format
 * characters) and the match is not the canonical `PROTO(<slug>): ` form. A line holding format characters and a match is
 * a near-miss too: an invisible character inside a marker is not a spelling a reader can grep for.
 */
export function nearMisses(text, slug) {
  const out = [];
  const canonical = new RegExp(`^PROTO\\(${escapeRe(slug)}\\):[ \\t]+\\S`);
  String(text ?? '').split(LINES_RE).forEach((raw, i) => {
    const folded = raw.replace(FORMAT_RE, '');
    const matches = [...folded.matchAll(MARKER_PATTERN)];
    if (!matches.length) return;
    const bad = folded !== raw || matches.some((m) => !canonical.test(folded.slice(m.index + m[1].length)));
    if (bad) out.push({ line: i + 1, text: raw });
  });
  return out;
}

/**
 * Keep at most `n` code points of `s`, never ending inside an escape (an entity such as `&lt;` or `&#8203;`, or a
 * backslash escape); mark a cut with `…`. Every `&` in a neutralized cell starts an entity, so a trailing `&` with no
 * `;` after it is a cut entity.
 */
function cut(s, n) {
  const cps = Array.from(s);
  if (cps.length <= n) return s;
  let t = cps.slice(0, Math.max(0, n - 1)).join('');
  t = t.replace(/&[#a-z0-9]*$/i, '').replace(/\\$/, '');
  return `${t}…`;
}

/** A zero-width space, as an entity: after an `@` it ends the domain GitHub's email autolink would take. */
const ZWSP = '&#8203;';

/**
 * One table cell from untrusted text: defanged, control characters dropped, `&`, `<` and `>` as entities, and `\`,
 * `|`, `[` and `]` escaped, so nothing renders as a link or an image (GitHub fetches images through its proxy) and no
 * cell ends. Bare autolinks are broken too, so a cell links nowhere on GitHub or under pandoc's gfm: the `:` of
 * `scheme://` and the `.` after `www` are escaped (the escape stops the autolink at parse time), and an `@` followed by
 * something with a dot gets a zero-width space after it (email autolinks are found after the text is joined, where an
 * escape no longer shows, so the domain itself has to be broken). `&` is escaped first, so an entity in the text
 * (`&#64;` for `@`) cannot rebuild an address.
 */
export function neutralize(s) {
  return defang(String(s ?? ''))
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\|/g, '\\|')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/@(?=[\p{L}\p{N}._+-]*\.)/gu, `@${ZWSP}`)
    .replace(/:(?=\/\/)/g, '\\:')
    .replace(/(www)\./gi, '$1\\.')
    .trim();
}

/** A ledger row, at most MAX_ROW code points: `| <shortcut> | <file> | <status> |`. */
export function ledgerRow({ text, file, status }) {
  const f = cut(neutralize(file), MAX_PATH_CELL);
  const st = cut(neutralize(status), 60);
  const room = MAX_ROW - Array.from(`|  |  |  |`).length - Array.from(f).length - Array.from(st).length;
  return `| ${cut(neutralize(text), Math.max(1, room))} | ${f} | ${st} |`;
}

/** The generated block (the lines between begin and end). */
export function ledgerBlock(rows) {
  if (!rows.length) return ['', '_No shortcut markers on the branch yet._', ''];
  return ['', '| Shortcut | File | Status |', '| :--- | :--- | :--- |', ...rows.map(ledgerRow), ''];
}

/**
 * Replace what lies between the single begin line and the single end line of `brief` with `block`, keeping every
 * other byte (and the brief's line ending). Throws exit 2 unless there is exactly one of each, begin first.
 */
export function spliceLedger(brief, block) {
  const lines = brief.split('\n');
  const begin = lines.flatMap((l, i) => (l.replace(/\r$/, '').trim() === LEDGER_BEGIN ? [i] : []));
  const end = lines.flatMap((l, i) => (l.replace(/\r$/, '').trim() === LEDGER_END ? [i] : []));
  if (begin.length !== 1 || end.length !== 1 || begin[0] > end[0]) {
    throw ledgerError('ledger_markers', `the brief must hold exactly one ${LEDGER_BEGIN} line and one ${LEDGER_END} line after it (found ${begin.length} and ${end.length})`);
  }
  const cr = lines[begin[0]].endsWith('\r') ? '\r' : '';
  const out = [...lines.slice(0, begin[0] + 1), ...block.map((l) => `${l}${cr}`), ...lines.slice(end[0])].join('\n');
  const check = out.split('\n').map((l) => l.replace(/\r$/, '').trim());
  if (check.filter((l) => l === LEDGER_BEGIN).length !== 1 || check.filter((l) => l === LEDGER_END).length !== 1) {
    throw ledgerError('ledger_markers', 'a generated row would add a begin or end line');
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Git reads
// ---------------------------------------------------------------------------------------------

/** Read blobs by SHA in one `git cat-file --batch`. → Map(sha → Buffer). A missing object is left out. */
async function readBlobs(cwd, env, shas) {
  const want = [...new Set(shas)].filter((s) => SHA_RE.test(s));
  const out = new Map();
  if (!want.length) return out;
  const r = await runGit(['cat-file', '--batch'], { cwd, env, input: `${want.join('\n')}\n`, buffer: true });
  if (r.code !== 0) throw failed('git_failed', `git cat-file --batch: ${oneLine(r.stderr)}`);
  const buf = r.stdout;
  let at = 0;
  while (at < buf.length) {
    const nl = buf.indexOf(10, at);
    if (nl === -1) break;
    const header = buf.subarray(at, nl).toString('utf8');
    const m = /^([0-9a-f]+) (\w+) (\d+)$/.exec(header);
    if (!m) { at = nl + 1; continue; } // `<sha> missing`
    const size = Number(m[3]);
    if (m[2] === 'blob') out.set(m[1], buf.subarray(nl + 1, nl + 1 + size));
    at = nl + 1 + size + 1;
  }
  return out;
}

/** The raw changes of `commit` against its first parent (or of `to` against `from`): [{ srcMode, dstMode, src, dst, status, path }]. */
async function rawDiff(cwd, env, from, to) {
  const r = await runGit(['diff-tree', '-r', '-z', '--no-renames', '--no-commit-id', '--raw', from, to], { cwd, env });
  if (r.code !== 0) throw failed('git_failed', `git diff-tree ${from.slice(0, 12)} ${to.slice(0, 12)}: ${oneLine(r.stderr)}`);
  const toks = r.stdout.split('\0');
  const out = [];
  for (let i = 0; i + 1 < toks.length; i += 2) {
    const m = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])\d*$/.exec(toks[i]);
    if (m) out.push({ srcMode: m[1], dstMode: m[2], src: m[3], dst: m[4], status: m[5], path: toks[i + 1] });
  }
  return out;
}

const isSpecPath = (p) => /^docs\/specs\//i.test(p);
const isRegular = (mode) => mode === '100644' || mode === '100755';
const NULL_SHA_RE = /^0+$/;
/** Text of a blob for marker reading, or null (binary: a NUL byte; or over the data limit). */
const blobText = (buf) => (!buf || buf.length > DATA_WARN_BYTES || buf.includes(0) ? null : buf.toString('utf8'));

/** Count each marker text: Map(text → n). */
const counts = (texts) => texts.reduce((m, t) => m.set(t, (m.get(t) ?? 0) + 1), new Map());

/**
 * The ledger rows from refs: [{ text, file, status }] in the order the markers were first added, plus the near-misses at
 * the tip ([{ file, line }]) and the over-size files ([{ file, bytes }]).
 */
export async function buildLedger(cwd, env, { slug, base, tip }) {
  const list = await runGit(['rev-list', '--reverse', '--first-parent', `${base}..${tip}`], { cwd, env });
  if (list.code !== 0) throw failed('git_failed', `git rev-list ${base.slice(0, 12)}..${tip.slice(0, 12)}: ${oneLine(list.stderr)}`);
  const commits = list.stdout.split('\n').map((s) => s.trim()).filter((s) => SHA_RE.test(s));
  const rows = new Map(); // key file\0text → { text, file, removedAt }
  for (const c of commits) {
    const changes = (await rawDiff(cwd, env, `${c}^`, c)).filter((e) => !isSpecPath(e.path));
    const blobs = await readBlobs(cwd, env, changes.flatMap((e) => [e.src, e.dst]).filter((s) => !NULL_SHA_RE.test(s)));
    for (const e of changes) {
      const before = isRegular(e.srcMode) ? blobText(blobs.get(e.src)) : null;
      const after = isRegular(e.dstMode) ? blobText(blobs.get(e.dst)) : null;
      const was = counts(before === null ? [] : markerTexts(before, slug));
      const now = counts(after === null ? [] : markerTexts(after, slug));
      for (const [text, n] of now) {
        const key = `${e.path}\0${text}`;
        if (n > (was.get(text) ?? 0) && !rows.has(key)) rows.set(key, { text, file: e.path, removedAt: null });
      }
      for (const [text, n] of was) {
        const row = rows.get(`${e.path}\0${text}`);
        if (row && n > (now.get(text) ?? 0)) row.removedAt = c;
      }
    }
  }
  // The tip decides `present`; it is also where near-misses and over-size files are found.
  const atTip = (await rawDiff(cwd, env, base, tip)).filter((e) => !isSpecPath(e.path) && e.status !== 'D' && isRegular(e.dstMode));
  const sizes = await blobSizes(cwd, env, atTip.map((e) => e.dst));
  const big = atTip.filter((e) => (sizes.get(e.dst) ?? 0) > DATA_WARN_BYTES).map((e) => ({ file: e.path, bytes: sizes.get(e.dst) }));
  const scan = atTip.filter((e) => (sizes.get(e.dst) ?? 0) <= DATA_WARN_BYTES);
  const tipBlobs = await readBlobs(cwd, env, scan.map((e) => e.dst));
  const tipMarkers = new Map();
  const misses = [];
  for (const e of scan) {
    const text = blobText(tipBlobs.get(e.dst));
    if (text === null) continue;
    tipMarkers.set(e.path, new Set(markerTexts(text, slug)));
    for (const m of nearMisses(text, slug)) misses.push({ file: e.path, line: m.line });
  }
  // A file the tip holds but that could not be scanned (binary, or over the data limit) never turns its rows into
  // `removed`: what it holds is unknown, so its rows say `unscanned`.
  const unscanned = new Set([...big.map((b) => b.file), ...scan.filter((e) => blobText(tipBlobs.get(e.dst)) === null).map((e) => e.path)]);
  const out = [...rows.values()].map((r) => ({
    text: r.text, file: r.file,
    status: tipMarkers.get(r.file)?.has(r.text) ? 'present' : unscanned.has(r.file) ? 'unscanned' : `removed@${r.removedAt ?? tip}`,
  }));
  return { rows: out, misses, big };
}

/** Blob sizes by SHA (`git cat-file --batch-check`). → Map(sha → bytes). */
async function blobSizes(cwd, env, shas) {
  const want = [...new Set(shas)].filter((s) => SHA_RE.test(s));
  const out = new Map();
  if (!want.length) return out;
  const r = await runGit(['cat-file', '--batch-check'], { cwd, env, input: `${want.join('\n')}\n` });
  if (r.code !== 0) throw failed('git_failed', `git cat-file --batch-check: ${oneLine(r.stderr)}`);
  for (const line of r.stdout.split('\n')) {
    const m = /^([0-9a-f]+) blob (\d+)$/.exec(line);
    if (m) out.set(m[1], Number(m[2]));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------------------------

async function ledger(ctx, slug, candidate) {
  if (!SLUG_RE.test(String(slug ?? ''))) throw refuse('invalid_slug', `${JSON.stringify(oneLine(slug, 80))} is not a slug (${SLUG_RE.source})`);
  if (candidate !== undefined && (typeof candidate !== 'string' || !SHA_RE.test(candidate))) throw refuse('invalid_tip', 'the candidate tip must be a full commit SHA');
  const fleet = (ctx.env.FLEET_ID ?? '').trim();
  if (fleet && !FLEET_ID_RE.test(fleet)) throw refuse('invalid_fleet_id', `FLEET_ID ${JSON.stringify(oneLine(fleet, 40))} must match ${FLEET_ID_RE.source}`);
  const branch = fleet ? `proto/${fleet}/${slug}` : `proto/${slug}`;
  const wt = await worktreeFor(ctx.cwd, ctx.env, branch);
  if (!wt) throw refuse('no_worktree', `no worktree is on ${branch}; the ledger belongs to a prototype's brief (resume it first)`);
  const rel = `docs/specs/${slug}.md`;
  const read = readSpecFile(wt, rel); // no symlink anywhere on the path, read through one descriptor
  const brief = read.bytes.toString('utf8');
  const { frontmatter } = parseSpecFrontmatter(brief);
  if (frontmatter.tier !== 'P' || frontmatter.branch !== branch) throw refuse('not_a_prototype', `${rel} is tier ${JSON.stringify(oneLine(frontmatter.tier, 8))} on ${JSON.stringify(oneLine(frontmatter.branch, 80))}; the ledger is a tier P brief's, on ${branch}`);

  const tipR = await runGit(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], { cwd: wt, env: ctx.env });
  const branchTip = tipR.stdout.trim();
  if (tipR.code !== 0 || !SHA_RE.test(branchTip)) throw failed('git_failed', `reading the tip of ${branch}`);
  // A candidate is read in place of the tip only when it is one commit on top of it: nothing else can enter the history.
  let tip = branchTip;
  if (candidate !== undefined && candidate !== branchTip) {
    const p = await runGit(['rev-list', '--parents', '-n', '1', candidate], { cwd: wt, env: ctx.env });
    const [self, ...parents] = p.stdout.trim().split(' ');
    if (p.code !== 0 || self !== candidate || parents.length !== 1 || parents[0] !== branchTip) {
      throw refuse('invalid_tip', `${candidate.slice(0, 12)} is not a commit whose only parent is the tip of ${branch} (${branchTip.slice(0, 12)})`);
    }
    tip = candidate;
  }
  const { def, tip: defTip } = await originHead(wt, ctx.env);
  await ensureCommit(wt, ctx.env, defTip, `the tip of ${def}`);
  const mb = await runGit(['merge-base', defTip, tip], { cwd: wt, env: ctx.env });
  const base = mb.stdout.trim();
  if (mb.code !== 0 || !SHA_RE.test(base)) throw failed('no_merge_base', `${branch} has no merge base with ${def}`);

  const built = await buildLedger(wt, ctx.env, { slug, base, tip });
  const { misses, big } = built;
  const rows = tip === branchTip ? built.rows : built.rows.map((r) => (r.status === `removed@${tip}` ? { ...r, status: REMOVED_PENDING } : r));
  for (const b of big) ctx.err.write(`warning: ${oneLine(b.file, 200)} is ${b.bytes} bytes (over 1 MB); it was not scanned for markers. Keep large data out of the prototype, or say in the brief where it comes from.\n`);
  if (misses.length) {
    throw ledgerError('near_miss', `marker spellings that are not PROTO(${slug}): <text> (write the canonical form, or reword the line): ${misses.map((m) => `${oneLine(m.file, 200)}:${m.line}`).join(', ')}`);
  }
  const next = spliceLedger(brief, ledgerBlock(rows));
  if (next === brief) {
    ctx.out.write(`ledger unchanged: ${rows.length} row(s) in ${rel}\n`);
    return EXIT.OK;
  }
  // Temp file plus rename in the same directory; the brief is checked again right before the rename.
  const abs = path.join(wt, rel);
  const st = fs.lstatSync(abs);
  const tmp = path.join(path.dirname(abs), `.${slug}.md.ledger.${randomBytes(8).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, next, { flag: 'wx', mode: st.mode & 0o777 });
  try {
    const now = fs.lstatSync(abs);
    if (!now.isFile() || now.ino !== read.ino || now.dev !== read.dev) throw refuse('brief_changed', `${rel} changed while the ledger was built; re-run`);
    fs.renameSync(tmp, abs);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  const present = rows.filter((r) => r.status === 'present').length;
  ctx.out.write(`ledger: ${rows.length} row(s), ${present} present, ${rows.length - present} removed, in ${rel}\n`);
  return EXIT.OK;
}

/** `tip`: explore-checkpoint's candidate commit (in-process callers only; see the header). */
export async function main(argv, { out = process.stdout, err = process.stderr, env = process.env, cwd = process.cwd(), tip } = {}) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, strict: true, options: { help: { type: 'boolean', short: 'h' } } });
  } catch (e) {
    err.write(`usage: ${oneLine(e.message)}\n${USAGE}`);
    return EXIT.REFUSED;
  }
  if (parsed.values.help) { out.write(USAGE); return EXIT.OK; }
  if (parsed.positionals.length !== 1) { err.write(`usage: exactly one slug is required\n${USAGE}`); return EXIT.REFUSED; }
  try {
    return await ledger({ env, cwd, out, err }, parsed.positionals[0], tip);
  } catch (e) {
    if (e && typeof e.exitCode === 'number' && typeof e.token === 'string') {
      err.write(`${e.token}: ${e.detail}\n`);
      return e.exitCode;
    }
    err.write(`unexpected_error: ${oneLine(e?.message || e)}\n`);
    return EXIT.FAILED;
  }
}

if (isMainEntry(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
