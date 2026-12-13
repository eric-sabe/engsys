#!/usr/bin/env node
// contract-check.mjs — pre-PR and pre-merge contract verification gate.
// Validates `<!-- engsys:issue-meta -->`, enforces `touches` globs (a `### Co-commit justification` section clears
// the paths it names, #387), resolves `spec_refs` via `spec-slice.mjs`, and verifies `CT-*` Testing Strategy case IDs.
// Design: docs/specs/engsys-sdd-upgrade.md (NA-SDD-4, CT-SDD-03..CT-SDD-07, #147).

import { hermeticGit } from './git-env.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { isMainEntry } from './is-main.mjs';
import { exitAfterFlush } from './exit-after-flush.mjs';
// The one sensitive-path list (Architecture § 6): bug escalation reads it here and keeps no copy of its own.
import { TRIPWIRE_PROBES, matchTripwires } from './tripwire-paths.mjs';
import {
  isOutcomeFilled,
  parseSpecFrontmatter,
  parseSpecRef,
  sliceSpecText,
  validateSpecFrontmatter,
  validateSpecPath,
} from './spec-slice.mjs';

/**
 * GitHub's own limit on an issue or comment body. `parseIssueMeta` reads no further than this (Architecture § 8, P2
 * review L1): its patterns scan the whole text, and a body of any length would make that cost grow with it.
 */
export const MAX_META_INPUT = 65536;

/**
 * Parse `<!-- engsys:issue-meta ... -->` from an issue body. The input is cut at MAX_META_INPUT characters first, so a
 * block that does not close within them is `unclosed` and a marker beyond them is not seen.
 * Returns `{ present: boolean, valid: boolean, meta: object | null, error: string | null }`.
 */
