#!/usr/bin/env node
// spec-slice.mjs — heading-addressable Markdown spec slicer with path-containment enforcement
// and non-negotiable anchor propagation.
// Design: docs/specs/engsys-sdd-upgrade.md (NA-SDD-1, CT-SDD-01, CT-SDD-02, CT-SDD-08, #147).

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { isMainEntry } from './is-main.mjs';

export function slugifyHeading(text) {
  return String(text ?? '')
    .replace(/[`*_~]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function makeSliceError(code, message, exitCode = 2) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  err.exitCode = exitCode;
  return err;
}

/**
 * Split a `docs/specs/foo.md#Heading` reference into `{ specPath, heading }`.
 */
export function parseSpecRef(ref) {
  const raw = String(ref ?? '').trim();
  if (!raw) throw makeSliceError('invalid_spec_path', 'empty spec reference');
  const hashIdx = raw.indexOf('#');
  if (hashIdx === -1) {
    return { specPath: raw, heading: '' };
  }
  return {
    specPath: raw.slice(0, hashIdx).trim(),
    heading: raw.slice(hashIdx + 1).trim(),
  };
}

/**
 * Validate that `specPath` is a relative path strictly inside `<repoRoot>/docs/specs/*.md` (NA-SDD-1).
 * Rejects `..` traversal, absolute paths, and symlink escapes outside `docs/specs/`.
 */
export function validateSpecPath(specPath, repoRoot = process.cwd()) {
  const raw = String(specPath ?? '').trim();
  if (!raw) {
    throw makeSliceError('invalid_spec_path', 'spec path must not be empty');
  }
  if (path.isAbsolute(raw) || raw.startsWith('/') || raw.startsWith('\\') || raw.includes('\\')) {
    throw makeSliceError('invalid_spec_path', `absolute or backslash path rejected: ${raw}`);
  }
  const segments = raw.split('/');
  if (segments.some((s) => s === '..' || s === '.')) {
    throw makeSliceError('invalid_spec_path', `path traversal rejected: ${raw}`);
  }
  if (!raw.startsWith('docs/specs/') || !raw.endsWith('.md')) {
    throw makeSliceError('invalid_spec_path', `spec path must reside under docs/specs/*.md: ${raw}`);
  }

  const rootResolved = path.resolve(repoRoot);
  const specsDir = path.join(rootResolved, 'docs', 'specs');
  const targetAbs = path.resolve(rootResolved, raw);
  if (!targetAbs.startsWith(specsDir + path.sep)) {
    throw makeSliceError('invalid_spec_path', `spec path escapes docs/specs/: ${raw}`);
  }

  if (fs.existsSync(targetAbs)) {
    const realSpecsDir = fs.existsSync(specsDir) ? fs.realpathSync(specsDir) : specsDir;
    const realTarget = fs.realpathSync(targetAbs);
    if (!realTarget.startsWith(realSpecsDir + path.sep)) {
      throw makeSliceError('invalid_spec_path', `symlink escapes docs/specs/: ${raw}`);
    }
  }

  return targetAbs;
}

// ---------------------------------------------------------------------------------------------
// The spec frontmatter contract (SPEC-2026-INTENT-GRADIENT Architecture § 1).

/** Spec slugs (the `<slug>` of `docs/specs/<slug>.md` and of contained branches). */
export const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
/** Contained branch names: `spike/<slug>`, `proto/<slug>`, optionally with one `<fleet>/` segment. */
export const BRANCH_RE = /^(spike|proto)\/([a-z0-9][a-z0-9-]*\/)?[a-z0-9][a-z0-9-]*$/;
export const SPEC_ID_RE = /^SPEC-\d{4}-[A-Z0-9-]+$/;
export const TIMEBOX_RE = /^\d+(m|h|d)$/;
export const SPEC_STATUSES = Object.freeze(['draft', 'active', 'shipped', 'concluded', 'archived']);
export const SPEC_TIERS = Object.freeze(['X', 'P', 'S', 'M', 'L']);
export const SPEC_OUTCOMES = Object.freeze(['go', 'no-go', 'inconclusive', 'promoted', 'killed']);
export const SPEC_CONTAINMENT = Object.freeze(['enforced', 'advisory', 'convention']);

const KNOWN_KEYS = new Set([
  'spec_id', 'status', 'tier', 'owners', 'generated', 'issues', 'supercedes', 'supersedes', 'amends',
  'promoted_from', 'non_negotiable_anchors', 'branch', 'timebox', 'started_at', 'containment',
  'outcome', 'concluded_on', 'final_sha',
]);
const LIST_KEYS = ['owners', 'issues', 'supercedes', 'supersedes', 'amends', 'non_negotiable_anchors'];
const EXPLORATION_ONLY_KEYS = ['branch', 'timebox', 'started_at', 'containment'];
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;
const SHA40_RE = /^[0-9a-f]{40}$/;

// Read one quoted scalar starting at s[0] (a `"` or `'`). Returns { value, rest } or null when the
// closing quote is missing. Double quotes honour `\"` and `\\`; single quotes honour `''`.
function readQuoted(s) {
  const q = s[0];
  let out = '';
  for (let i = 1; i < s.length; i++) {
    const c = s[i];
    if (q === '"' && c === '\\' && (s[i + 1] === '"' || s[i + 1] === '\\')) {
      out += s[i + 1];
      i++;
    } else if (q === "'" && c === "'" && s[i + 1] === "'") {
      out += "'";
      i++;
    } else if (c === q) {
      return { value: out, rest: s.slice(i + 1) };
    } else {
      out += c;
    }
  }
  return null;
}

// True when `rest` (what follows a closed quote or list) is empty or only a ` #comment`.
const onlyComment = (rest) => /^\s*(?:#.*)?$/.test(rest);

// An unquoted scalar: a trailing ` #comment` (whitespace, then `#`) is stripped; a value that is only
// a comment is empty.
function unquotedScalar(raw) {
  const v = raw.trim();
  if (v.startsWith('#')) return '';
  return v.replace(/\s+#.*$/, '').trim();
}

// Parse one scalar value (a key's value or a block-list item). Returns { value, warning? }.
function parseScalar(raw) {
  const v = raw.trim();
  if (v.startsWith('"') || v.startsWith("'")) {
    const q = readQuoted(v);
    if (q && onlyComment(q.rest)) return { value: q.value };
    return { value: v.replace(/^["']|["']$/g, ''), warning: 'unterminated or trailing text after a quoted value' };
  }
  return { value: unquotedScalar(v) };
}

// Parse an inline `[a, "b, c"]` list starting at v[0] === '['. Quoted items are kept whole.
function parseInlineList(v) {
  const items = [];
  let i = 1;
  let cur = '';
  let curQuoted = null;
  const push = () => {
    if (curQuoted !== null) items.push(curQuoted);
    else if (cur.trim() !== '') items.push(cur.trim());
    else return false;
    return true;
  };
  while (i < v.length) {
    const c = v[i];
    if ((c === '"' || c === "'") && cur.trim() === '' && curQuoted === null) {
      const q = readQuoted(v.slice(i));
      if (!q) return null;
      curQuoted = q.value;
      i = v.length - q.rest.length;
      continue;
    }
    if (c === ',') {
      if (!push()) return null;
      cur = '';
      curQuoted = null;
    } else if (c === ']') {
      push(); // nothing to push for `[]` or a trailing comma (`[a, ]`)
      return onlyComment(v.slice(i + 1)) ? items : null;
    } else if (curQuoted !== null) {
      if (!/\s/.test(c)) return null; // text after a quoted item
    } else {
      cur += c;
    }
    i++;
  }
  return null;
}

/**
 * Parse YAML-subset frontmatter from a spec Markdown document.
 *
 * Values are scalars or inline `[a, b]` lists; a block list (`key:` then `  - item` lines) is read for
 * every key. An unquoted value has a trailing ` #comment` stripped; quoted values and quoted inline-list
 * items are kept whole. `non_negotiable_anchors` defaults to `[]`. Scalars stay strings (`issues: [12]`
 * gives `['12']`). Never throws: anything it cannot read is skipped and reported in `warnings`.
 *
 * @returns {{ frontmatter: object, body: string, warnings: string[] }}
 */
export function parseSpecFrontmatter(markdown) {
  const text = String(markdown ?? '');
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) {
    return { frontmatter: {}, body: text, warnings: [] };
  }
  const fmBlock = m[1];
  const body = text.slice(m[0].length);
  const fm = {
    non_negotiable_anchors: [],
  };
  const warnings = [];

  let listKey = null;
  for (const line of fmBlock.split(/\r?\n/)) {
    if (listKey) {
      const itemMatch = line.match(/^\s*-\s+(.*)$/);
      if (itemMatch) {
        if (!Array.isArray(fm[listKey])) fm[listKey] = [];
        const { value, warning } = parseScalar(itemMatch[1]);
        if (warning) warnings.push(`${listKey}: ${warning}`);
        fm[listKey].push(value);
        continue;
      }
      if (/^\S/.test(line)) {
        listKey = null;
      } else {
        continue; // blank or indented continuation line
      }
    }
    if (/^\s*(?:#.*)?$/.test(line)) continue; // blank or comment line
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) {
      if (/^\S/.test(line)) warnings.push(`frontmatter line not understood: ${line.slice(0, 80)}`);
      continue;
    }
    const [, key, rawVal] = kv;
    const val = rawVal.trim();
    if (val.startsWith('[')) {
      const items = parseInlineList(val);
      if (items) {
        fm[key] = items;
      } else {
        warnings.push(`${key}: malformed inline list`);
        const inner = val.replace(/\s+#.*$/, '').replace(/^\[|\]$/g, '').trim();
        fm[key] = inner ? inner.split(',').map((s) => s.trim().replace(/^["']|["']$/g, '')) : [];
      }
      continue;
    }
    const { value, warning } = parseScalar(val);
    if (warning) warnings.push(`${key}: ${warning}`);
    if (value === '' && !/^["']/.test(val)) {
      // `key:` with nothing after it: a block list may follow. It stays '' unless an item arrives
      // (non_negotiable_anchors keeps its [] default).
      listKey = key;
      if (key !== 'non_negotiable_anchors') fm[key] = '';
      continue;
    }
    fm[key] = value;
  }

  return { frontmatter: fm, body, warnings };
}

function isRealDate(s) {
  const m = DATE_RE.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}

const present = (fm, k) => fm[k] !== undefined && fm[k] !== null && fm[k] !== '';
const isList = (v) => Array.isArray(v);

/**
 * Validate parsed frontmatter against the spec contract (Architecture § 1). Pure; never throws.
 * Every error names its field first (`<field>: <reason>`), one error per bad field. Unknown keys go to
 * `warnings` and never affect `ok`. Rules that depend on `tier` or `status` are skipped while that
 * field is itself invalid, so one bad field never yields a second error.
 *
 * @returns {{ ok: boolean, errors: string[], warnings: string[] }}
 */
export function validateSpecFrontmatter(fm) {
  const errors = [];
  const warnings = [];
  if (!fm || typeof fm !== 'object' || Array.isArray(fm)) {
    return { ok: false, errors: ['frontmatter: missing or not a mapping'], warnings };
  }
  const err = (field, reason) => errors.push(`${field}: ${reason}`);
  const scalar = (k) => (typeof fm[k] === 'string' ? fm[k] : typeof fm[k] === 'number' ? String(fm[k]) : null);

  for (const k of Object.keys(fm)) {
    if (!KNOWN_KEYS.has(k)) warnings.push(`${k}: unknown key (ignored)`);
  }

  // spec_id
  if (!present(fm, 'spec_id')) err('spec_id', 'required');
  else if (!SPEC_ID_RE.test(scalar('spec_id') ?? '')) err('spec_id', `must match ${SPEC_ID_RE.source}`);

  // status, tier
  let status = null;
  if (!present(fm, 'status')) err('status', 'required');
  else if (!SPEC_STATUSES.includes(scalar('status'))) err('status', `must be one of ${SPEC_STATUSES.join(', ')}`);
  else status = scalar('status');
  let tier = null;
  if (!present(fm, 'tier')) err('tier', 'required');
  else if (!SPEC_TIERS.includes(scalar('tier'))) err('tier', `must be one of ${SPEC_TIERS.join(', ')}`);
  else tier = scalar('tier');
  const exploration = tier === 'X' || tier === 'P';

  // owners, generated
  if (!present(fm, 'owners')) err('owners', 'required');
  else if (!isList(fm.owners) || fm.owners.some((o) => typeof o !== 'string' || o === '')) err('owners', 'must be a list of names');
  if (!present(fm, 'generated')) err('generated', 'required');
  else if (!isRealDate(scalar('generated') ?? '')) err('generated', 'must be a YYYY-MM-DD date');

  // list keys
  for (const k of ['supercedes', 'supersedes', 'amends']) {
    if (present(fm, k) && (!isList(fm[k]) || fm[k].some((x) => typeof x !== 'string' || x === ''))) err(k, 'must be a list of spec ids');
  }
  if (present(fm, 'issues')) {
    if (!isList(fm.issues) || fm.issues.some((n) => !/^[1-9]\d*$/.test(String(n)))) err('issues', 'must be a list of issue numbers');
    else if (tier === 'S' && fm.issues.length === 0) err('issues', 'Tier S needs at least one issue');
  } else if (tier === 'S') {
    err('issues', 'required for Tier S (at least one issue)');
  }
  const anchors = fm.non_negotiable_anchors;
  if (anchors !== undefined && anchors !== '' && (!isList(anchors) || anchors.some((a) => typeof a !== 'string' || a === ''))) {
    err('non_negotiable_anchors', 'must be a list of anchors');
  } else if ((tier === 'M' || tier === 'L') && !(isList(anchors) && anchors.length > 0)) {
    err('non_negotiable_anchors', `required for Tier ${tier} (at least one anchor)`);
  }

  // promoted_from: S, M, L only
  if (present(fm, 'promoted_from')) {
    if (tier && !['S', 'M', 'L'].includes(tier)) err('promoted_from', 'allowed only on Tier S, M or L');
    else if (!SPEC_ID_RE.test(scalar('promoted_from') ?? '')) err('promoted_from', `must be a spec_id matching ${SPEC_ID_RE.source}`);
  }

  // X/P-only keys
  for (const k of EXPLORATION_ONLY_KEYS) {
    if (!present(fm, k)) continue;
    if (tier && !exploration) {
      err(k, 'allowed only on Tier X or P');
      continue;
    }
    const v = scalar(k) ?? '';
    if (k === 'branch' && !BRANCH_RE.test(v)) err(k, `must match ${BRANCH_RE.source}`);
    if (k === 'timebox' && !TIMEBOX_RE.test(v)) err(k, 'must be <number>m, <number>h or <number>d');
    if (k === 'started_at' && !(INSTANT_RE.test(v) && Number.isFinite(Date.parse(v)))) err(k, 'must be an ISO 8601 instant');
    if (k === 'containment' && !SPEC_CONTAINMENT.includes(v)) err(k, `must be one of ${SPEC_CONTAINMENT.join(', ')}`);
  }

  // outcome, concluded_on, final_sha: required iff concluded
  if (status) {
    const concluded = status === 'concluded';
    const checks = [
      ['outcome', (v) => SPEC_OUTCOMES.includes(v), `must be one of ${SPEC_OUTCOMES.join(', ')}`],
      ['concluded_on', isRealDate, 'must be a YYYY-MM-DD date'],
      ['final_sha', (v) => SHA40_RE.test(v), 'must be a 40-character hex commit SHA'],
    ];
    for (const [k, ok, reason] of checks) {
      if (concluded && !present(fm, k)) err(k, 'required when status is concluded');
      else if (!concluded && present(fm, k)) err(k, 'allowed only when status is concluded');
      else if (concluded && !ok(scalar(k) ?? '')) err(k, reason);
    }
  }

  return { ok: errors.length === 0, errors, warnings };
}

// Cheap, non-throwing notes the slicer attaches to its result. Not validation: the slicer never calls
// validateSpecFrontmatter (Architecture § 1); it only flags enum values it does not recognize.
function frontmatterNotes(fm, parseWarnings) {
  const notes = [...parseWarnings];
  if (typeof fm.status === 'string' && fm.status && !SPEC_STATUSES.includes(fm.status)) notes.push(`status: unrecognized value "${fm.status}"`);
  if (typeof fm.tier === 'string' && fm.tier && !SPEC_TIERS.includes(fm.tier)) notes.push(`tier: unrecognized value "${fm.tier}"`);
  return notes;
}

/**
 * Slice a Markdown heading subtree out of spec text. The pure core of `sliceSpecHeading`: no file
 * access, no path checks, no validation. Never throws on a frontmatter value; anything odd in the
 * frontmatter is reported in `frontmatterWarnings`. Throws `heading_not_found` (exit 2) only when a
 * heading was asked for and is not there.
 *
 * @param {string} text - The whole spec document, frontmatter included
 * @param {string} [heading] - Heading name or slug; empty for the whole body
 * @param {{ includeAnchors?: boolean, specPath?: string }} [opts] - `specPath` labels messages and output
 * @returns {{ specPath: string, heading: string, headingTitle: string, level: number, section: string, anchors: string[], formatted: string, frontmatter: object, frontmatterWarnings: string[] }}
 */
export function sliceSpecText(text, heading = '', { includeAnchors = true, specPath = '' } = {}) {
  const rawText = String(text ?? '');
  const wanted = String(heading ?? '').trim();
  const { frontmatter, body, warnings } = parseSpecFrontmatter(rawText);
  const anchors = Array.isArray(frontmatter.non_negotiable_anchors)
    ? frontmatter.non_negotiable_anchors
    : [];

  let section = body.trim();
  let matchedTitle = '';
  let matchedLevel = 1;

  if (wanted) {
    const wantSlug = slugifyHeading(wanted);
    const wantRawLower = wanted.toLowerCase().trim();
    const lines = rawText.split(/\r?\n/);
    // Headings are searched in the body only: a `# comment` line in the frontmatter is not a heading.
    const firstBodyLine = rawText.length - body.length > 0 ? rawText.slice(0, rawText.length - body.length).split(/\r?\n/).length - 1 : 0;

    let startIdx = -1;
    let level = 0;
    let inFence = false;
    let subIdx = -1;
    let subLevel = 0;
    let subTitle = '';

    for (let i = firstBodyLine; i < lines.length; i++) {
      const line = lines[i];
      if (/^```/.test(line.trim())) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      const h = line.match(/^(#{1,6})\s+(.+?)\s*$/);
      if (!h) continue;
      const hLevel = h[1].length;
      const hText = h[2].trim();
      const hSlug = slugifyHeading(hText);
      if (hSlug === wantSlug || hText.toLowerCase() === wantRawLower) {
        startIdx = i;
        level = hLevel;
        matchedTitle = hText;
        matchedLevel = hLevel;
        break;
      }
      if (subIdx === -1 && wantSlug.length >= 4 && hSlug.includes(wantSlug)) {
        subIdx = i;
        subLevel = hLevel;
        subTitle = hText;
      }
    }

    if (startIdx === -1 && subIdx !== -1) {
      startIdx = subIdx;
      level = subLevel;
      matchedTitle = subTitle;
      matchedLevel = subLevel;
    }

    if (startIdx === -1) {
      throw makeSliceError(
        'heading_not_found',
        `section "#${wanted}" not found in ${specPath || 'spec text'}`,
      );
    }

    let endIdx = lines.length;
    inFence = false;
    for (let i = startIdx + 1; i < lines.length; i++) {
      const line = lines[i];
      if (/^```/.test(line.trim())) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      const h = line.match(/^(#{1,6})\s+/);
      if (h && h[1].length <= level) {
        endIdx = i;
        break;
      }
    }

    section = lines.slice(startIdx, endIdx).join('\n').trim();
  }

  let formatted = section;
  if (includeAnchors && anchors.length > 0) {
    const specLabel = frontmatter.spec_id || specPath;
    const anchorLines = anchors.map((a) => `> - ${a}`).join('\n');
    formatted = `> **Non-Negotiable Anchors (${specLabel}):**\n${anchorLines}\n\n${section}`;
  }

  return {
    specPath,
    heading: wanted,
    headingTitle: matchedTitle,
    level: matchedLevel,
    section,
    anchors,
    formatted,
    frontmatter,
    frontmatterWarnings: frontmatterNotes(frontmatter, warnings),
  };
}

/**
 * Slice a Markdown heading subtree from a spec under `docs/specs/`: the file-reading wrapper around
 * `sliceSpecText` (path containment, NA-SDD-1).
 *
 * @param {string} specPathOrRef - Either `docs/specs/foo.md#Heading` or `docs/specs/foo.md`
 * @param {string|null} [headingArg] - Optional heading name/slug if not embedded in `specPathOrRef`
 * @param {object} [opts]
 * @returns {{ specPath: string, heading: string, headingTitle: string, level: number, section: string, anchors: string[], formatted: string, frontmatter: object, frontmatterWarnings: string[] }}
 */
export function sliceSpecHeading(
  specPathOrRef,
  headingArg = null,
  { repoRoot = process.cwd(), includeAnchors = true } = {},
) {
  const parsed =
    headingArg !== null && headingArg !== undefined && !String(specPathOrRef).includes('#')
      ? { specPath: String(specPathOrRef).trim(), heading: String(headingArg).trim() }
      : parseSpecRef(specPathOrRef);

  const absPath = validateSpecPath(parsed.specPath, repoRoot);
  if (!fs.existsSync(absPath)) {
    throw makeSliceError('spec_not_found', `spec file does not exist: ${parsed.specPath}`);
  }

  const rawText = fs.readFileSync(absPath, 'utf8');
  return sliceSpecText(rawText, parsed.heading, { includeAnchors, specPath: parsed.specPath });
}

export function main(argv = process.argv.slice(2), { out = process.stdout, err = process.stderr } = {}) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      'repo-root': { type: 'string', default: process.cwd() },
      json: { type: 'boolean', default: false },
      'no-anchors': { type: 'boolean', default: false },
    },
    allowPositionals: true,
    strict: false,
  });

  if (positionals.length === 0) {
    err.write('Usage: spec-slice.mjs [--repo-root <dir>] [--json] <docs/specs/file.md#Heading>...\n');
    return 2;
  }

  const repoRoot = path.resolve(String(values['repo-root'] || process.cwd()));
  const includeAnchors = !values['no-anchors'];
  const results = [];

  try {
    for (const ref of positionals) {
      results.push(sliceSpecHeading(ref, null, { repoRoot, includeAnchors }));
    }
  } catch (e) {
    err.write(`${e?.message || e}\n`);
    return typeof e?.exitCode === 'number' ? e.exitCode : 2;
  }

  if (values.json) {
    out.write(JSON.stringify(results.length === 1 ? results[0] : results, null, 2) + '\n');
  } else {
    out.write(results.map((r) => r.formatted).join('\n\n---\n\n') + '\n');
  }
  return 0;
}

if (isMainEntry(import.meta.url)) {
  process.exit(main());
}