export function parseIssueMeta(body) {
  const text = String(body ?? '').slice(0, MAX_META_INPUT);
  if (!/<!--\s*engsys:issue-meta\b/.test(text)) {
    return { present: false, valid: true, meta: null, error: null };
  }
  const m = text.match(/<!--\s*engsys:issue-meta\s*\r?\n([\s\S]*?)-->/);
  if (!m) {
    return {
      present: true,
      valid: false,
      meta: null,
      error: 'unclosed <!-- engsys:issue-meta --> comment block',
    };
  }

  const block = m[1];
  const meta = {};
  let activeListKey = null;
  for (const rawLine of block.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (activeListKey && /^\s*-\s+/.test(rawLine)) {
      const item = rawLine
        .replace(/^\s*-\s+/, '')
        .trim()
        .replace(/^["']|["']$/g, '');
      if (item) meta[activeListKey].push(item);
      continue;
    }
    activeListKey = null;
    const kv = trimmed.match(/^([A-Za-z0-9_ -]+?)\s*:\s*(.*)$/);
    if (!kv) {
      return {
        present: true,
        valid: false,
        meta: null,
        error: `malformed line in engsys:issue-meta: "${trimmed}"`,
      };
    }
    const [, rawKey, rawVal] = kv;
    const key = rawKey.trim();
    const val = rawVal.trim();
    if (val === '') {
      meta[key] = [];
      activeListKey = key;
    } else if (val.startsWith('[') || val.endsWith(']')) {
      if (!val.startsWith('[') || !val.endsWith(']')) {
        return {
          present: true,
          valid: false,
          meta: null,
          error: `unbalanced array brackets for key "${key}" in engsys:issue-meta`,
        };
      }
      const inner = val.slice(1, -1).trim();
      meta[key] =
        inner === ''
          ? []
          : inner
              .split(',')
              .map((s) => s.trim().replace(/^["']|["']$/g, ''))
              .filter(Boolean);
    } else if (val === 'true' || val === 'false') {
      meta[key] = val === 'true';
    } else {
      meta[key] = val.replace(/^["']|["']$/g, '');
    }
  }

  if (meta.touches !== undefined && (!Array.isArray(meta.touches) || meta.touches.length === 0)) {
    return {
      present: true,
      valid: false,
      meta: null,
      error: 'engsys:issue-meta `touches` must be a non-empty array of globs',
    };
  }

  return { present: true, valid: true, meta, error: null };
}

/** A `## Co-commit justification` heading (levels 2 to 4), alone on its line, in any letter case. */
const CO_COMMIT_HEADING_RE = /^#{2,4}[ \t]+Co-commit[ \t]+justification[ \t]*$/i;
/** Any ATX heading (levels 1 to 6): it ends a section. */
const ANY_HEADING_RE = /^ {0,3}#{1,6}(?:[ \t]|$)/;
/** A setext heading underline, or a thematic break made of `-` or `=`. */
const SETEXT_RE = /^ {0,3}(?:=+|-+)[ \t]*$/;
/** A fenced code block's opening line: its fence character, its length, and the rest of the line. */
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/** What opens HTML that can hide text across lines and blank lines, and what closes it (#407 review rounds 1 and 2). */
const HIDDEN_HTML_OPEN_RE = /<!--|<\?|<!\[CDATA\[|<![A-Za-z]|<(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript|plaintext|template|details|pre)(?=[\s/>]|$)/gi;

/**
 * `text` with the HTML that can hide text removed, without a backtracking pattern: a comment (`<!--` to `-->`), a
 * processing instruction (`<?` to `?>`), CDATA (`<![CDATA[` to `]]>`), a declaration (`<!X` to `>`), and a raw-text or
 * inert element (`<script>`, `<style>`, `<textarea>`, `<template>` and the rest, to its closing tag, any letter case),
 * `<details>`, whose body GitHub shows collapsed, and `<pre>`, whose attributes can run across blank lines.
 * One that does not close hides the rest of the text. Wherever it opens, mid-line too, GitHub may hide what follows, so
 * this fails closed. Each removed run becomes a NUL, which word splitting reads as a space, so it never joins two words
 * and never leaves a line blank (#407 review round 4: an indented run alone on a line is paragraph continuation on
 * GitHub). Each line break it held becomes a line holding a NUL placeholder, so line numbers stay those of the body
 * and no blank line appears where there was none (a blank line would split a unit). Linear: every search starts after the last close.
 */
function withoutHiddenHtml(text) {
  return stripHiddenHtml(text).out;
}

/** withoutHiddenHtml's work, with each removed run: → { out, ranges: [{ start, end, opener, closed }] }, in order. */
function stripHiddenHtml(text) {
  const lower = text.toLowerCase();
  const ranges = [];
  let out = '';
  let i = 0;
  const gap = (a, b) => '\0' + '\n\0 '.repeat((text.slice(a, b).match(/\r\n|\r|\n/g) || []).length);
  for (;;) {
    HIDDEN_HTML_OPEN_RE.lastIndex = i;
    const m = HIDDEN_HTML_OPEN_RE.exec(text);
    if (!m) return { out: out + text.slice(i), ranges };
    out += text.slice(i, m.index);
    const o = m[0];
    const opener = o.length > 12 ? o.slice(0, 12) : o;
    const unclosed = () => { ranges.push({ start: m.index, end: text.length, opener, closed: false }); return { out: out + gap(m.index, text.length), ranges }; };
    const [closer, from] = m[1] ? [`</${m[1].toLowerCase()}`, m.index + o.length]
      : o === '<!--' ? ['-->', m.index + 4] : o === '<?' ? ['?>', m.index + 2] : o.startsWith('<![') ? [']]>', m.index + o.length] : ['>', m.index + 2];
    const close = m[1] === undefined && closer !== '>' ? text.indexOf(closer, from) : lower.indexOf(closer, from);
    if (close === -1 || m[1]?.toLowerCase() === 'plaintext') return unclosed();
    i = close + closer.length;
    if (m[1]) { const gt = text.indexOf('>', i); if (gt === -1) return unclosed(); i = gt + 1; }
    ranges.push({ start: m.index, end: i, opener, closed: true });
    out += gap(m.index, i);
  }
}

/**
 * Why hidden HTML costs a body its justification, or null (#387): the whole-body strip runs before code spans are
 * read, so a tag quoted in backticks (`` `<!--` ``) can hide a section GitHub shows. Names a removed run that covers a
 * raw `### Co-commit justification` heading line when the run never closes, or when no justification section survives
 * the strip (a closed template comment holding a heading, above a visible section, is not blamed). Else names an
 * unclosed run that starts inside a justification section: after its heading and before the next heading of any level.
 * Linear: the lines and the runs are both in order.
 */
export function coCommitHiddenDiagnostic(prBody) {
  const text = String(prBody ?? '');
  const { ranges } = stripHiddenHtml(text);
  if (!ranges.length) return null;
  const visible = coCommitSections(text).length > 0;
  const lines = []; // { start, co, heading }
  const re = /\r\n|\r|\n/g;
  let start = 0;
  for (;;) {
    const m = re.exec(text);
    const line = text.slice(start, m ? m.index : text.length);
    lines.push({ start, co: CO_COMMIT_HEADING_RE.test(line), heading: ANY_HEADING_RE.test(line) || CO_COMMIT_HEADING_RE.test(line) });
    if (!m) break;
    start = m.index + m[0].length;
  }
  const lineAt = (idx) => {
    let lo = 0, hi = lines.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (lines[mid].start <= idx) lo = mid; else hi = mid - 1; }
    return lo + 1;
  };
  const say = (r) => (r.closed ? `\`${r.opener}\` at line ${lineAt(r.start)} (closed at line ${lineAt(r.end - 1)})` : `an unclosed \`${r.opener}\` at line ${lineAt(r.start)}`);
  const tail = '; GitHub may show it, but the gate reads it as hidden. Close it or remove it.';
  let q = 0;
  for (const l of lines) {
    if (!l.co) continue;
    while (q < ranges.length && ranges[q].end <= l.start) q += 1;
    if (q < ranges.length && ranges[q].start <= l.start && (!ranges[q].closed || !visible)) return `The ### Co-commit justification section is hidden by ${say(ranges[q])}${tail}`;
  }
  const last = ranges[ranges.length - 1];
  if (!last.closed) {
    let under = null; // the heading the run starts under
    for (const l of lines) { if (l.start > last.start) break; if (l.heading) under = l; }
    if (under?.co && under.start < last.start) return `Part of the ### Co-commit justification section is hidden by ${say(last)}${tail}`;
  }
  return null;
}

/**
 * The text of each `### Co-commit justification` section of a PR body (NA-SDD-4, #387), as a reviewer sees it. HTML
 * that can hide text is removed from the whole body first (withoutHiddenHtml), so a heading or a name after any `<!--`
 * is not seen. Lines end only at \n, \r\n or \r (not U+2028). A heading line inside a fenced code block is not a heading;
 * the heading must start its line (no list marker, quote or BOM before it), and `###` and the title must be on one line.
 * A section runs to the next heading of any level outside a fence, ATX or setext, or to a `---` thematic break.
 * → [string]
 */
export function coCommitSections(prBody) {
  return sectionsWithLines(prBody).map((x) => x.text);
}

/** coCommitSections with each section's first body line (1-based; the strip keeps line numbers). → [{ text, line }] */
function sectionsWithLines(prBody) {
  // A NUL in the body is U+FFFD, as CommonMark and GitHub render it, so only the strip's placeholders are NULs.
  const lines = withoutHiddenHtml(String(prBody ?? '').replace(/\0/g, '\uFFFD')).split(/\r\n|\r|\n/);
  const sections = [];
  let cur = null;
  let fence = null; // { ch, len } while inside a fenced code block
  for (const [n, line] of lines.entries()) {
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fence.ch && close[1].length >= fence.len) fence = null;
      if (cur) cur.push(line);
      continue;
    }
    const open = FENCE_OPEN_RE.exec(line);
    if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
      fence = { ch: open[1][0], len: open[1].length };
      if (cur) cur.push(line);
      continue;
    }
    if (CO_COMMIT_HEADING_RE.test(line)) {
      cur = [];
      sections.push({ lines: cur, line: n + 2 });
      continue;
    }
    if (ANY_HEADING_RE.test(line)) {
      cur = null;
      continue;
    }
    // A setext underline (`Notes` over `-----` or `=====`) makes the line above it a heading, so it ends the section
    // and takes that line with it; a thematic break (`---` after a blank line) ends it too. Both fail closed.
    if (SETEXT_RE.test(line)) {
      if (cur && cur.length && cur[cur.length - 1].trim()) cur.pop();
      cur = null;
      continue;
    }
    if (cur) cur.push(line);
  }
  return sections.map((x) => ({ text: x.lines.join('\n'), line: x.line }));
}

/** An HTML line in a justification section: a `<` before a letter or `/`, after at most three spaces (#407 round 3). */
const SECTION_HTML_RE = /^ {0,3}<[A-Za-z/]/;

/**
 * The body line of the first HTML line in a justification section, or null (#407 review round 3). A section holding
 * one names nothing: an honest justification never needs HTML, and HTML blocks and attributes can hide text across
 * blank lines and fences in ways the unit reader cannot follow.
 */
export function coCommitHtmlLine(prBody) {
  for (const { text, line } of sectionsWithLines(prBody)) {
    const i = text.split('\n').findIndex((l) => SECTION_HTML_RE.test(l));
    if (i !== -1) return line + i;
  }
  return null;
}

/** A path as the touches check compares it: forward slashes, no leading `./`. */
const normPath = (p) => String(p).replace(/\\/g, '/').replace(/^\.\//, '');

/** A list item's first line: `-`, `*`, `+`, or a number with `.` or `)`, indented at most three spaces. → [, bullet, number, rest] */
const BULLET_RE = /^ {0,3}(?:([-*+])|(\d{1,9})[.)])(?:[ \t]+(.*))?$/;

/**
 * A section's units (#407 review round 2): a list item (a bullet line up to the next bullet line or blank line, lazy
 * continuation lines included) or a paragraph (lines between blank lines). A bullet line starts a unit only where
 * CommonMark lets it interrupt a paragraph, inside a list item too (#407 review round 3): its item is not empty, and an
 * ordered one starts at 1. Joining a real sibling item only fails closed. Any other line continues the unit, so a
 * unit is never split where GitHub joins the lines. A fenced code block is its own unit, read like any other (#407
 * review round 5). → [{ text }]
 */
function sectionUnits(text) {
  const units = [];
  let cur = null;
  let fence = null; // { ch, len, lines } while inside a fenced code block, which is one unit
  for (const line of text.split('\n')) {
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fence.ch && close[1].length >= fence.len) fence = null;
      else fence.lines.push(line);
      continue;
    }
    const open = FENCE_OPEN_RE.exec(line);
    if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
      fence = { ch: open[1][0], len: open[1].length, lines: [] };
      units.push({ lines: fence.lines });
      cur = null;
      continue;
    }
    if (!line.trim()) { cur = null; continue; }
    const b = BULLET_RE.exec(line);
    const opens = b && (cur === null || (Boolean(b[3]?.trim()) && (b[1] !== undefined || Number(b[2]) === 1)));
    if (opens || cur === null) { cur = [line]; units.push({ lines: cur }); continue; }
    cur.push(line);
  }
  return units.map((u) => ({ text: u.lines.join('\n') }));
}

/**
 * A unit's code spans, matched as CommonMark matches them: a backtick run opens a span that only the next run of the
 * same length closes, and a run with no such partner is literal. → { rest: the unit with each span as a space, spans }.
 * O(n log n): each opener finds its partner by binary search in the runs of its length.
 */
function splitCodeSpans(text) {
  const runs = [];
  for (let i = 0; i < text.length;) {
    if (text[i] !== '`') { i += 1; continue; }
    let j = i;
    while (j < text.length && text[j] === '`') j += 1;
    runs.push([i, j - i]);
    i = j;
  }
  const byLen = new Map();
  runs.forEach(([, len], r) => { if (!byLen.has(len)) byLen.set(len, []); byLen.get(len).push(r); });
  const spans = [];
  let rest = '';
  let from = 0;
  for (let r = 0; r < runs.length; r++) {
    const [start, len] = runs[r];
    const same = byLen.get(len);
    let lo = 0, hi = same.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (same[mid] <= r) lo = mid + 1; else hi = mid; }
    if (lo === same.length) continue; // no partner: literal backticks
    const q = same[lo];
    spans.push(text.slice(start + len, runs[q][0]));
    rest += `${text.slice(from, start)} `;
    from = runs[q][0] + runs[q][1];
    r = q;
  }
  return { rest: rest + text.slice(from), spans };
}

/**
 * Link or raw-HTML syntax outside code spans, an escaped backtick, or a strip placeholder (NUL): such a unit names
 * nothing (#407 review rounds 2 and 6). A placeholder means hidden HTML was removed from the unit, and the removal can
 * take visible link syntax with it when the opener is literal on GitHub (in a code span or a fence).
 */
const UNIT_VOID_RE = /[[\]]|<[A-Za-z/!?]|\\`|\0/;

/**
 * The paths a PR body's `### Co-commit justification` sections name (#387): in each unit (sectionUnits) without link
 * or HTML syntax, the content of each inline code span (`` `core/a.mjs` ``) and each word outside them with surrounding
 * parentheses, braces, quotes, asterisks, tildes and trailing punctuation taken off (`core/a.mjs:`). Exact strings, case-sensitive,
 * normalized as normPath; a glob, a short name or a relative name names only itself. A unit that holds `[`, `]`, a `<`
 * before a letter, `/`, `!` or `?`, or an escaped backtick, outside its code spans, names nothing: CommonMark links and
 * raw HTML are not regular, so a unit that could hide text fails closed rather than being parsed (#407 review round 2).
 * → Set
 */
export function coCommitNamedPaths(prBody) {
  const names = new Set();
  for (const section of coCommitSections(prBody)) {
    if (section.split('\n').some((l) => SECTION_HTML_RE.test(l))) continue; // the section-wide HTML ban
    // Fenced units get the same void check (#407 review round 5): a comment opened inside a fence can strip the fence's
    // closing line, so the reader cannot trust where a fence ends. An honest fenced path list holds no link syntax.
    for (const { text: unit } of sectionUnits(section)) {
      // The whole unit, before code spans are split out (#407 review round 7): a strip can take a span's closing
      // backtick, so its placeholder may land inside a re-paired span and leave `rest` clean.
      if (unit.includes('\\`') || unit.includes('\0')) continue;
      const { rest, spans } = splitCodeSpans(unit);
      if (UNIT_VOID_RE.test(rest)) continue;
      for (const sp of spans) {
        const t = sp.replace(/\n/g, ' ').trim();
        if (t) names.add(normPath(t));
      }
      for (const w of rest.replace(/\0/g, ' ').split(/\s+/)) {
        const t = w.replace(/^[({"'*~]+/, '').replace(/[)}>"'*~,;:.!?]+$/, '');
        if (t) names.add(normPath(t));
      }
    }
  }
  return names;
}

/**
 * Whether a PR body has a `### Co-commit justification` section with visible content (NA-SDD-4): whitespace and format
 * characters such as a zero-width space do not count. A section clears only the paths it names (coCommitNamedPaths).
 */
export function hasCoCommitJustification(prBody) {
  return coCommitSections(prBody).some((t) => t.replace(/[\s\p{Cf}\0]/gu, '').length > 0);
}

/**
 * Split undeclared touches by a PR body's co-commit justification (NA-SDD-4 as tightened by #387): a path is cleared
 * only when a section names it exactly. → { cleared: [path], unjustified: [path] }
 */
export function justifyUndeclaredTouches(undeclared, prBody) {
  const names = coCommitNamedPaths(prBody);
  const cleared = [];
  const unjustified = [];
  for (const f of undeclared) (names.has(normPath(f)) ? cleared : unjustified).push(f);
  return { cleared, unjustified, hints: nearMissHints(unjustified, names) };
}

/** `dir/` and the name's stem (up to its first `.`): `core/lib/a.test.mjs` → `core/lib/` + `a`. */
function siblingKey(p) {
  const slash = p.lastIndexOf('/');
  const base = p.slice(slash + 1);
  const dot = base.indexOf('.');
  return `${p.slice(0, slash + 1)}\0${dot > 0 ? base.slice(0, dot) : base}`;
}

/**
 * For each unnamed path the section came near, one sentence saying what to write instead (#407 review M2): a shorter
 * name that ends the path at a `/` (`SKILL.md`, `merge-monster/SKILL.md`), the longest one, or else a named sibling in
 * the same directory with the same stem (`a.mjs` for `a.test.mjs`, as "and its test" leaves it). Linear in the paths'
 * depth and the names. → [string]
 */
function nearMissHints(unjustified, names) {
  const siblings = new Map();
  for (const n of names) if (n.includes('/') && !siblings.has(siblingKey(n))) siblings.set(siblingKey(n), n);
  const hints = [];
  for (const f of unjustified) {
    const p = normPath(f);
    let short = null;
    for (let i = p.indexOf('/'); i !== -1 && short === null; i = p.indexOf('/', i + 1)) if (names.has(p.slice(i + 1))) short = p.slice(i + 1);
    if (short !== null) { hints.push(`${p} is named only as ${short}; write the full path.`); continue; }
    const sib = siblings.get(siblingKey(p));
    if (sib !== undefined && sib !== p) hints.push(`${p} is not named; the section names ${sib}, and "and its test" or a sibling does not count.`);
  }
  return hints;
}

/**
 * Bounds on glob work (#378). Inputs come from trusted issue meta and operator config, but a slow gate looks like a hang
 * to the session running it, so every glob path is bounded and fails closed past its bound: an unchecked file is never
 * covered by `touches`, and an unchecked escalation escalates.
 *
 * - A `touches` glob reaches `path.matchesGlob` (minimatch, which expands braces, tries every split for each `**` and
 *   backtracks within a segment) only when it is at most `touchesGlobLength` characters, has no extglob group, expands
 *   to at most `braceAlternatives` patterns nested at most `braceDepth` deep, and the estimated cost of matching it
 *   against the path (matchCostEstimate) is at most `matchCost`. A meter, when given, is also charged that estimate.
 * - `security_sensitive_globs` entries are matched by sensitiveGlobMatcher, linear in the path for one entry.
 * - The overlap check charges each (touches glob, entry) pair |glob| x |entry| before running.
 * A meter is `{ left }` in work units; spending past zero throws `glob_budget_exceeded`.
 */
export const GLOB_LIMITS = Object.freeze({
  touchesGlobLength: 1024,
  braceAlternatives: 64,
  braceDepth: 4,
  matchCost: 5e6,
  budget: 5e7,
});

/** A fresh work meter for one check run. */
export function globBudget(units = GLOB_LIMITS.budget) {
  return { left: units };
}

function spend(meter, units) {
  if (!meter) return;
  meter.left -= units;
  if (meter.left < 0) throw coded('glob_budget_exceeded', `glob_budget_exceeded: glob matching needed more than its budget of ${GLOB_LIMITS.budget} work units`);
}

/** |b - a| + 1 for two ends of a brace sequence, or Infinity when either is not a finite number. */
function sequenceSpan(a, b) {
  const n = Math.abs(b - a) + 1;
  return Number.isFinite(n) ? n : Infinity;
}

/** The number of patterns a brace sequence body (`1..9`, `a..z`, with an optional step) expands to, or 0 if it is not one. */
function sequenceSize(body) {
  let m = /^(-?\d+)\.\.(-?\d+)(?:\.\.-?\d+)?$/.exec(body);
  if (m) return sequenceSpan(Number(m[1]), Number(m[2]));
  m = /^([a-zA-Z])\.\.([a-zA-Z])(?:\.\.-?\d+)?$/.exec(body);
  return m ? sequenceSpan(m[1].charCodeAt(0), m[2].charCodeAt(0)) : 0;
}

/**
 * An upper bound on the patterns minimatch's brace expansion makes from a glob, and the deepest brace nesting. Each
 * well-formed group multiplies the bound by its alternatives (top-level commas + 1, or a sequence's length); a sum over
 * nested groups is at most this product. A group that is neither (`{a}`), or an unbalanced brace, can be re-read by the
 * expander as part of another group (`{a},b}` is one group of two), so then every group is bounded by the widest choice
 * anywhere in the glob: all commas + 1, or the longest sequence.
 */
export function braceBound(glob) {
  const g = String(glob);
  const stack = [];
  let groups = 0, commas = 0, depth = 0, tight = 1, irregular = false;
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '{') {
      stack.push({ at: i, commas: 0 });
      groups += 1;
      if (stack.length > depth) depth = stack.length;
    } else if (c === ',') {
      commas += 1;
      if (stack.length) stack[stack.length - 1].commas += 1;
    } else if (c === '}') {
      const f = stack.pop();
      if (!f) { irregular = true; continue; }
      const n = f.commas ? f.commas + 1 : sequenceSize(g.slice(f.at + 1, i));
      if (n === 0) irregular = true;
      else tight *= n;
    }
  }
  if (stack.length) irregular = true;
  if (!groups) return { alternatives: 1, depth: 0 };
  if (!irregular) return { alternatives: tight, depth };
  let widest = commas + 1;
  for (const m of g.matchAll(/(-?\d+)\.\.(-?\d+)/g)) widest = Math.max(widest, sequenceSpan(Number(m[1]), Number(m[2])));
  for (const m of g.matchAll(/([a-zA-Z])\.\.([a-zA-Z])/g)) widest = Math.max(widest, sequenceSpan(m[1].charCodeAt(0), m[2].charCodeAt(0)));
  return { alternatives: widest ** groups, depth };
}

/** An extglob group (`*(`, `+(`, `?(`, `@(`, `!(`): minimatch compiles it to a nested quantifier, so it is never run. */
const EXTGLOB_RE = /[?*+@!]\(/;

/** Why a `touches` glob is never handed to path.matchesGlob, whatever the path, or null. */
export function touchesGlobProblem(glob) {
  const g = String(glob);
  const L = GLOB_LIMITS;
  if (g.length > L.touchesGlobLength) return `glob_unbounded: longer than ${L.touchesGlobLength} characters`;
  if (EXTGLOB_RE.test(g)) return 'glob_unbounded: an extglob group';
  const { alternatives, depth } = braceBound(g);
  if (depth > L.braceDepth) return `glob_unbounded: brace groups nested ${depth} deep (at most ${L.braceDepth})`;
  if (alternatives > L.braceAlternatives) return `glob_unbounded: brace groups expanding to ${alternatives > 1e6 ? 'over a million' : alternatives} patterns (at most ${L.braceAlternatives})`;
  return null;
}

/** C(L + w, w): the most ways w stars can split a segment of L characters (each star is a lazy [^/]* in the regex). */
function starCost(L, w) {
  let c = 1;
  for (let i = 1; i <= w; i++) {
    c = (c * (L + i)) / i;
    if (c > 1e15) return Infinity;
  }
  return Math.max(c, L + 1);
}

/**
 * An upper bound, in steps, on path.matchesGlob(file, glob) for a glob within touchesGlobProblem's limits: minimatch
 * tries each brace alternative; for each, every way its k `**` segments can split the path's n segments ((n + 1)^k calls
 * of matchOne, each copying the path and re-normalizing it), and in each call one regex test per segment, which with w
 * stars backtracks at most C(L + w, w) times on a segment of L characters. Building the patterns costs their length,
 * and comparing alternatives pairwise their count squared. With a brace group the segment boundaries of an alternative
 * are not known, so every star and `**` of the glob is counted in one segment.
 */
export function matchCostEstimate(file, glob, alternatives = braceBound(glob).alternatives) {
  const fsegs = String(file).split('/');
  const n = fsegs.length;
  let L = 0, odd = 0;
  for (const x of fsegs) {
    if (x.length > L) L = x.length;
    if (x === '' || x === '.' || x === '..') odd += 1;
  }
  const g = String(glob);
  const gsegs = g.split('/');
  let k = 0, segCost = 0;
  if (!/[{}]/.test(g)) {
    for (const x of gsegs) {
      if (x === '**') k += 1;
      else segCost += starCost(L, (x.match(/\*/g) ?? []).length);
    }
  } else {
    k = (g.match(/\*\*/g) ?? []).length;
    segCost = gsegs.length * starCost(L, (g.match(/\*/g) ?? []).length);
  }
  const perCall = n * (1 + odd) + segCost;
  return alternatives * ((n + 1) ** k * perCall + g.length) + alternatives ** 2;
}

/** Estimates at or under this are not charged to a meter: every ordinary glob and path pair costs less. */
const TRIVIAL_MATCH_COST = 1e4;

/**
 * Match a repo-relative file path against a list of `touches` globs → true, false, or null when no glob matched and at
 * least one could not be checked within GLOB_LIMITS (its reason is pushed to `unbounded`, if given, as
 * `{ glob, reason }`). A caller decides what null means, always failing closed.
 */
export function touchesGlobsMatch(filePath, globs = [], { meter = null, unbounded = null } = {}) {
  const normFile = String(filePath ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
  let open = false;
  for (const rawGlob of globs) {
    const g = String(rawGlob ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!g) continue;
    if (g === normFile) return true;
    if (g.endsWith('/**')) {
      const prefix = g.slice(0, -3);
      if (normFile === prefix || normFile.startsWith(prefix + '/')) return true;
    }
    if (g.endsWith('/*')) {
      const prefix = g.slice(0, -2);
      if (normFile.startsWith(prefix + '/') && !normFile.slice(prefix.length + 1).includes('/')) {
        return true;
      }
    }
    if (typeof path.matchesGlob !== 'function') continue;
    let reason = touchesGlobProblem(g);
    if (!reason) {
      const est = matchCostEstimate(normFile, g);
      if (!(est <= GLOB_LIMITS.matchCost)) reason = `glob_unbounded: matching ${normFile.length > 80 ? `a path of ${normFile.length} characters` : normFile} would take up to ${est > 1e15 ? 'over 10^15' : Math.round(est)} steps (at most ${GLOB_LIMITS.matchCost})`;
      else if (est > TRIVIAL_MATCH_COST) {
        try { spend(meter, est); } catch (e) { reason = e.message; }
      }
    }
    if (reason) {
      open = true;
      unbounded?.push({ glob: g, reason });
      continue;
    }
    if (path.matchesGlob(normFile, g)) return true;
  }
  return open ? null : false;
}

/**
 * Match a repo-relative file path against a list of `touches` globs. A glob that cannot be checked within GLOB_LIMITS
 * counts as `ifUnbounded` (false: the file is not covered) unless another glob matches.
 */
export function matchesTouchesGlobs(filePath, globs = [], { ifUnbounded = false, meter = null, unbounded = null } = {}) {
  const r = touchesGlobsMatch(filePath, globs, { meter, unbounded });
  return r === null ? ifUnbounded : r;
}

/**
 * Extract `CT-*` Case IDs from markdown tables in a sliced spec section.
 */
export function extractTestingStrategyCaseIds(sectionText) {
  const ids = new Set();
  const text = String(sectionText ?? '');
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim().startsWith('|')) continue;
    for (const m of line.matchAll(/\b(CT-[A-Z0-9-]+)\b/g)) {
      ids.add(m[1]);
    }
  }
  return [...ids];
}

function collectRepoTestFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === '.git' || ent.name === 'node_modules' || ent.name === 'worktrees') continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      collectRepoTestFiles(full, out);
    } else if (
      /\.(test|spec)\.(mjs|js|cjs|ts|tsx|sh)$/.test(ent.name) ||
      full.includes(`${path.sep}tests${path.sep}`)
    ) {
      out.push(full);
    }
  }
  return out;
}

const MAX_SPEC_BYTES = 4 * 1024 * 1024;

/** The trackers contract-check knows (`--tracker`). Bug specs are GitHub-only (Architecture § 7, "Linear"). */
export const TRACKERS = Object.freeze(['github', 'linear']);

/**
 * What spec an issue needs (Architecture § 6). `none_legacy` is a trusted `schema: 1` issue. A `schema: 2` bug with no
 * `spec_refs` needs a trusted bug spec (`bug_spec`); anything else needs `spec_refs`. On a Linear tracker author
 * identity and edit history cannot be verified, so there is no bug spec: every track needs `spec_refs`, and a bug with
 * no spec is exit 7 (`G4`), never 6.
 */
export function requiredSpec(meta, { tracker = 'github' } = {}) {
  if (String(meta?.schema ?? '1') === '1') return 'none_legacy';
  if (tracker === 'linear') return 'spec_refs';
  return meta?.track === 'bug' && !(Array.isArray(meta.spec_refs) && meta.spec_refs.length) ? 'bug_spec' : 'spec_refs';
}

/** Exit code of each status that is not a plain failure (Architecture § 6). Everything else is 1. */
export const STATUS_EXIT = Object.freeze({ spec_not_on_base: 5, bug_spec_missing: 6, spec_missing: 7, bug_spec_escalate: 8, missing_issue_meta: 9 });

/** A contract test case id, as read from a Testing Strategy table and from a bug spec. Used with matchAll only. */
const CASE_ID_RE = /\bCT-[A-Z0-9-]+\b/g;
/** A bug spec's regression id, as issue-contract.mjs writes it. */
const REGRESSION_ID_RE = /^CT-[A-Z0-9-]{1,96}$/;
/** The most `security_sensitive_globs` entries, and the longest one, read from --sensitive-globs-file. */
export const MAX_SENSITIVE_GLOBS = 1000;
export const MAX_GLOB_LENGTH = 500;

/**
 * A `security_sensitive_globs` entry as an anchored RegExp, in the fleet's glob dialect: `*` and `?` stay in one segment,
 * `**` crosses segments, a leading `**` followed by a slash also matches at the root, and every other character is
 * literal. No gate runs it: it backtracks on hostile input (#378, engsys#389). It is the reference the tests compare
 * sensitiveGlobMatcher with, and it is the RegExp security-sensitive.mjs's compileGlob built before engsys#389. Both
 * gates now match with sensitiveGlobMatcher (security-sensitive.mjs imports it), so they cannot disagree.
 */
export function sensitiveGlobRegExp(glob) {
  let re = '';
  const g = String(glob);
  for (let i = 0; i < g.length;) {
    if (g.startsWith('**/', i)) { re += '(?:.*/)?'; i += 3; continue; }
    if (g.startsWith('**', i)) { re += '.*'; i += 2; continue; }
    const c = g[i++];
    re += c === '*' ? '[^/]*' : c === '?' ? '[^/]' : c.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

// sensitiveGlobMatcher's tokens: a literal code unit, `?`, `*`, `**`, and `**/` (an optional run ending in a slash).
const T_LIT = 0, T_ONE = 1, T_STAR = 2, T_ANY = 3, T_DIRS = 4;
const SLASH = 47;

/**
 * A `security_sensitive_globs` entry, in sensitiveGlobRegExp's dialect, as a matcher that runs in time linear in the
 * path (#378): `test(path, meter?)` simulates the glob as a set of positions, one pass over the path's UTF-16 code
 * units, so no input backtracks. A run of `*` and `?` is reordered to its `?`s and then one `*` (the same strings), and
 * a run of `*`, `**` and `**` followed by a slash that holds a bare `**` is one `**`. A literal prefix and suffix are compared first. One difference
 * from the RegExp, on purpose: `**` matches any code unit, where the RegExp's `.` stops at a line terminator, so a path
 * holding a newline can only match more entries than before. A meter is charged one unit per live position per code unit.
 */
export function sensitiveGlobMatcher(glob) {
  const g = String(glob);
  const raw = [];
  for (let i = 0; i < g.length;) {
    if (g.startsWith('**/', i)) { raw.push([T_DIRS, 0]); i += 3; continue; }
    if (g.startsWith('**', i)) { raw.push([T_ANY, 0]); i += 2; continue; }
    const c = g.charCodeAt(i++);
    raw.push(c === 42 ? [T_STAR, 0] : c === 63 ? [T_ONE, 0] : [T_LIT, c]);
  }
  const toks = [];
  for (let i = 0; i < raw.length;) {
    const t = raw[i][0];
    if (t === T_LIT) { toks.push(raw[i++]); continue; }
    let j = i, ones = 0, stars = 0, any = false;
    while (j < raw.length && raw[j][0] !== T_LIT) {
      const u = raw[j][0];
      if (u === T_ONE) ones += 1;
      else if (u === T_STAR) stars += 1;
      else if (u === T_ANY) any = true;
      j += 1;
    }
    if (any) {
      // `**` absorbs the `*`s and `**/`s around it, but a `?` is one non-slash code unit at its own place: keep the run
      // as written, merging only adjacent wildcards that are not `?`.
      let k = i;
      while (k < j) {
        if (raw[k][0] === T_ONE) { toks.push(raw[k++]); continue; }
        let m = k, hasAny = false;
        while (m < j && raw[m][0] !== T_ONE) { if (raw[m][0] === T_ANY) hasAny = true; m += 1; }
        if (hasAny) toks.push([T_ANY, 0]);
        else for (let q = k; q < m; q++) toks.push(raw[q]);
        k = m;
      }
    } else {
      // Only `?`, `*` and `**/`: a `**/` ends in a literal slash, so it splits the run; between two of them, reorder.
      let k = i;
      while (k < j) {
        if (raw[k][0] === T_DIRS) {
          toks.push(raw[k++]);
          while (k < j && raw[k][0] === T_DIRS) k += 1; // (.*/)?(.*/)? is (.*/)?
          continue;
        }
        let m = k, o = 0, s = 0;
        while (m < j && raw[m][0] !== T_DIRS) { if (raw[m][0] === T_ONE) o += 1; else s += 1; m += 1; }
        for (let q = 0; q < o; q++) toks.push([T_ONE, 0]);
        if (s) toks.push([T_STAR, 0]);
        k = m;
      }
    }
    i = j;
  }
  const m = toks.length;
  const type = new Uint8Array(m);
  const code = new Uint16Array(m);
  for (let i = 0; i < m; i++) { type[i] = toks[i][0]; code[i] = toks[i][1]; }
  let pre = 0;
  while (pre < m && type[pre] === T_LIT) pre += 1;
  let suf = 0;
  while (suf < m - pre && type[m - 1 - suf] === T_LIT) suf += 1;
  const prefix = String.fromCharCode(...code.subarray(0, pre));
  const suffix = String.fromCharCode(...code.subarray(m - suf));
  // Positions 0..m (before each token; m accepts), then m+1+i: inside the run of the `**/` at i (no empty exit).
  const size = 2 * m + 2;
  let cur = new Int32Array(size), nxt = new Int32Array(size);
  const mark = new Int32Array(size);
  let stamp = 0;
  return {
    glob: g,
    test(p, meter = null) {
      const s = String(p);
      if (pre === m) return s === prefix;
      if (stamp > 0x3fffffff) { mark.fill(0); stamp = 0; }
      if (s.length < pre + suf || !s.startsWith(prefix) || !s.endsWith(suffix)) return false;
      let n = 0;
      const add = (x) => {
        for (;;) {
          if (mark[x] === stamp) return;
          mark[x] = stamp;
          nxt[n++] = x;
          if (x < m && type[x] >= T_STAR) x += 1;
          else return;
        }
      };
      stamp += 1;
      add(0);
      let live = n;
      [cur, nxt] = [nxt, cur];
      for (let i = 0; i < s.length; i++) {
        if (meter) spend(meter, live);
        const c = s.charCodeAt(i);
        stamp += 1;
        n = 0;
        for (let q = 0; q < live; q++) {
          const st = cur[q];
          if (st < m) {
            switch (type[st]) {
              case T_LIT: if (c === code[st]) add(st + 1); break;
              case T_ONE: if (c !== SLASH) add(st + 1); break;
              case T_STAR: if (c !== SLASH) add(st); break;
              case T_ANY: add(st); break;
              default: add(m + 1 + st); if (c === SLASH) add(st + 1);
            }
          } else if (st > m) {
            add(st);
            if (c === SLASH) add(st - m);
          }
        }
        if (n === 0) return false;
        live = n;
        [cur, nxt] = [nxt, cur];
      }
      for (let q = 0; q < live; q++) if (cur[q] === m) return true;
      return false;
    },
  };
}

/**
 * The overlap test models only this glob syntax (a whitelist, so it is fail-closed by construction): printable ASCII
 * literal characters (U+0020 to U+007E) other than `{ } [ ] ( ) ! \\`, `*` and `?` inside a segment, and `**` as a
 * whole segment, in non-empty segments with no `.` or `..` segment. → the segments, or null for a glob outside it.
 * Anything else (any character outside printable ASCII, any brace group, class or extglob, a `!`, a backslash, a
 * leading or doubled `/`, `.` or `..`, `**` inside a segment) is not modelled. ASCII only, because segmentsIntersect
 * folds case with toLowerCase, which is exact for ASCII but not for the case folding path.matchesGlob applies elsewhere
 * (on macOS `ς` and `σ`, `µ` and `μ`, `ϐ` and `β` can match one path).
 */
function modelledSegments(glob) {
  const g = String(glob);
  if (!g || /[^\x20-\x7e]/.test(g) || /[{}[\]()!\\]/.test(g)) return null;
  const segs = g.split('/');
  for (const x of segs) if (x === '' || x === '.' || x === '..' || (x.includes('**') && x !== '**')) return null;
  return segs;
}

/** Can one path segment match both segment patterns (`*` any run, `?` one character, the rest literal, case folded)? */
function segmentsIntersect(a, b) {
  // ASCII only (modelledSegments), so toLowerCase per string is the per-character fold the table used to apply.
  const A = a.toLowerCase();
  const B = b.toLowerCase();
  const la = A.length;
  const lb = B.length;
  // next[q] / row[q]: some string matches both A[p+1..] / A[p..] and B[q..]. Filled from the ends; linear in la * lb.
  let next = new Uint8Array(lb + 1);
  let row = new Uint8Array(lb + 1);
  for (let p = la; p >= 0; p--) {
    const ap = p < la ? A.charCodeAt(p) : -1;
    for (let q = lb; q >= 0; q--) {
      const bq = q < lb ? B.charCodeAt(q) : -1;
      let v;
      if (p === la && q === lb) v = 1;
      else if (ap === 42) v = next[q] || (q < lb && row[q + 1]) ? 1 : 0;
      else if (bq === 42) v = row[q + 1] || (p < la && next[q]) ? 1 : 0;
      else if (p === la || q === lb) v = 0;
      else v = next[q + 1] && (ap === 63 || bq === 63 || ap === bq) ? 1 : 0;
      row[q] = v;
    }
    [next, row] = [row, next];
  }
  return next[0] === 1;
}

/**
 * Can a `touches` glob and a security_sensitive_globs entry match one path? Decided only when both are within the
 * modelled syntax (modelledSegments); if either is not, the answer is yes (escalate). `**` spans zero or more segments.
 * A meter, when given, is charged 2 x (|touchesGlob| + 1) x (|sensitiveGlob| + 1) first: the most cells the two tables
 * can fill, each weighted twice a matcher step (a cell costs about that much more).
 */
export function globsOverlap(touchesGlob, sensitiveGlob, meter = null) {
  const A = modelledSegments(touchesGlob);
  const B = modelledSegments(sensitiveGlob);
  if (!A || !B) return true;
  spend(meter, 2 * (String(touchesGlob).length + 1) * (String(sensitiveGlob).length + 1));
  let next = new Array(B.length + 1).fill(false);
  for (let i = A.length; i >= 0; i--) {
    const row = new Array(B.length + 1).fill(false);
    for (let j = B.length; j >= 0; j--) {
      if (i === A.length && j === B.length) row[j] = true;
      else if (i < A.length && A[i] === '**') row[j] = next[j] || (j < B.length && row[j + 1]);
      else if (j < B.length && B[j] === '**') row[j] = row[j + 1] || (i < A.length && next[j]);
      else if (i === A.length || j === B.length) row[j] = false;
      else row[j] = next[j + 1] && segmentsIntersect(A[i], B[j]);
    }
    next = row;
  }
  return next[0];
}

/**
 * Where a bug's `touches` can reach a sensitive path (Architecture § 6, exit 8). Each touches entry and each
 * security_sensitive_globs entry is trimmed once first (matchesTouchesGlobs trims too). A touches glob hits when, read as
 * a path, it is a tripwire path (a CI directory, a lockfile); when it matches one of the root-level tripwire probes with
 * the matcher that decides undeclared touches (`**`, `*.json`); or, for a sensitive entry, when the entry read as a path
 * matches the glob's text, when the entry has no `*` or `?` and the glob matches it as a path, or when globsOverlap says
 * the two can match one path. globsOverlap decides only globs within its whitelisted syntax and says yes to anything
 * else, so `src/lib/*.ts` never meets an entry for .bicep files at any depth, while any brace group escalates.
 * The pr-phase diff check is exact.
 * Glob work is bounded (#378): a check that cannot finish within GLOB_LIMITS (a glob path.matchesGlob may not run, or
 * the meter running out) is a hit, recorded with its reason as `unbounded`.
 * → [{ path: <the touches glob>, tw? , glob?, probe?, unbounded? }]
 */
export function touchesEscalations(touches, sensitiveGlobs = [], { meter = globBudget() } = {}) {
  const out = [];
  const compiled = sensitiveGlobs.map((x) => String(x).trim()).filter(Boolean).map((g) => ({ g, m: sensitiveGlobMatcher(g) }));
  for (const raw of Array.isArray(touches) ? touches : []) {
    // Trimmed once, as matchesTouchesGlobs trims it, so a quoted entry with spaces is judged as the path it covers.
    const t = String(raw).trim();
    const literal = matchTripwires([t]);
    if (literal.length) { out.push({ path: t, tw: literal[0].tw }); continue; }
    let probeHit = null;
    for (const p of TRIPWIRE_PROBES) {
      const why = [];
      const r = touchesGlobsMatch(p, [t], { meter, unbounded: why });
      if (r === false) continue;
      probeHit = { path: t, tw: matchTripwires([p])[0].tw, probe: p, ...(r === null ? { unbounded: why[0].reason } : {}) };
      break;
    }
    if (probeHit) { out.push(probeHit); continue; }
    const norm = t.replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '');
    for (const { g, m } of compiled) {
      let why = [];
      let hit;
      try {
        hit = m.test(norm, meter) || (!/[*?]/.test(g) && touchesGlobsMatch(g, [t], { meter, unbounded: why }) !== false) || globsOverlap(t, g, meter);
      } catch (e) {
        if (e?.code !== 'glob_budget_exceeded') throw e;
        hit = true;
        why = [{ reason: e.message }];
      }
      if (hit) { out.push({ path: t, glob: g, ...(why.length ? { unbounded: why[0].reason } : {}) }); break; }
    }
  }
  return out;
}

/**
 * Where a diff's paths hit a tripwire path or a `security_sensitive_globs` entry (exact: sensitiveGlobMatcher). A path
 * the meter runs out on is a hit, recorded with its reason as `unbounded` (#378). → [{ path, tw? , glob?, unbounded? }]
 */
export function pathEscalations(paths, sensitiveGlobs = [], { meter = globBudget() } = {}) {
  const compiled = sensitiveGlobs.map((x) => String(x).trim()).filter(Boolean).map((g) => ({ g, m: sensitiveGlobMatcher(g) }));
  const out = [];
  for (const p of paths) {
    const tw = matchTripwires([p]);
    if (tw.length) { out.push({ path: String(p), tw: tw[0].tw }); continue; }
    const norm = String(p).replace(/\\/g, '/').replace(/^\.\//, '');
    for (const { g, m } of compiled) {
      let hit;
      try {
        hit = m.test(norm, meter);
      } catch (e) {
        if (e?.code !== 'glob_budget_exceeded') throw e;
        out.push({ path: String(p), glob: g, unbounded: e.message });
        break;
      }
      if (hit) { out.push({ path: String(p), glob: g }); break; }
    }
  }
  return out;
}

/**
 * The added lines of a unified diff (`git diff -U0`): `+` lines inside a hunk, never a `+++` file header. Linear.
 */
export function addedLinesOf(diffText) {
  const out = [];
  let inHunk = false;
  for (const line of String(diffText ?? '').split('\n')) {
    if (line.startsWith('diff --git ')) inHunk = false;
    else if (line.startsWith('@@')) inHunk = true;
    else if (inHunk && line.startsWith('+')) out.push(line.slice(1));
  }
  return out;
}

const DIFF_FLAGS = ['--no-ext-diff', '--no-textconv', '--no-color', '--find-renames', '-U0'];
const MAX_DIFF_BUFFER = 256 * 1024 * 1024;
const MAX_UNTRACKED_BYTES = 4 * 1024 * 1024;

/**
 * The diff's added lines, for the regression-id rule. → { lines } | { error }. Never throws.
 *   - git base and HEAD (start-gate --phase pr, the CLI): `git diff -U0 <base>...HEAD`;
 *   - a git base and a working-tree head (worker-run: uncommitted edits on the frozen head): `git diff -U0 <ref>` for
 *     tracked files, and every line of each untracked regular file in `changedFiles` (inside the repo, no symlink,
 *     at most MAX_UNTRACKED_BYTES; a larger one adds nothing, which can only fail the rule);
 *   - otherwise there is no diff to read.
 */
function readAddedLines(repoRoot, { baseRef, source, head, changedFiles }) {
  const opts = { stdio: ['ignore', 'pipe', 'pipe'], env: NO_REPLACE, maxBuffer: MAX_DIFF_BUFFER };
  try {
    if (source.kind === 'git' && head?.kind === 'fs' && Array.isArray(changedFiles)) {
      if (baseRefProblem(source.ref) && source.ref !== 'HEAD') return { error: `unusable base ${JSON.stringify(String(source.ref).slice(0, 80))}` };
      const lines = addedLinesOf(hermeticGit(repoRoot, ['diff', ...DIFF_FLAGS, source.ref, '--'], opts));
      const untracked = new Set(hermeticGit(repoRoot, ['ls-files', '--others', '--exclude-standard', '-z'], opts).split('\0').filter(Boolean));
      const root = fs.realpathSync(repoRoot);
      for (const f of changedFiles) {
        const rel = String(f).replace(/\\/g, '/');
        if (!untracked.has(rel) || path.isAbsolute(rel) || rel.split('/').includes('..')) continue;
        const abs = path.join(root, rel);
        const st = fs.lstatSync(abs, { throwIfNoEntry: false });
        if (!st || !st.isFile() || st.size > MAX_UNTRACKED_BYTES) continue;
        // A symlinked directory on the way would lead outside the repository: the file's real path must stay inside.
        if (!fs.realpathSync(abs).startsWith(`${root}${path.sep}`)) continue;
        lines.push(...fs.readFileSync(abs, 'utf8').split('\n'));
      }
      return { lines };
    }
    if (baseRef && !baseRefProblem(baseRef)) {
      return { lines: addedLinesOf(hermeticGit(repoRoot, ['diff', ...DIFF_FLAGS, `${baseRef}...HEAD`, '--'], opts)) };
    }
  } catch (e) {
    return { error: String(e?.stderr || e?.message || e).trim().split('\n')[0].slice(0, 200) };
  }
  return { error: 'no diff was given (a changed-file list alone has no lines)' };
}

function coded(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * Lexical checks on a spec path that need no file system: `docs/specs/**.md`, no `.` or `..` segment, no absolute or
 * backslash path. They accept what spec-slice's validateSpecPath accepted before P3, so a schema 1 ref behaves as it
 * did (Architecture § 6 "Versioning"): an empty segment after the `docs/specs/` prefix (`docs/specs//x.md`) is
 * allowed, as there, and the path is returned with repeated slashes collapsed, so the git source, the fs source
 * and the implicit-touch match all see the one file it names.
 */
function lexicalSpecPath(specPath) {
  const raw = String(specPath ?? '').trim();
  if (!raw) throw coded('invalid_spec_path', 'spec path must not be empty');
  if (raw.startsWith('/') || raw.includes('\\') || raw.includes('\0')) throw coded('invalid_spec_path', `absolute or backslash path rejected: ${raw}`);
  if (raw.split('/').some((s) => s === '..' || s === '.')) throw coded('invalid_spec_path', `path traversal rejected: ${raw}`);
  if (!raw.startsWith('docs/specs/') || !raw.endsWith('.md')) throw coded('invalid_spec_path', `spec path must reside under docs/specs/*.md: ${raw}`);
  return raw.replace(/\/{2,}/g, '/');
}

/**
 * A default-branch name safe to put in a ref: no leading `-`, no `..`, no `//`, no `@{`, no trailing `/` or `.`, and
 * no `HEAD` segment (refs/remotes/origin/HEAD is the clone's own symref). start-gate.mjs uses the same rule.
 */
export const DEFAULT_BRANCH_RE = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)(?!.*[/.]$)(?!(?:.*\/)?HEAD(?:\/|$))[A-Za-z0-9._/-]{1,200}$/;

/**
 * Why a `base` record from an --issue-json file cannot be used in `root`, or null when it can (review round 3, N5).
 * The record is a file anyone with the worktree can write, so it must name what the clone itself says: a safe branch
 * name, a plain (not symbolic) refs/remotes/origin/<branch> whose commit is `sha`, and, at the pr phase, not the
 * checked-out HEAD (a base equal to HEAD empties the diff and reads the specs from the PR's own edit).
 */
export function recordedBaseProblem(root, { default_branch: branch, sha }, { phase = 'pr' } = {}) {
  if (!DEFAULT_BRANCH_RE.test(String(branch ?? ''))) return `its default_branch ${JSON.stringify(String(branch ?? '').slice(0, 80))} is not a usable branch name`;
  const ref = `refs/remotes/origin/${branch}`;
  try {
    hermeticGit(root, ['symbolic-ref', '-q', ref], { stdio: ['ignore', 'pipe', 'pipe'], env: NO_REPLACE });
    return `${ref} is a symbolic ref`;
  } catch {
    // not symbolic: as it must be
  }
  let tip;
  let head;
  try {
    tip = hermeticGit(root, ['show-ref', '--verify', '--hash', ref], { stdio: ['ignore', 'pipe', 'pipe'], env: NO_REPLACE }).trim();
    head = hermeticGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { stdio: ['ignore', 'pipe', 'pipe'], env: NO_REPLACE }).trim();
  } catch {
    return `${ref} or HEAD cannot be read in ${root}`;
  }
  if (tip !== sha) return `its sha ${sha.slice(0, 12)} is not ${ref} (${tip.slice(0, 12)})`;
  // At the start phase HEAD is the default branch's tip by design; at the pr phase it would empty the diff.
  if (phase === 'pr' && head === sha) return `its sha ${sha.slice(0, 12)} is the checked-out HEAD`;
  return null;
}

/** A full commit SHA (SHA-1 or SHA-256). */
const FULL_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** git reads that must never follow `refs/replace/*` (a replace ref would swap the object a SHA names). */
const NO_REPLACE = Object.freeze({ GIT_NO_REPLACE_OBJECTS: '1' });

/**
 * Why `ref` is not acceptable as a base, or null when it is. A base is a full commit SHA or a fully qualified
 * `refs/...` name, never a short name: `origin/main` resolves through git's DWIM order, so a tag, a local branch,
 * a `$GIT_DIR/origin/main` file or `refs/origin/main` named the same would stand in for the remote-tracking ref.
 * Checked before any git call. Pure.
 */
export function baseRefProblem(ref) {
  const r = String(ref ?? '');
  if (!r) return 'it is empty';
  if (r.startsWith('-')) return 'it starts with "-"';
  if (/[\s\u0000-\u001f\u007f]/.test(r)) return 'it contains whitespace or a control character';
  if (r.includes('..')) return 'it contains ".."';
  if (r.includes(':')) return 'it contains ":"';
  if (FULL_SHA_RE.test(r)) return null;
  if (/^refs\/[A-Za-z0-9._/-]+$/.test(r) && !r.includes('//') && !/[/.]$/.test(r) && !/(^|\/)\./.test(r) && !/\.lock(\/|$)/.test(r)) return null;
  return 'it is not a full commit SHA or a fully qualified refs/... name (pass refs/remotes/origin/<default>, not origin/<default>)';
}

/** Resolve an accepted base (or `HEAD`) to the tree it names, ignoring replace refs. Throws spec_source_error. */
function resolveTree(root, ref) {
  try {
    let commitish = ref;
    // A full ref name is looked up exactly (show-ref --verify does no DWIM), never through rev-parse's search order.
    if (ref.startsWith('refs/')) commitish = hermeticGit(root, ['show-ref', '--verify', '--hash', ref], { stdio: ['ignore', 'pipe', 'pipe'], env: NO_REPLACE }).trim();
    const tree = hermeticGit(root, ['rev-parse', '--verify', '--quiet', `${commitish}^{tree}`], { stdio: ['ignore', 'pipe', 'pipe'], env: NO_REPLACE }).trim();
    if (!FULL_SHA_RE.test(tree)) throw new Error(`no tree for ${ref}`);
    return tree;
  } catch (e) {
    throw coded('spec_source_error', `cannot read ${ref} in ${root}: ${String(e?.stderr || e?.message || e).trim().split('\n')[0]}`);
  }
}

/**
 * Read a spec's text from a SpecSource: `{kind:'fs',root}`, `{kind:'git',root,ref}` or `{kind:'snapshot',files}`.
 * A git `ref` is a full commit SHA, a fully qualified `refs/...` name or `HEAD`; it is resolved once to a tree SHA
 * with replace refs off, and the blob is read by its own SHA.
 * Throws an error whose `code` is `invalid_spec_path`, `spec_not_on_base` or `spec_source_error`.
 */
export function readSpec(source, specPath) {
  const p = lexicalSpecPath(specPath);
  if (source.kind === 'snapshot') {
    const files = source.files ?? {};
    if (!Object.hasOwn(files, p) || typeof files[p] !== 'string') throw coded('spec_not_on_base', `spec is not in the snapshot: ${p}`);
    return files[p];
  }
  if (source.kind === 'git') {
    const { root, ref } = source;
    const problem = ref === 'HEAD' ? null : baseRefProblem(ref);
    if (typeof ref !== 'string' || problem) throw coded('spec_source_error', `invalid base ref ${JSON.stringify(ref)}: ${problem ?? 'not a string'}`);
    const tree = resolveTree(root, ref);
    let entry;
    try {
      entry = hermeticGit(root, ['ls-tree', '-z', tree, '--', p], { stdio: ['ignore', 'pipe', 'pipe'], env: NO_REPLACE });
    } catch (e) {
      throw coded('spec_source_error', `cannot read ${ref} in ${root}: ${String(e?.stderr || e?.message || e).trim().split('\n')[0]}`);
    }
    const rec = entry.split('\0').filter(Boolean).find((r) => r.slice(r.indexOf('\t') + 1) === p);
    if (!rec) throw coded('spec_not_on_base', `spec is not at ${ref}: ${p}`);
    const [mode, type, blob] = rec.slice(0, rec.indexOf('\t')).split(' ');
    if (mode !== '100644' || type !== 'blob') throw coded('invalid_spec_path', `${p} at ${ref} has mode ${mode}, not a regular file (100644)`);
    try {
      const text = hermeticGit(root, ['cat-file', 'blob', blob], { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: MAX_SPEC_BYTES * 2, env: NO_REPLACE });
      if (Buffer.byteLength(text) > MAX_SPEC_BYTES) throw coded('spec_source_error', `${p} at ${ref} is larger than ${MAX_SPEC_BYTES} bytes`);
      return text;
    } catch (e) {
      if (e?.code === 'spec_source_error') throw e;
      throw coded('spec_source_error', `cannot read ${ref}:${p}: ${String(e?.message || e).split('\n')[0]}`);
    }
  }
  // fs: the working tree, with the symlink-escape checks of spec-slice.
  const abs = validateSpecPath(p, source.root);
  if (!fs.existsSync(abs)) throw coded('spec_not_on_base', `spec file does not exist: ${p}`);
  return fs.readFileSync(abs, 'utf8');
}

/**
 * Check one `--issue-json` document's `contract` object. → { contract } | { error }.
 * contract-check never resolves trust itself; a file without a well-formed `contract` is unusable.
 */
export function readIssueContract(doc) {
  const c = doc?.contract;
  const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!plain(c)) return { error: 'no `contract` object (run issue-contract.mjs fetch)' };
  if (c.meta !== null && !plain(c.meta)) return { error: '`contract.meta` must be an object or null' };
  if (!Array.isArray(c.ignored)) return { error: '`contract.ignored` must be an array' };
  if (!plain(c.restrict)) return { error: '`contract.restrict` must be an object' };
  if (c.metaSource !== null && c.metaSource !== 'body' && c.metaSource !== 'comment') return { error: '`contract.metaSource` must be body, comment or null' };
  if (c.meta) {
    for (const k of ['spec_refs', 'touches']) {
      if (c.meta[k] !== undefined && (!Array.isArray(c.meta[k]) || c.meta[k].some((x) => typeof x !== 'string'))) {
        return { error: `\`contract.meta.${k}\` must be an array of strings` };
      }
    }
  }
  // The bug spec issue-contract.mjs resolved (P6): null, or the four fields with one regression id. A file written
  // before P6 has no key, which reads as null.
  const b = c.bugSpec;
  if (b !== undefined && b !== null) {
    if (!plain(b) || Object.getPrototypeOf(b) !== Object.prototype) return { error: '`contract.bugSpec` must be an object or null' };
    for (const k of ['rootCause', 'fix', 'outOfScope', 'regressionCaseId']) if (typeof b[k] !== 'string' || !b[k].trim()) return { error: `\`contract.bugSpec.${k}\` must be a non-empty string` };
    if (!REGRESSION_ID_RE.test(b.regressionCaseId)) return { error: '`contract.bugSpec.regressionCaseId` must be one CT-* id' };
  }
  return { contract: c };
}

const FENCE_LINE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const COMMENT_OPEN_LINE_RE = /^ {0,3}<!--/;

/**
 * A spec's text with what a closeout may change taken out: the frontmatter keys `status` and `updated`, and the body of
 * the `## Outcome` section (Architecture § 8, "Implicit touches"). Two versions of a spec that give the same view differ
 * only in that closeout. The view compares what consumers parse as well as the lines (engsys#331 review, Nyx F2, F4):
 * - a `status` or `updated` line is dropped only when it is a plain one-line value: the only line of its key, with a
 *   value, and not followed by an indented line or a list item (otherwise it changes how the next lines parse: it ends a
 *   block list, or takes its items), so any other such line stays and is compared;
 * - the parsed frontmatter (spec-slice's `parseSpecFrontmatter`, `status` and `updated` deleted) and its warnings are
 *   part of the view, so a line that makes an anchor or an owner disappear from the parse is a difference;
 * - the Outcome section is found as `isOutcomeFilled` finds it (the first `## Outcome` that is real Markdown structure:
 *   not in a fenced block, not in an HTML comment) and ends at the next heading of level 1 or 2 as spec-slice reads one
 *   (any whitespace after the `#`s, fences not skipped, so a heading cannot hide from the view and still be sliced).
 *   Headings inside it stay in the view, so a new subsection is a difference; everything after it is compared, and so a
 *   second `## Outcome` is a difference too. The heading itself stays, so a moved Outcome section is a difference.
 * Pure.
 */
export function specEditView(text) {
  const src = String(text ?? '');
  const lines = src.split('\n');
  const out = [];
  let i = 0;
  if (/^---\r?$/.test(lines[0] ?? '')) {
    let close = -1;
    for (let k = 1; k < lines.length; k++) if (lines[k].startsWith('---')) { close = k; break; }
    if (close > 0) {
      out.push(lines[0]);
      const closeoutKey = (l) => /^(status|updated)\s*:/.exec(l)?.[1] ?? null;
      const count = { status: 0, updated: 0 };
      for (let k = 1; k < close; k++) { const key = closeoutKey(lines[k]); if (key) count[key]++; }
      for (let k = 1; k < close; k++) {
        const l = lines[k];
        const key = closeoutKey(l);
        const droppable = key !== null && count[key] === 1
          && l.slice(l.indexOf(':') + 1).replace(/\s#.*$/, '').trim() !== ''
          && !(k + 1 < close && /^(?:\s|-(?:\s|$))/.test(lines[k + 1]));
        if (!droppable) out.push(l);
      }
      i = close;
    }
  }
  const { frontmatter, warnings } = parseSpecFrontmatter(src);
  const fm = { ...frontmatter };
  delete fm.status;
  delete fm.updated;
  out.push(`<parsed frontmatter ${JSON.stringify(fm)} ${JSON.stringify(warnings.filter((w) => !/^(?:status|updated):/.test(w)))}>`);
  let fence = null;
  let comment = false;
  let done = false;
  const opensFence = (f) => f && !(f[1][0] === '`' && f[2].includes('`'));
  const closesFence = (f, open) => f && f[1][0] === open[0] && f[1].length >= open.length && !f[2].trim();
  for (; i < lines.length; i++) {
    const l = lines[i];
    out.push(l);
    if (done) continue;
    const f = FENCE_LINE_RE.exec(l);
    if (fence) {
      if (closesFence(f, fence)) fence = null;
    } else if (comment) {
      if (l.includes('-->')) comment = false;
    } else if (opensFence(f)) {
      fence = f[1];
    } else if (/^##[ \t]+Outcome[ \t]*\r?$/.test(l)) {
      // the body is dropped up to the next heading of level 1 or 2; headings inside it are kept. A heading is what spec-slice
      // takes for one (`#` to `######` then any JS whitespace, NBSP included), and fences are not skipped here: a heading-looking
      // line inside a fence ends the region early or stays in the view, which can only gate more (engsys#331 verification, N2).
      out.push('<outcome section omitted>');
      let j = i + 1;
      for (; j < lines.length; j++) {
        const h = /^\s{0,3}(#{1,6})(?:\s|$)/.exec(lines[j]);
        if (!h) continue;
        if (h[1].length <= 2) break;
        out.push(lines[j]);
      }
      i = j - 1;
      done = true;
    } else if (COMMENT_OPEN_LINE_RE.test(l)) {
      comment = !l.slice(l.indexOf('<!--') + 4).includes('-->');
    }
  }
  return out.join('\n');
}

/**
 * Verify issue metadata contracts (`touches`, `spec_refs`, and `CT-*` test obligations) against a worktree/PR.
 *
 * Inputs: `issueBodies` (bodies, `schema: 1` trust-blind) and/or `issueContracts` (the `contract` objects of
 * `tmp/issue-<n>.json`; `meta: null` is `missing_issue_meta`). `phase: 'start'` checks spec presence only.
 * `specSource` is the base: spec presence, each cited spec's tier and its `CT-*` ids are read there. It defaults to
 * the working tree under `repoRoot`, where base and head are the same file, so a pr-phase caller that lets the diff
 * edit a cited spec (an implicit touch) must pass a git or snapshot base. `headSource` is where the PR's own
 * version of a spec is read for `spec_not_shipped`: by default `HEAD` of `repoRoot` for a git base, else the working tree.
 * `exitCode` is the CLI exit: the lowest code above 1
 * among the failures that apply, else 1 for any other failure, else 0.
 */
export function verifyContract({
  repoRoot = process.cwd(),
  issueBodies = [],
  issueContracts = [],
  changedFiles = null,
  baseRef = null,
  prBody = '',
  checkTestIds = true,
  phase = 'pr',
  specSource = null,
  headSource = null,
  tracker = 'github',
  sensitiveGlobs = [],
  addedLines = null,
} = {}) {
  const errors = [];
  const warnings = [];
  const codes = new Map(); // status -> exit code, for the failures that carry their own
  const metas = [];
  const source = specSource ?? { kind: 'fs', root: repoRoot };
  const start = phase === 'start';

  const result = (status, extra = {}) => {
    const ok = errors.length === 0;
    const own = [...codes.entries()].sort((a, b) => a[1] - b[1])[0];
    return {
      ok,
      status: ok ? 'ok' : own ? own[0] : status,
      exitCode: ok ? 0 : own ? own[1] : 1,
      phase,
      undeclaredTouches: [],
      unjustifiedTouches: [],
      implicitTouches: [],
      specEdits: [],
      missingCaseIds: [],
      resolvedSpecSlices: [],
      escalations: [],
      unboundedTouches: [],
      errors,
      warnings,
      ...extra,
    };
  };
  const fail = (status, message) => {
    errors.push(message);
    if (STATUS_EXIT[status]) codes.set(status, STATUS_EXIT[status]);
  };

  let bodiesWithMeta = 0;
  for (const [idx, body] of issueBodies.entries()) {
    const parsed = parseIssueMeta(body);
    if (!parsed.present) continue;
    if (!parsed.valid) {
      errors.push(`Issue[${idx + 1}]: ${parsed.error}`);
      return result('malformed_issue_meta');
    }
    if (String(parsed.meta.schema ?? '1') !== '1') {
      // Trust cannot be decided from a bare body (Architecture § 6 "Inputs"): only `schema: 1` may use --issue-file.
      errors.push(`Issue[${idx + 1}]: a schema ${String(parsed.meta.schema)} body cannot be checked from --issue-file; pass --issue-json tmp/issue-<n>.json (written by start-gate.mjs / issue-contract.mjs fetch) instead.`);
      return result('issue_json_required');
    }
    bodiesWithMeta += 1;
    metas.push({ label: `Issue[${idx + 1}]`, meta: parsed.meta, bugSpec: null, ignored: [] });
  }
  for (const [idx, c] of issueContracts.entries()) {
    if (c.meta === null) {
      const why = (c.ignored ?? []).map((x) => x?.reason).filter(Boolean);
      fail('missing_issue_meta', `Issue-json[${idx + 1}]: no trusted <!-- engsys:issue-meta --> block${why.length ? ` (ignored: ${why.join(', ')})` : ''}.`);
    } else {
      metas.push({ label: `Issue-json[${idx + 1}]`, meta: c.meta, bugSpec: c.bugSpec ?? null, ignored: Array.isArray(c.ignored) ? c.ignored : [] });
    }
  }
  if (bodiesWithMeta === 0 && issueContracts.length === 0) {
    fail('missing_issue_meta', 'Missing <!-- engsys:issue-meta --> block on work item.');
  }

  // What each issue needs.
  const strictRefs = new Set(); // refs a schema-2 issue requires
  const implicitTouches = []; // exact spec paths cited by schema-2 issues (Architecture § 6)
  const allRefs = new Set();
  const bugIssues = []; // the issues that proceed on a bug spec (requiredSpec 'bug_spec')
  const escalations = [];
  // Glob work is bounded per check (#378): one meter for the touches overlap, one for the diff, one for touches matching.
  const meters = { touches: globBudget(), diff: globBudget(), match: globBudget() };
  for (const m of metas) {
    const { label, meta } = m;
    const req = requiredSpec(meta, { tracker });
    const refs = Array.isArray(meta.spec_refs) ? meta.spec_refs : [];
    if (req === 'none_legacy') {
      if (!warnings.includes('legacy_meta')) warnings.push('legacy_meta');
    } else if (req === 'bug_spec') {
      // Architecture § 6, exits 6 and 8 (P6): a bug with no spec_refs proceeds only on a trusted bug spec, and never
      // when its touches reach a sensitive path. Both are checked whatever the other says; the lowest exit wins.
      bugIssues.push(m);
      if (!m.bugSpec) {
        const why = m.ignored.filter((x) => x?.block === 'bug_spec').map((x) => `${x.where}: ${x.reason}`);
        fail('bug_spec_missing', `${label}: a bug with no spec_refs needs a trusted bug spec on the issue (run /file-issue #<n>)${why.length ? `; ignored: ${why.join(', ')}` : ''}.`);
      }
      for (const h of touchesEscalations(meta.touches, sensitiveGlobs, { meter: meters.touches })) escalations.push({ issue: label, source: 'touches', ...h });
    } else if (req === 'spec_refs') {
      if (refs.length === 0) fail('spec_missing', `${label}: schema 2 issue declares no spec_refs.`);
      for (const r of refs) {
        strictRefs.add(r);
        try {
          const sp = lexicalSpecPath(parseSpecRef(r).specPath);
          if (!implicitTouches.includes(sp)) implicitTouches.push(sp);
        } catch {
          // a bad path is reported as invalid_spec_path when the ref is resolved below
        }
      }
    }
    if (!start) for (const r of refs) allRefs.add(r);
    else if (req === 'spec_refs') for (const r of refs) allRefs.add(r);
  }

  const allTouches = [...new Set(metas.flatMap(({ meta }) => (Array.isArray(meta.touches) ? meta.touches : [])))];

  let files = [];
  let undeclaredTouches = [];
  const unboundedTouches = []; // changed files no touches glob covers and at least one could not be checked (#378)
  let unjustifiedTouches = []; // undeclared touches no co-commit justification section names (#387)
  if (!start) {
    files = changedFiles;
    if (!Array.isArray(files) && baseRefProblem(baseRef)) {
      // Never hand git an option-like or short ref: `--output=<path>` would write a file, a short name can be shadowed.
      errors.push(`invalid base ref ${JSON.stringify(String(baseRef).slice(0, 120))}: ${baseRefProblem(baseRef)}`);
      files = [];
    } else if (!Array.isArray(files)) {
      try {
        // --no-renames: both paths of a rename, as preflight lists them (previous_filename), so the gates agree (#407 M1).
        const raw = hermeticGit(repoRoot, ['diff', '--name-only', '--no-renames', `${baseRef}...HEAD`], { stdio: ['ignore', 'pipe', 'pipe'], env: NO_REPLACE });
        files = raw
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
      } catch (e) {
        errors.push(`could not diff ${baseRef}...HEAD in ${repoRoot}: ${e?.message || e}`);
        files = [];
      }
    }
    if (allTouches.length > 0) {
      for (const f of files) {
        const norm = String(f).replace(/\\/g, '/').replace(/^\.\//, '');
        if (implicitTouches.includes(norm)) continue;
        const why = [];
        const r = touchesGlobsMatch(f, allTouches, { meter: meters.match, unbounded: why });
        // A file a glob could not be checked against is never covered, and a co-commit justification does not clear it.
        if (r === null) unboundedTouches.push({ path: String(f), glob: why[0].glob, reason: why[0].reason });
        else if (!r) undeclaredTouches.push(f);
      }
      if (unboundedTouches.length) {
        const named = unboundedTouches.slice(0, 5).map((x) => `${x.path.length > 200 ? `${x.path.slice(0, 200)}...` : x.path} against ${x.glob.length > 200 ? `${x.glob.slice(0, 200)}...` : x.glob} (${x.reason})`);
        errors.push(`glob_unbounded: ${unboundedTouches.length} changed file(s) could not be checked against the issue's touches globs within the matching limits, so none of them is covered: ${named.join('; ')}${unboundedTouches.length > 5 ? `, and ${unboundedTouches.length - 5} more` : ''}. Simplify the touches glob; a co-commit justification does not clear this.`);
      }
    }
    // A bug's diff (Architecture § 6, exit 8): every changed path the bug's touches cover, or no issue's touches cover,
    // that is a tripwire path or a security_sensitive_globs entry. A path only another issue of the batch declares is
    // that issue's. Both sides of a rename count: a diff git computed here is re-listed without rename detection.
    if (bugIssues.length) {
      let paths = files;
      if (!Array.isArray(changedFiles) && baseRef && !baseRefProblem(baseRef)) {
        try {
          paths = hermeticGit(repoRoot, ['diff', '--name-only', '--no-renames', '-z', `${baseRef}...HEAD`, '--'], { stdio: ['ignore', 'pipe', 'pipe'], env: NO_REPLACE, maxBuffer: MAX_DIFF_BUFFER }).split('\0').filter(Boolean);
        } catch (e) {
          errors.push(`could not list ${baseRef}...HEAD without rename detection in ${repoRoot}: ${e?.message || e}`);
        }
      }
      const others = metas.filter((m) => !bugIssues.includes(m)).flatMap(({ meta }) => (Array.isArray(meta.touches) ? meta.touches : []));
      for (const { label, meta } of bugIssues) {
        const own = Array.isArray(meta.touches) ? meta.touches : [];
        // A glob that cannot be checked (#378) counts the path as this bug's: it is checked, never skipped.
        const mine = paths.filter((f) => matchesTouchesGlobs(f, own, { ifUnbounded: true, meter: meters.match }) || !matchesTouchesGlobs(f, others, { ifUnbounded: false, meter: meters.match }));
        for (const h of pathEscalations(mine, sensitiveGlobs, { meter: meters.diff })) escalations.push({ issue: label, source: 'diff', ...h });
      }
    }
    // NA-SDD-4 as tightened by #387: a co-commit justification clears only the paths it names.
    const { cleared, unjustified, hints } = justifyUndeclaredTouches(undeclaredTouches, prBody);
    unjustifiedTouches = unjustified;
    if (unjustified.length > 0) {
      const section = coCommitSections(prBody).length > 0;
      // The paths to copy, in backticks, and what the body came near (#407 review M2); both capped, so the message stays bounded.
      const copy = unjustified.slice(0, 50).map((f) => `\`${normPath(f)}\``).join(', ') + (unjustified.length > 50 ? `, and ${unjustified.length - 50} more` : '');
      const hidden = coCommitHiddenDiagnostic(prBody);
      const htmlLine = coCommitHtmlLine(prBody);
      errors.push(
        `Undeclared file touches outside engsys:issue-meta \`touches\` globs${section ? ' that the ### Co-commit justification section does not name' : ''}: ${unjustified.join(', ')}.${hidden ? ` ${hidden}` : ''}${htmlLine ? ` The ### Co-commit justification section contains HTML at line ${htmlLine}; write it as plain bullets.` : ''} If they are intentional, name each one, exactly as the diff lists it (for example \`path/to/file\` in backticks), with the reason, in a ### Co-commit justification section of the PR body, and pass that body to the check with --pr-body-file <file> (start-gate.mjs <n>... --phase pr --pr-body-file <file>; the merge gate passes the PR's own body): a check given the body permits them, one given no body still lists them as undeclared. Write these exact paths in the section: ${copy}.${hints.length ? ` ${hints.slice(0, 20).join(' ')}` : ''} A short name, a relative name or "and its test" names nothing.`,
      );
    }
    if (cleared.length > 0) {
      warnings.push(`Undeclared file touches permitted via ### Co-commit justification: ${cleared.join(', ')}`);
    }
  }

  const resolvedSpecSlices = [];
  const requiredCaseIds = new Set();
  let invalidPath = false;
  // The PR's own side: HEAD for a git base, else the working tree.
  const head = headSource ?? (source.kind === 'git' ? { kind: 'git', root: source.root, ref: 'HEAD' } : { kind: 'fs', root: repoRoot });

  for (const ref of allRefs) {
    try {
      const { specPath, heading } = parseSpecRef(ref);
      // A schema 2 ref is read at the base (its tier and CT-* ids must not come from the PR's own edit). A schema 1
      // ref is resolved from the PR's side, as before P3 (Architecture § 6 "Versioning": a trusted schema 1 issue
      // behaves exactly as before), so a legacy issue citing a spec its own branch adds still passes (review round 2,
      // G2-N1).
      const text = readSpec(start || strictRefs.has(ref) ? source : head, specPath);
      if (start) continue; // presence only
      const sliced = sliceSpecText(text, heading, { specPath });
      resolvedSpecSlices.push(sliced);
      for (const cid of extractTestingStrategyCaseIds(sliced.section)) requiredCaseIds.add(cid);
    } catch (e) {
      if (e?.code === 'spec_not_on_base' && strictRefs.has(ref)) {
        fail('spec_not_on_base', `spec_ref "${ref}": ${e.message}`);
      } else if (e?.code === 'invalid_spec_path') {
        invalidPath = true;
        errors.push(`spec_ref "${ref}" failed validation: ${e.message}`);
      } else {
        errors.push(`spec_ref "${ref}" failed validation: ${e?.message || e}`);
      }
    }
  }

  let specNotShipped = false;
  if (!start) {
    const changed = new Set(files.map((f) => String(f).replace(/\\/g, '/').replace(/^\.\//, '')));
    for (const sp of implicitTouches) {
      let tier;
      try {
        // The tier comes from `source`, the base side. With a git or snapshot source that is the base version, so a
        // diff cannot dodge the rule by editing `tier:` itself; with the fs source base and head are the same working
        // tree, which is why every pr-phase caller passes --spec-source git (or, in worker-run, a git base).
        tier = parseSpecFrontmatter(readSpec(source, sp)).frontmatter.tier;
      } catch {
        continue; // absent or unreadable: reported by the ref loop above
      }
      if (tier !== 'S') continue;
      let why = null;
      if (!changed.has(sp)) {
        why = 'the diff does not change it';
      } else {
        try {
          const { frontmatter, body } = parseSpecFrontmatter(readSpec(head, sp));
          const v = validateSpecFrontmatter(frontmatter);
          if (!v.ok) why = `its frontmatter is invalid (${v.errors[0]})`;
          else if (frontmatter.status !== 'shipped') why = `its status is ${JSON.stringify(frontmatter.status)}, not "shipped"`;
          else if (!isOutcomeFilled(body)) why = 'its ## Outcome section is empty or still the template placeholder';
        } catch (e) {
          why = `its head version cannot be read (${e?.message || e})`;
        }
      }
      if (why) {
        specNotShipped = true;
        errors.push(`spec_not_shipped: ${sp} is tier S, so this PR must set it to status: shipped with a filled ## Outcome; ${why}.`);
      }
    }
  }

  // Spec edits (Architecture § 8, "Implicit touches"): an implicit touch covers a cited spec's closeout only. Any other
  // difference between a cited spec's base and head, and every changed existing spec no issue cites (whatever `touches`
  // says), is listed here, and mm-preflight gates the PR on it. So is a spec the PR adds (engsys#331 review, Nyx F6: merging a spec
  // is approving it, and once on the base a later issue could cite it as approved).
  const specEdits = [];
  if (!start) {
    const citedPaths = new Set();
    for (const r of allRefs) {
      try { citedPaths.add(lexicalSpecPath(parseSpecRef(r).specPath)); } catch { /* reported as invalid_spec_path above */ }
    }
    const seen = new Set();
    for (const f of files) {
      let sp;
      try { sp = lexicalSpecPath(String(f).replace(/\\/g, '/').replace(/^\.\//, '')); } catch { continue; }
      if (seen.has(sp)) continue;
      seen.add(sp);
      let before;
      try {
        before = readSpec(source, sp);
      } catch (e) {
        before = null; // new in this PR (spec_not_on_base), or unreadable: an edit either way
      }
      if (!citedPaths.has(sp) || before === null) { specEdits.push(sp); continue; }
      let after;
      try { after = readSpec(head, sp); } catch { specEdits.push(sp); continue; } // deleted or unreadable
      if (specEditView(before) !== specEditView(after)) specEdits.push(sp);
    }
    specEdits.sort();
  }

  if (escalations.length) {
    const named = escalations.slice(0, 5).map((x) => `${x.path} (${x.unbounded ? `${x.unbounded}; ` : ''}${x.tw ?? `security_sensitive_globs: ${x.glob}`}, ${x.source})`);
    fail('bug_spec_escalate', `${[...new Set(escalations.map((x) => x.issue))].join(', ')}: a bug spec cannot cover a sensitive path: ${named.join(', ')}${escalations.length > 5 ? `, and ${escalations.length - 5} more` : ''}. Run /spec #<n>.`);
  }

  // Bug regression test (Architecture § 6): at --phase pr, each bug spec's CT-* id appears in an added line of the diff,
  // in any file. A removed line or a context line does not count. With no diff to read the rule fails closed, unless the
  // caller turned test-id checks off (mm-preflight, which reads no head commit until P9): then it says so in `warnings`.
  const missingRegressionIds = [];
  const withSpec = bugIssues.filter((m) => m.bugSpec);
  if (!start && withSpec.length) {
    const read = Array.isArray(addedLines) ? { lines: addedLines } : readAddedLines(repoRoot, { baseRef, source, head, changedFiles });
    if (read.error && !checkTestIds) {
      if (!warnings.includes('regression_test_unchecked')) warnings.push('regression_test_unchecked');
    } else {
      const added = new Set();
      for (const l of read.lines ?? []) for (const x of String(l).matchAll(CASE_ID_RE)) added.add(x[0]);
      for (const { label, bugSpec } of withSpec) {
        if (added.has(bugSpec.regressionCaseId)) continue;
        missingRegressionIds.push(bugSpec.regressionCaseId);
        errors.push(`regression_test_missing: ${label}'s bug spec names ${bugSpec.regressionCaseId}, which no added line of the diff holds${read.error ? ` (the diff could not be read: ${read.error})` : ''}; add the regression test that fails before the fix.`);
      }
    }
  }

  const missingCaseIds = [];
  if (!start && checkTestIds && requiredCaseIds.size > 0) {
    const testFiles = collectRepoTestFiles(repoRoot);
    const combinedTestCorpus = testFiles
      .map((tf) => {
        try {
          return fs.readFileSync(tf, 'utf8');
        } catch {
          return '';
        }
      })
      .join('\n');

    for (const cid of requiredCaseIds) {
      if (!combinedTestCorpus.includes(cid)) missingCaseIds.push(cid);
    }
    if (missingCaseIds.length > 0) {
      errors.push(`Missing Testing Strategy Case IDs in test suite: ${missingCaseIds.join(', ')}`);
    }
  }

  const status =
    unjustifiedTouches.length > 0
      ? 'undeclared_touches'
      : unboundedTouches.length > 0
        ? 'glob_unbounded'
        : invalidPath
        ? 'invalid_spec_path'
        : specNotShipped
          ? 'spec_not_shipped'
          : missingRegressionIds.length > 0
            ? 'regression_test_missing'
            : missingCaseIds.length > 0
            ? 'missing_test_case_ids'
            : 'contract_error';

  return result(status, {
    undeclaredTouches,
    unjustifiedTouches,
    unboundedTouches,
    implicitTouches: start ? [] : implicitTouches,
    specEdits,
    missingCaseIds,
    escalations,
    missingRegressionIds,
    resolvedSpecSlices: resolvedSpecSlices.map((s) => ({
      specPath: s.specPath,
      heading: s.heading,
      headingTitle: s.headingTitle,
    })),
  });
}

function usageFail(err, message) {
  err.write(`contract-check: ${message}\n`);
  return 2;
}

export function main(argv = process.argv.slice(2), { out = process.stdout, err = process.stderr } = {}) {
  let values;
  try {
    // Strict: a mistyped flag (`--spec-sorce git`) must be a usage error, never a silent fall-back to the defaults.
    let tokens;
    ({ values, tokens } = parseArgs({
      args: argv,
      options: {
        'repo-root': { type: 'string', default: '' },
        root: { type: 'string', default: '' },
        'issue-file': { type: 'string', multiple: true, default: [] },
        'issue-json': { type: 'string', multiple: true, default: [] },
        'pr-body-file': { type: 'string', default: '' },
        'changed-files': { type: 'string', default: '' },
        base: { type: 'string' },
        phase: { type: 'string', default: 'pr' },
        'spec-source': { type: 'string', default: '' },
        'spec-snapshot': { type: 'string', default: '' },
        'head-snapshot': { type: 'string', default: '' },
        'changed-files-file': { type: 'string', default: '' },
        'no-test-id-check': { type: 'boolean', default: false },
        // P6: the tracker (Architecture § 7, "Linear") and the repo's security_sensitive_globs (exit 8), a JSON array file.
        tracker: { type: 'string', default: 'github' },
        'sensitive-globs-file': { type: 'string', default: '' },
        // Removed (Architecture § 6): still accepted so an old caller's `--tier S` is ignored (CT-IG-23), never a bypass.
        tier: { type: 'string' },
      },
      strict: true,
      allowPositionals: false,
      tokens: true,
    }));
    for (const once of ['phase', 'tracker']) if (tokens.filter((t) => t.kind === 'option' && t.name === once).length > 1) throw new Error(`--${once} given more than once`);
  } catch (e) {
    return usageFail(err, String(e?.message || e).split('\n')[0]);
  }

  const repoRoot = path.resolve(String(values['repo-root'] || values.root || process.cwd()));
  const phase = String(values.phase);
  if (phase !== 'start' && phase !== 'pr') return usageFail(err, `--phase must be start or pr, got ${JSON.stringify(phase)}`);
  if (values['spec-source'] && !['fs', 'git'].includes(values['spec-source'])) return usageFail(err, `--spec-source must be fs or git, got ${JSON.stringify(values['spec-source'])}`);
  if (values['spec-source'] && values['spec-snapshot']) return usageFail(err, `--spec-snapshot and --spec-source ${values['spec-source']} name two spec sources; pass one`);
  const kind = values['spec-snapshot'] ? 'snapshot' : values['spec-source'] || 'fs';

  // A snapshot file: { "<path>": "<text>", ... } or { "files": { ... } }.
  const readSnapshot = (flag) => {
    const snap = JSON.parse(fs.readFileSync(path.resolve(String(values[flag])), 'utf8'));
    const files = snap && typeof snap.files === 'object' && !Array.isArray(snap.files) ? snap.files : snap;
    if (!files || typeof files !== 'object' || Array.isArray(files)) throw new Error('not an object of path -> text');
    return { kind: 'snapshot', files };
  };
  // The PR's own side. A snapshot base has no git or working tree behind it, so at the pr phase the head must be named
  // too: falling back to the working tree would read whatever the caller's cwd holds (Architecture § 8, P3 review).
  let headSnapshot = null;
  if (values['head-snapshot']) {
    if (kind !== 'snapshot') return usageFail(err, '--head-snapshot goes with --spec-snapshot only');
    try { headSnapshot = readSnapshot('head-snapshot'); } catch (e) { return usageFail(err, `--head-snapshot unreadable: ${e?.message || e}`); }
  } else if (kind === 'snapshot' && phase === 'pr') {
    return usageFail(err, '--phase pr with --spec-snapshot needs --head-snapshot: the head is never read from the working tree');
  }
  if (values['changed-files'] && values['changed-files-file']) return usageFail(err, '--changed-files and --changed-files-file name two file lists; pass one');
  const tracker = String(values.tracker);
  if (!TRACKERS.includes(tracker)) return usageFail(err, `--tracker must be ${TRACKERS.join(' or ')}, got ${JSON.stringify(tracker.slice(0, 40))}`);
  // --sensitive-globs-file: the repo's security_sensitive_globs as a JSON array of strings, every entry kept as written
  // (no comment syntax, so an entry such as "#ops/**" is never dropped). An unreadable or malformed file is a usage
  // error, never an empty list: it can only add escalations.
  let sensitiveGlobs = [];
  if (values['sensitive-globs-file']) {
    let parsedGlobs;
    try {
      parsedGlobs = JSON.parse(fs.readFileSync(path.resolve(String(values['sensitive-globs-file'])), 'utf8'));
    } catch (e) {
      return usageFail(err, `--sensitive-globs-file unreadable or not JSON: ${e?.message || e}`);
    }
    if (!Array.isArray(parsedGlobs) || parsedGlobs.some((g) => typeof g !== 'string' || !g.trim())) return usageFail(err, '--sensitive-globs-file must hold a JSON array of non-empty strings');
    sensitiveGlobs = parsedGlobs;
    if (sensitiveGlobs.length > MAX_SENSITIVE_GLOBS || sensitiveGlobs.some((g) => g.length > MAX_GLOB_LENGTH)) return usageFail(err, `--sensitive-globs-file: at most ${MAX_SENSITIVE_GLOBS} globs of at most ${MAX_GLOB_LENGTH} characters`);
  }

  let specSource;
  if (kind === 'snapshot') {
    try {
      specSource = readSnapshot('spec-snapshot');
    } catch (e) {
      return usageFail(err, `--spec-snapshot unreadable: ${e?.message || e}`);
    }
  } else if (kind === 'fs') {
    specSource = { kind: 'fs', root: repoRoot };
  }

  const issueBodies = (values['issue-file'] || []).map((f) => fs.readFileSync(path.resolve(f), 'utf8'));
  const issueContracts = [];
  const recordedBases = new Map(); // sha -> the record
  let unrecorded = 0; // --issue-json files that record no base
  for (const f of values['issue-json'] || []) {
    let parsed;
    try {
      const doc = JSON.parse(fs.readFileSync(path.resolve(f), 'utf8'));
      parsed = readIssueContract(doc);
      // The base start-gate resolved (the default branch's commit), recorded beside the contract.
      if (!parsed.error && doc.base !== undefined) {
        const b = doc.base;
        if (!b || typeof b !== 'object' || typeof b.default_branch !== 'string' || !FULL_SHA_RE.test(String(b.sha ?? ''))) parsed = { error: '`base` must be { default_branch, sha } with a full commit SHA (re-run start-gate.mjs)' };
        else recordedBases.set(b.sha, b);
      } else if (!parsed.error) {
        unrecorded += 1;
      }
    } catch (e) {
      parsed = { error: `unreadable: ${e?.message || e}` };
    }
    if (parsed.error) {
      const res = {
        ok: false, status: 'invalid_issue_json', exitCode: 1, phase, undeclaredTouches: [], implicitTouches: [], missingCaseIds: [],
        resolvedSpecSlices: [], errors: [`--issue-json ${f}: ${parsed.error}`], warnings: [],
      };
      out.write(JSON.stringify(res, null, 2) + '\n');
      err.write(`contract-check: ${res.errors[0]}\n`);
      return 1;
    }
    issueContracts.push(parsed.contract);
  }
  // The base: --base, else the one start-gate recorded in the --issue-json files. Never an assumed branch name: the
  // default branch is not always `main` (review round 2, N1). Needed only to read specs from git or to diff.
  const contractError = (message) => {
    const res = {
      ok: false, status: 'contract_error', exitCode: 1, phase, undeclaredTouches: [], implicitTouches: [], missingCaseIds: [],
      resolvedSpecSlices: [], errors: [message], warnings: [],
    };
    out.write(JSON.stringify(res, null, 2) + '\n');
    err.write(`contract-check: ${message}\n`);
    return 1;
  };
  let base = values.base;
  if (base !== undefined) {
    // A full SHA or refs/... name only, checked before any git call.
    const baseProblem = baseRefProblem(base);
    if (baseProblem) return contractError(`--base ${JSON.stringify(String(base).slice(0, 120))} refused: ${baseProblem}`);
  } else if (recordedBases.size && unrecorded) {
    // § 6: every file must record the same base; one that records none is not "the same" (review round 4 F6).
    return contractError(`${unrecorded} of the --issue-json files record no base while the others do; re-run start-gate.mjs for every issue, or pass --base`);
  } else if (recordedBases.size > 1) {
    // The default branch moved between the start-gate runs (review round 3, n1).
    return contractError(`the --issue-json files record ${recordedBases.size} different bases: the default branch moved between the start-gate runs; re-run start-gate.mjs for every issue (or run start-gate.mjs <n>... --repo <owner/name> --phase pr, which checks them in one run)`);
  } else if (recordedBases.size === 1) {
    const [[sha, record]] = [...recordedBases];
    // A base read from a file is checked against the clone before it is used; an explicit --base stays the caller's.
    const problem = recordedBaseProblem(repoRoot, record, { phase });
    if (problem) return contractError(`the base recorded in the --issue-json file cannot be used: ${problem}; re-run start-gate.mjs <n> --repo <owner/name> in this checkout`);
    base = sha;
  }
  const needBase = kind === 'git' || (phase === 'pr' && !values['changed-files'] && !values['changed-files-file']);
  if (needBase && !base) return usageFail(err, 'no base: pass --base <full SHA or refs/remotes/origin/<default>>, or an --issue-json that start-gate.mjs wrote (it records the default branch\'s commit)');
  if (kind === 'git') specSource = { kind: 'git', root: repoRoot, ref: base };

  const prBody = values['pr-body-file']
    ? fs.readFileSync(path.resolve(String(values['pr-body-file'])), 'utf8')
    : '';
  // --changed-files-file: one path per line, read whole. A caller with a long list passes it this way (a single
  // argument is capped, and a comma-joined list cannot carry a path that holds a comma).
  let changedFiles = values['changed-files']
    ? String(values['changed-files'])
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : null;
  if (values['changed-files-file']) {
    try {
      changedFiles = fs.readFileSync(path.resolve(String(values['changed-files-file'])), 'utf8').split('\n').filter(Boolean);
    } catch (e) {
      return usageFail(err, `--changed-files-file unreadable: ${e?.message || e}`);
    }
  }

  const res = verifyContract({
    repoRoot,
    issueBodies,
    issueContracts,
    changedFiles,
    baseRef: base ?? null,
    prBody,
    checkTestIds: !values['no-test-id-check'],
    phase,
    specSource,
    headSource: kind === 'git' ? { kind: 'git', root: repoRoot, ref: 'HEAD' } : headSnapshot,
    tracker,
    sensitiveGlobs,
  });

  out.write(JSON.stringify(res, null, 2) + '\n');
  for (const w of res.warnings) err.write(`contract-check: warning: ${w}\n`);
  if (!res.ok) {
    for (const e of res.errors) err.write(`contract-check: ${e}\n`);
  }
  return res.exitCode;
}

if (isMainEntry(import.meta.url)) {
  // Exit only once stdout and stderr have drained: process.exit() right after a large write to a pipe drops the tail
  // (engsys#418: Merge Monster's preflight read exactly 65,536 bytes of a 156 KB result).
  exitAfterFlush(main());
}
