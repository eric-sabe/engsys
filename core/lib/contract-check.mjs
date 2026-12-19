#!/usr/bin/env node
// contract-check.mjs — pre-PR and pre-merge contract verification gate.
// Validates `<!-- engsys:issue-meta -->`, enforces `touches` globs (a `### Co-commit justification` section, read from
// GitHub's rendering of the body (#422), clears the paths it names, #387), resolves `spec_refs` via `spec-slice.mjs`,
// and verifies `CT-*` Testing Strategy case IDs.
// Design: docs/specs/engsys-sdd-upgrade.md (NA-SDD-4, CT-SDD-03..CT-SDD-07, #147).

import { hermeticGit as hermeticGitRaw, historyLockedEnv, scrubbedGitEnv } from './git-env.mjs';
// Every git call here runs with fsmonitor and hooks off (engsys#367): worker-run calls this on a worktree a worker has
// just written, and a core.fsmonitor or core.hooksPath it set must not run a command as the operator. Each call also
// gets the history lock (NO_REPLACE below, #442): no replace refs, grafts, shallow file or commit-graph. A call's own
// env is merged over it.
const GIT_HARDEN = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'];
const hermeticGit = (cwd, args, opts = {}) => hermeticGitRaw(cwd, [...GIT_HARDEN, ...args], { ...opts, env: { ...NO_REPLACE(), ...(opts.env ?? {}) } });
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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

// ---------------------------------------------------------------------------------------------
// Co-commit justification (NA-SDD-4 as tightened by #387), read from GitHub's rendering of the PR body (#422)
// ---------------------------------------------------------------------------------------------
//
// The operator chose GitHub's own rendering over parsing the markdown (#422, option C): a file is named only when a
// reader of the PR page sees its path. The merge gate passes `body_html` from pulls/N; the start gate renders the body
// file through GitHub's gfm markdown endpoint. Both hand the HTML in as --pr-body-html-file, so contract-check stays a
// static analyzer (NA-SDD-2). The markdown body alone clears nothing.

/** A heading that opens a justification section: h2 to h4 whose text is "Co-commit justification", any letter case. */
const CO_COMMIT_TITLE = 'co-commit justification';
/**
 * The elements whose text a reader of the PR page sees as ordinary text (#427 review): the markdown GitHub writes for
 * paragraphs, lists, links, emphasis, code, tables and quotes, and the wrappers it adds around headings, code blocks
 * and tables. Text counts only when every element around it is on this list. Any other element, known or not, makes
 * its text name nothing: ruby annotations (`rp`, `rt`), struck text (`s`, `del`, `strike`), collapsed `details`,
 * `section` and the rendering custom elements (`math-renderer`, enrichment), `svg`, `script` and the rest.
 */
const VISIBLE_ELEMENTS = new Set(['p', 'div', 'span', 'a', 'strong', 'em', 'b', 'i', 'code', 'pre', 'ul', 'ol', 'li', 'blockquote',
  'markdown-accessiblity-table', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'br', 'hr', 'img', 'input']);
/**
 * The classes GitHub puts on those elements in ordinary markdown. An element carrying any other class names nothing,
 * so `render-plaintext-hidden`, `sr-only` and the enrichment classes are out.
 */
const VISIBLE_CLASSES = new Set(['notranslate', 'issue-link', 'js-issue-link', 'issue-keyword', 'user-mention', 'team-mention', 'commit-link',
  'contains-task-list', 'task-list-item', 'task-list-item-checkbox', 'highlight', 'snippet-clipboard-content', 'position-relative',
  'overflow-auto', 'markdown-heading', 'heading-element', 'anchor']);
const VISIBLE_CLASS_FORMS = /^(?:pl-[a-z0-9]+|highlight-(?:source|text)-[a-z0-9_.+-]+|tooltipped(?:-(?:n|s|e|w|ne|nw|se|sw))?)$/;
/** Code block languages GitHub replaces with a rendered diagram, map or model: the raw source is hidden. */
const ENRICHED_LANGS = new Set(['mermaid', 'math', 'geojson', 'topojson', 'stl']);
/** Elements with no closing tag. */
const VOID_ELEMENTS = new Set(['br', 'hr', 'img', 'input', 'wbr', 'area', 'base', 'col', 'embed', 'link', 'meta', 'param', 'source', 'track']);
/** Elements whose content is raw text up to their own closing tag. */
const RAW_TEXT_ELEMENTS = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'plaintext']);

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
/** HTML character references in a text node, decoded. Unknown named references stay as written. */
function decodeEntities(s) {
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[A-Za-z][A-Za-z0-9]{0,31});/g, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '�';
    }
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, e) ? NAMED_ENTITIES[e] : m;
  });
}

/**
 * The attributes of a tag that decide whether its text shows: `class`, `lang`, `dir`, `style`, `hidden` and
 * `aria-hidden`, lowercased by name, values decoded. One pass over the tag's text. → { [name]: string }
 */
function tagAttributes(src) {
  const attrs = {};
  let i = 0;
  while (i < src.length) {
    while (i < src.length && /[\s/]/.test(src[i])) i++;
    const start = i;
    while (i < src.length && !/[\s/=>]/.test(src[i])) i++;
    if (i === start) { i++; continue; }
    const name = src.slice(start, i).toLowerCase();
    while (i < src.length && /\s/.test(src[i])) i++;
    let value = '';
    if (src[i] === '=') {
      i++;
      while (i < src.length && /\s/.test(src[i])) i++;
      const q = src[i];
      if (q === '"' || q === "'") {
        const end = src.indexOf(q, i + 1);
        value = src.slice(i + 1, end === -1 ? src.length : end);
        i = end === -1 ? src.length : end + 1;
      } else {
        const vs = i;
        while (i < src.length && !/[\s>]/.test(src[i])) i++;
        value = src.slice(vs, i);
      }
    }
    if (['class', 'lang', 'dir', 'style', 'hidden', 'aria-hidden'].includes(name) && !(name in attrs)) attrs[name] = decodeEntities(value);
  }
  return attrs;
}

/**
 * The tokens of GitHub's sanitized HTML, in order: `{ tag, close, at, attrs }` for an element tag (`at` is the offset
 * of its `<`) and `{ text }` for a
 * decoded text node. Attribute values are never text. Comments and doctype-like `<!...>` and `<?...>` runs are
 * dropped. A `<` that does not start a tag is text. The content of a raw text element (`script`, `style` and the
 * like) is one text node up to its closing tag. One linear pass: each step moves past what it read.
 */
function htmlTokens(html) {
  const s = String(html ?? '');
  const out = [];
  let i = 0;
  let text = '';
  const flush = () => { if (text) { out.push({ text: decodeEntities(text) }); text = ''; } };
  while (i < s.length) {
    const lt = s.indexOf('<', i);
    if (lt === -1) { text += s.slice(i); break; }
    text += s.slice(i, lt);
    if (s.startsWith('<!--', lt)) {
      const end = s.indexOf('-->', lt + 4);
      flush();
      i = end === -1 ? s.length : end + 3;
      continue;
    }
    const m = /^<(\/?)([A-Za-z][A-Za-z0-9-]*)/.exec(s.slice(lt, lt + 64));
    if (!m && (s[lt + 1] === '!' || s[lt + 1] === '?')) {
      const end = s.indexOf('>', lt + 2);
      flush();
      i = end === -1 ? s.length : end + 1;
      continue;
    }
    if (!m) { text += '<'; i = lt + 1; continue; }
    // The tag runs to the first `>` outside a quoted attribute value.
    let j = lt + m[0].length;
    let quote = '';
    for (; j < s.length; j++) {
      const c = s[j];
      if (quote) { if (c === quote) quote = ''; } else if (c === '"' || c === "'") quote = c; else if (c === '>') break;
    }
    flush();
    const tag = m[2].toLowerCase();
    const close = m[1] === '/';
    out.push({ tag, close, at: lt, attrs: close ? {} : tagAttributes(s.slice(lt + m[0].length, j)) });
    i = j + 1;
    if (!close && RAW_TEXT_ELEMENTS.has(tag) && i < s.length) {
      const re = new RegExp(`</${tag}(?![A-Za-z0-9-])`, 'gi');
      re.lastIndex = i;
      const end = tag === 'plaintext' ? null : re.exec(s);
      text = s.slice(i, end ? end.index : s.length);
      flush();
      i = end ? end.index : s.length;
    }
  }
  flush();
  return out;
}

/** Whether an element, by its name and attributes alone, shows its text as ordinary text. */
function showsText(tag, attrs) {
  if (!VISIBLE_ELEMENTS.has(tag)) return false;
  if ('hidden' in attrs || 'style' in attrs || String(attrs['aria-hidden'] ?? '').toLowerCase() === 'true') return false;
  // GitHub writes only dir="auto". Any other direction is the markup form of a bidi embedding (#427 re-review); the
  // value is not trimmed, as a browser does not trim it.
  if ('dir' in attrs && attrs.dir.toLowerCase() !== 'auto') return false;
  if (tag === 'pre' && ENRICHED_LANGS.has(String(attrs.lang ?? '').trim().toLowerCase())) return false;
  return String(attrs.class ?? '').split(/\s+/).every((c) => c === '' || VISIBLE_CLASSES.has(c) || VISIBLE_CLASS_FORMS.test(c));
}

/**
 * The visible text of each justification section in GitHub's HTML of a PR body (#422, #427 review). A section starts
 * after an h2, h3 or h4 whose text is "Co-commit justification" and runs to the next heading of any level. Text counts
 * only when every element open around it shows text (VISIBLE_ELEMENTS, VISIBLE_CLASSES, no enriched `pre`, no `dir` but
 * `auto`); text outside every element names nothing. A heading opens a section only when none of its text was hidden,
 * so one inside a collapsed `details` or any other hidden element opens none. Inline `<code>` outside `<pre>` is kept
 * whole, since a path in backticks may hold a space; one with hidden text or any tag inside names nothing. The input is
 * GitHub's serialization, so every element is closed in order; a closing tag that does not close the innermost open
 * element makes the rest of the document name nothing. `bidi` and `rtl` name the bidi controls and strong right-to-left
 * characters anywhere in the section's source, hidden markup included, and in the top-level element holding its
 * heading: the NAME_CAP lowest code points of each kind, sorted, so an empty list means none.
 * → [{ code: [string], words: [string], bidi: [string], rtl: [string] }]
 */
export function coCommitSectionsFromHtml(html) {
  const src = String(html ?? '');
  const sections = [];
  let cur = null;
  const stack = []; // open elements: { tag, shows }
  let hiddenDepth = 0; // open elements that do not show text
  let preDepth = 0;
  let heading = null; // { level, text, spoiled, depth, scanFrom } while inside an h1 to h6
  let code = null; // { text, spoiled, depth } while inside an inline <code>
  // The bidi scan (#427 re-review) reads the source of each section whole, hidden markup included, and of the
  // top-level element that holds its heading, since a list or quote around the heading sets its direction. `block`
  // keeps what that element's source held before the current heading, read once and kept to NAME_CAP code points of
  // each kind, so a heading copies at most that many. Each source character is read at most twice: once for the
  // block, once for its own section.
  let block = null; // { read, found: { bidi: [cp], rtl: [cp] } }
  const endSection = (end) => { if (cur) { cur.scan.to = end; cur = null; } };
  for (const t of htmlTokens(src)) {
    const visible = stack.length > 0 && hiddenDepth === 0;
    if (t.text !== undefined) {
      if (heading) { if (visible) heading.text += t.text; else heading.spoiled = true; continue; }
      if (code) { if (visible) code.text += t.text; else code.spoiled = true; continue; }
      if (cur && visible) cur.words.push(t.text);
      continue;
    }
    if (code && !(t.close && t.tag === 'code' && stack.length === code.depth)) code.spoiled = true;
    if (!t.close) {
      if (stack.length === 0) block = { read: t.at, found: { bidi: [], rtl: [] } };
      if (/^h[1-6]$/.test(t.tag)) {
        endSection(t.at);
        if (stack.length > 0) {
          scanDirection(src.slice(block.read, t.at), block.found);
          block.read = t.at;
        }
      }
      if (VOID_ELEMENTS.has(t.tag)) continue;
      const shows = showsText(t.tag, t.attrs);
      stack.push({ tag: t.tag, shows });
      if (!shows) hiddenDepth += 1;
      if (t.tag === 'pre') preDepth += 1;
      const h = /^h([1-6])$/.exec(t.tag);
      if (h) heading = { level: Number(h[1]), text: '', spoiled: false, depth: stack.length, scanFrom: t.at, outer: stack.length > 1 ? block.found : null };
      else if (t.tag === 'code' && preDepth === 0 && !code) code = { text: '', spoiled: false, depth: stack.length };
      continue;
    }
    if (VOID_ELEMENTS.has(t.tag)) continue;
    if (stack.length === 0 || stack[stack.length - 1].tag !== t.tag) break; // out of order: nothing after it counts
    if (code && stack.length === code.depth) {
      if (cur && !code.spoiled) cur.code.push(code.text);
      code = null;
    }
    if (heading && stack.length === heading.depth) {
      const title = heading.text.replace(/\s+/g, ' ').trim().toLowerCase();
      if (heading.level >= 2 && heading.level <= 4 && !heading.spoiled && title === CO_COMMIT_TITLE) {
        const outer = heading.outer ?? { bidi: [], rtl: [] };
        cur = { code: [], words: [], scan: { from: heading.scanFrom, to: src.length, found: { bidi: [...outer.bidi], rtl: [...outer.rtl] } } };
        sections.push(cur);
      }
      heading = null;
    }
    const e = stack.pop();
    if (!e.shows) hiddenDepth -= 1;
    if (e.tag === 'pre') preDepth -= 1;
  }
  for (const sec of sections) {
    scanDirection(src.slice(sec.scan.from, sec.scan.to), sec.scan.found);
    sec.bidi = sec.scan.found.bidi.map(codePointName);
    sec.rtl = sec.scan.found.rtl.map(codePointName);
    delete sec.scan;
  }
  return sections;
}

/**
 * The bidirectional control characters (#427 re-review): exactly the Unicode Bidi_Control property, U+061C, U+200E,
 * U+200F, U+202A to U+202E and U+2066 to U+2069. A control keeps acting to the end of its paragraph, wherever it sits.
 */
const BIDI_CONTROL = /\p{Bidi_Control}/u;
/**
 * Strong right-to-left characters (#427 re-review M1): the ranges Unicode gives right-to-left by default (Hebrew,
 * Arabic, Syriac, Thaana, NKo and the rest through U+08FF, the Hebrew and Arabic presentation forms, and the
 * right-to-left blocks of plane 1). JavaScript has no Bidi_Class escape. These ranges hold every code point whose
 * Bidi_Class is R or AL in Unicode 15 except U+200F, which BIDI_CONTROL catches, and also some marks and digits that
 * are not strong: those fail closed. One such letter can turn a `dir="auto"` list right to left and move a path's
 * punctuation, as `.github/x.yml` drawn as `github/x.yml.`.
 */
const STRONG_RTL = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;
const DIRECTION_CHARS = new RegExp(`${BIDI_CONTROL.source}|${STRONG_RTL.source}`, 'gu');

/** How many code points of each kind a section keeps: the hints print eight, and a ninth says there are more. */
const NAME_CAP = 9;

/** Add a code point to a sorted list that keeps the NAME_CAP lowest, each once. At most NAME_CAP steps. */
function keepLowest(list, cp) {
  if (list.includes(cp) || (list.length === NAME_CAP && cp > list[NAME_CAP - 1])) return;
  let i = list.length;
  while (i > 0 && list[i - 1] > cp) i--;
  list.splice(i, 0, cp);
  if (list.length > NAME_CAP) list.pop();
}

/**
 * Add the bidi controls and strong right-to-left characters in a run of HTML source, its character references
 * decoded, to `found` ({ bidi: [cp], rtl: [cp] }, each kept by keepLowest). Linear in the run.
 */
function scanDirection(source, found) {
  const decoded = source
    .replace(/&#(?:[xX]([0-9a-fA-F]{1,6})|([0-9]{1,7}));?/g, (m, hex, dec) => {
      const cp = hex !== undefined ? parseInt(hex, 16) : parseInt(dec, 10);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    })
    .replace(/&(rlm|lrm);?/gi, (m, e) => (e.toLowerCase() === 'rlm' ? '\u200F' : '\u200E'));
  for (const [ch] of decoded.matchAll(DIRECTION_CHARS)) keepLowest(BIDI_CONTROL.test(ch) ? found.bidi : found.rtl, ch.codePointAt(0));
}

/** A code point as `U+XXXX`. */
const codePointName = (cp) => `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;

/** Characters as sorted `U+XXXX` names, each once. */
function codePointNames(chars) {
  return [...new Set(chars.map((ch) => ch.codePointAt(0)))].sort((a, b) => a - b).map(codePointName);
}

/** The bidirectional control characters in a text, as sorted `U+XXXX` names. → [string] */
export function bidiControls(text) {
  return codePointNames([...String(text).matchAll(/\p{Bidi_Control}/gu)].map((m) => m[0]));
}

/** A path as the touches check compares it: forward slashes, no leading `./`. */
const normPath = (p) => String(p).replace(/\\/g, '/').replace(/^\.\//, '');

/**
 * The paths the justification sections of a PR body's GitHub HTML name (#387, #422): each inline code element whole,
 * and each word of the rest of the visible text with surrounding brackets, parentheses, braces, angle brackets, quotes,
 * asterisks, tildes and trailing punctuation taken off. Exact strings, case-sensitive, normalized as normPath; a glob,
 * a short name or a relative name names only itself. A section holding a bidirectional control character or a
 * strong right-to-left character names nothing. → Set
 */
export function coCommitNamedPaths(html) {
  return namedInSections(coCommitSectionsFromHtml(html));
}

function namedInSections(sections) {
  const names = new Set();
  for (const { code, words, bidi, rtl } of sections) {
    if (bidi.length > 0 || rtl.length > 0) continue;
    for (const c of code) {
      const t = c.replace(/\s+/g, ' ').trim();
      if (t) names.add(normPath(t));
    }
    for (const w of words.join(' ').split(/\s+/)) {
      const t = w.replace(/^[([{<"'*~]+/, '').replace(/[)\]}>"'*~,;:.!?]+$/, '');
      if (t) names.add(normPath(t));
    }
  }
  return names;
}

/** Whether a PR body's GitHub HTML has a justification section with visible text. */
export function hasCoCommitJustification(html) {
  return coCommitSectionsFromHtml(html).some((s) => [...s.code, ...s.words].join('').replace(/[\s\p{Cf}]/gu, '').length > 0);
}

/**
 * Split undeclared touches by the co-commit justification in a PR body's GitHub HTML (NA-SDD-4 as tightened by #387,
 * read from the rendering by #422): a path is cleared only when a section names it exactly. With no HTML (null or
 * undefined) nothing is cleared. A section holding a bidirectional control character or a strong right-to-left
 * character names nothing, and the first hints name the characters by code point. → { cleared: [path], unjustified: [path], hints: [string] }
 */
export function justifyUndeclaredTouches(undeclared, html) {
  const sections = html == null ? [] : coCommitSectionsFromHtml(html);
  const names = namedInSections(sections);
  const cleared = [];
  const unjustified = [];
  for (const f of undeclared) (names.has(normPath(f)) ? cleared : unjustified).push(f);
  // Each section keeps its NAME_CAP lowest code points, so the union holds the eight lowest of all, and more than
  // eight in the union means more than eight in all.
  const listed = (key) => {
    const all = [...new Set(sections.flatMap((sec) => sec[key]))].sort((a, b) => parseInt(a.slice(2), 16) - parseInt(b.slice(2), 16));
    return all.length > 8 ? `${all.slice(0, 8).join(', ')} and more` : all.join(', ');
  };
  const hints = [];
  if (sections.some((sec) => sec.bidi.length > 0)) {
    hints.push(`A ### Co-commit justification section holds bidirectional control characters (${listed('bidi')}), which can make the page show a path in another order than the check reads it, so that section names nothing; remove them.`);
  }
  if (sections.some((sec) => sec.rtl.length > 0)) {
    hints.push(`A ### Co-commit justification section holds right-to-left letters (${listed('rtl')}), which can turn the section right to left and move a path's punctuation, so that section names nothing; write it in left-to-right text only.`);
  }
  return { cleared, unjustified, hints: [...hints, ...nearMissHints(unjustified, names)] };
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
 * The diff's added lines, for the regression-id rule. Returns { lines } or { error }. Never throws.
 *   - git base and HEAD (start-gate --phase pr, the CLI): `git diff -U0 <merge-base> HEAD` against each merge base,
 *     read from re-hashed objects only (`verifiedLines()`, from verifiedDiffs), an error when they do not re-hash; a
 *     line counts only if it is added against every merge base;
 *   - a git base and a working-tree head (worker-run: uncommitted edits on the frozen head): `git diff -U0 <ref>` for
 *     tracked files, and every line of each untracked regular file in `changedFiles` (inside the repo, no symlink,
 *     at most MAX_UNTRACKED_BYTES; a larger one adds nothing, which can only fail the rule). This diff reads the
 *     base side's blobs from the clone's store unchecked: the head side is the worker's own working tree, where it
 *     can add any line, so a forged base blob gives it nothing it lacks (#502);
 *   - otherwise there is no diff to read.
 */
function readAddedLines(repoRoot, { baseRef, source, head, changedFiles, verifiedLines }) {
  const opts = { stdio: ['ignore', 'pipe', 'pipe'], env: NO_REPLACE(), maxBuffer: MAX_DIFF_BUFFER };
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
      // Read from re-hashed objects only, the changed files' blobs included (#502): a forged blob on the diff path
      // could add a CT-* line.
      const d = verifiedLines();
      if (d.problem) return { error: `objects_unverified: ${d.problem}` };
      // A line counts only if it is added against every merge base (#502 review): with several merge bases (a
      // criss-cross history), a line one of them already holds is not new in this branch.
      const [first = [], ...rest] = d.perBase.map((t) => new Set(addedLinesOf(t)));
      return { lines: [...first].filter((l) => rest.every((set) => set.has(l))) };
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
    hermeticGit(root, ['symbolic-ref', '-q', ref], { stdio: ['ignore', 'pipe', 'pipe'], env: NO_REPLACE() });
    return `${ref} is a symbolic ref`;
  } catch {
    // not symbolic: as it must be
  }
  let tip;
  let head;
  try {
    tip = hermeticGit(root, ['show-ref', '--verify', '--hash', ref], { stdio: ['ignore', 'pipe', 'pipe'], env: NO_REPLACE() }).trim();
    head = hermeticGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { stdio: ['ignore', 'pipe', 'pipe'], env: NO_REPLACE() }).trim();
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
// No replace refs, no grafts file and no commit-graph (review-435 M1 and round 2 N1): each can move the merge base of
// `<base>...HEAD` past a commit. Built per call over this process's environment, so hermeticGit keeps any GIT_CONFIG_*
// entries it inherits and these are appended after them.
const NO_REPLACE = () => {
  const own = historyLockedEnv(process.env);
  // GIT_TEST_COMMIT_GRAPH is undefined here, so hermeticGit's merge drops the inherited one (#442).
  return { ...Object.fromEntries(Object.entries(own).filter(([k]) => /^GIT_(NO_REPLACE_OBJECTS|GRAFT_FILE|SHALLOW_FILE|CONFIG_(COUNT|KEY_\d+|VALUE_\d+|PARAMETERS))$/.test(k))), GIT_TEST_COMMIT_GRAPH: undefined };
};

/**
 * Run the shared helper git-verify-objects.sh (the pre-push guard carries a copy of it) in `repoRoot`. Returns
 * { out } on exit 0, else { rc, problem } with the helper's one-line reason. git does not re-hash a loose object it
 * reads (#447, #502): a forged root tree or subtree changes a diff's file list, a forged ancestor commit that names an
 * extra parent moves the merge base past an undeclared file, and a forged blob or tree on a file's path changes its
 * text. The helper re-hashes every object the answer depends on, with the history lock on, and reads the answer from
 * the re-hashed objects alone, so an object swapped in after the re-hash is not read either. Its git commands run no
 * hook.
 */
const VERIFY_OBJECTS = fileURLToPath(new URL('./git-verify-objects.sh', import.meta.url));
function runVerifyObjects(repoRoot, args, maxBuffer = MAX_DIFF_BUFFER, encoding = 'utf8') {
  try {
    const out = execFileSync('bash', [VERIFY_OBJECTS, ...args], { cwd: repoRoot, env: { ...scrubbedGitEnv(process.env), ...NO_REPLACE() }, stdio: ['ignore', 'pipe', 'pipe'], encoding, maxBuffer });
    return { out };
  } catch (e) {
    if (e?.code === 'ENOBUFS') return { rc: 2, tooLarge: true, problem: `its output is larger than ${maxBuffer} bytes` };
    const why = String(e?.stderr ?? '').trim().split('\n')[0].replace(/^git-verify-objects: /, '');
    return { rc: typeof e?.status === 'number' ? e.status : 2, problem: why || `git-verify-objects.sh failed: ${String(e?.message || e).split('\n')[0]}` };
  }
}

/**
 * For each group of options, `git diff <options> <merge-base> <head> --` against each merge base of `baseRef` and
 * `head`, all read from one set of re-hashed objects (#447, #502). `blobs` re-hashes the changed files' blobs, for a
 * reader of their content. Returns { outs }, where outs[g] holds group g's diff against each merge base in turn, or
 * { problem }. `baseRef` must already have passed baseRefProblem.
 */
export function verifiedDiffs(repoRoot, baseRef, head, groups, { blobs = false } = {}) {
  const r = runVerifyObjects(repoRoot, ['diff', ...(blobs ? ['--blobs'] : []), '--per-base', baseRef, head, ...groups.flatMap((g) => ['--', ...g])], MAX_DIFF_BUFFER, 'buffer');
  if (r.problem) return { problem: r.problem };
  // --per-base: a line with the number of merge bases, then each group's diff against each of them, each after a line
  // that gives its length in bytes.
  const bad = { problem: 'git-verify-objects.sh printed a diff this check cannot read' };
  let at = 0;
  const line = () => {
    const nl = r.out.indexOf(0x0a, at);
    if (nl < 0) return null;
    const n = Number(r.out.subarray(at, nl).toString('latin1'));
    at = nl + 1;
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  };
  const bases = line();
  if (!bases) return bad;
  const outs = [];
  for (let g = 0; g < groups.length; g++) {
    const each = [];
    for (let i = 0; i < bases; i++) {
      const len = line();
      if (len === null || at + len > r.out.length) return bad;
      each.push(r.out.subarray(at, at + len).toString('utf8'));
      at += len;
    }
    outs.push(each);
  }
  return { outs };
}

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

/** The commit id or name of an accepted base (or `HEAD`) for the helper, read with replace refs off. Throws spec_source_error. */
function resolveCommitish(root, ref) {
  // A full ref name is looked up exactly (show-ref --verify does no DWIM), never through rev-parse's search order.
  if (!ref.startsWith('refs/')) return ref;
  try {
    const id = hermeticGit(root, ['show-ref', '--verify', '--hash', ref], { stdio: ['ignore', 'pipe', 'pipe'], env: NO_REPLACE() }).trim();
    if (!FULL_SHA_RE.test(id)) throw new Error(`no object for ${ref}`);
    return id;
  } catch (e) {
    throw coded('spec_source_error', `cannot read ${ref} in ${root}: ${String(e?.stderr || e?.message || e).trim().split('\n')[0]}`);
  }
}

/**
 * Read a spec's text from a SpecSource: `{kind:'fs',root}`, `{kind:'git',root,ref}` or `{kind:'snapshot',files}`.
 * A git `ref` is a full commit SHA, a fully qualified `refs/...` name or `HEAD`. The commit, its root tree, each tree
 * on the spec's path and the spec's blob are re-hashed, and the entry and its text are read from those objects alone
 * (git-verify-objects.sh show, #502), so a forged tree or blob in the clone's store cannot supply the spec's text.
 * Throws an error whose `code` is `invalid_spec_path`, `spec_not_on_base`, `objects_unverified` or `spec_source_error`.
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
    // <mode> <type> <id>TAB<path>NUL, then the blob's text; nothing when the path is not in the commit.
    const r = runVerifyObjects(root, ['show', resolveCommitish(root, ref), p], MAX_SPEC_BYTES * 2 + 4096);
    if (r.tooLarge) throw coded('spec_source_error', `${p} at ${ref} is larger than ${MAX_SPEC_BYTES} bytes`);
    if (r.rc === 1) throw coded('objects_unverified', `${p} at ${ref}: ${r.problem}`);
    if (r.problem) throw coded('spec_source_error', `cannot read ${ref}:${p} in ${root}: ${r.problem}`);
    const nul = r.out.indexOf('\0');
    const rec = nul < 0 ? '' : r.out.slice(0, nul);
    if (!rec || rec.slice(rec.indexOf('\t') + 1) !== p) throw coded('spec_not_on_base', `spec is not at ${ref}: ${p}`);
    const [mode, type] = rec.slice(0, rec.indexOf('\t')).split(' ');
    if (mode !== '100644' || type !== 'blob') throw coded('invalid_spec_path', `${p} at ${ref} has mode ${mode}, not a regular file (100644)`);
    const text = r.out.slice(nul + 1);
    if (Buffer.byteLength(text) > MAX_SPEC_BYTES) throw coded('spec_source_error', `${p} at ${ref} is larger than ${MAX_SPEC_BYTES} bytes`);
    return text;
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
  issueNumbers = [],
  changedFiles = null,
  baseRef = null,
  prBody = '',
  prBodyHtml = null,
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
      const num = /^[1-9][0-9]{0,9}$/.test(String(issueNumbers[idx] ?? '')) ? Number(issueNumbers[idx]) : null;
      metas.push({ label: `Issue-json[${idx + 1}]`, num, meta: c.meta, bugSpec: c.bugSpec ?? null, ignored: Array.isArray(c.ignored) ? c.ignored : [] });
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
  const bugRefOwners = new Map(); // #496: ref -> the bugs on the spec route that cite it, whose number its issues: must list
  let bugSpecNotCited = false;
  const escalations = [];
  // Glob work is bounded per check (#378): one meter for the touches overlap, one for the diff, one for touches matching.
  const meters = { touches: globBudget(), diff: globBudget(), match: globBudget(), justify: globBudget() };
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
        if (meta.track === 'bug') bugRefOwners.set(r, [...(bugRefOwners.get(r) ?? []), { num: m.num ?? null }]);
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
  let objectsProblem = null; // set when the objects of base...HEAD do not re-hash (#447): no diff of it is read
  // The PR's own side: HEAD for a git base, else the working tree.
  const head = headSource ?? (source.kind === 'git' ? { kind: 'git', root: source.root, ref: 'HEAD' } : { kind: 'fs', root: repoRoot });
  // Every diff of base...HEAD this check reads comes from one call of git-verify-objects.sh, read from re-hashed
  // objects only (#447, #502): the file list, the same list NUL-separated for a bug's sensitive paths, and the -U0
  // diff (with the changed files' blobs re-hashed) for the regression-id rule. Asked for once, on first use.
  const branchDiffable = !start && Boolean(baseRef) && !baseRefProblem(baseRef);
  const wantNames = branchDiffable && !Array.isArray(changedFiles);
  const wantNamesZ = wantNames && bugIssues.length > 0;
  const wantLines = branchDiffable && bugIssues.some((m) => m.bugSpec) && !Array.isArray(addedLines)
    && !(source.kind === 'git' && head?.kind === 'fs' && Array.isArray(changedFiles));
  let branch = null;
  const branchDiff = (which) => {
    if (!branch) {
      const kinds = [wantNames && 'names', wantNamesZ && 'namesZ', wantLines && 'lines'].filter(Boolean);
      const groups = { names: ['--name-only', '--no-renames', '-z'], namesZ: ['--name-only', '--no-renames', '-z'], lines: DIFF_FLAGS };
      const d = verifiedDiffs(repoRoot, baseRef, 'HEAD', kinds.map((k) => groups[k]), { blobs: wantLines });
      branch = d.problem ? { problem: d.problem } : Object.fromEntries(kinds.map((k, i) => [k, d.outs[i]]));
    }
    // A file list is the union over the merge bases (a path changed against any of them is a change); the added lines
    // are taken per merge base, for readAddedLines.
    if (branch.problem) return { problem: branch.problem };
    return which === 'lines' ? { perBase: branch.lines } : { out: branch[which].join('') };
  };
  if (!start) {
    files = changedFiles;
    if (!Array.isArray(files) && baseRefProblem(baseRef)) {
      // Never hand git an option-like or short ref: `--output=<path>` would write a file, a short name can be shadowed.
      errors.push(`invalid base ref ${JSON.stringify(String(baseRef).slice(0, 120))}: ${baseRefProblem(baseRef)}`);
      files = [];
    } else if (!Array.isArray(files)) {
      // --no-renames: both paths of a rename, as preflight lists them (previous_filename), so the gates agree (#407 M1);
      // -z: the names group is NUL-separated (#528).
      const d = branchDiff('names');
      if (d.problem) {
        objectsProblem = d.problem;
        errors.push(`objects_unverified: ${objectsProblem}. The undeclared-touch check reads ${baseRef}...HEAD from this clone's object store, which does not hold what those ids name, so it is not run; the CI guard, on a fresh checkout, still applies. Check the store with git fsck, or run the check in a fresh clone.`);
        files = [];
      } else {
        // NUL-separated (#528 review): a newline-separated list C-quotes an unusual path (`".github/workflows/\303\251.yml"`),
        // which then matches no tripwire or glob and could be cleared by naming the quoted form. The union over the merge
        // bases may list a path once per base: each is kept once.
        files = [...new Set(d.out.split('\0').filter(Boolean))];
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
      if (!Array.isArray(changedFiles) && baseRef && !baseRefProblem(baseRef) && !objectsProblem) {
        const d = branchDiff('namesZ');
        if (d.problem) errors.push(`objects_unverified: could not list ${baseRef}...HEAD without rename detection in ${repoRoot}: ${d.problem}`);
        else paths = d.out.split('\0').filter(Boolean);
      }
      const others = metas.filter((m) => !bugIssues.includes(m)).flatMap(({ meta }) => (Array.isArray(meta.touches) ? meta.touches : []));
      for (const { label, meta } of bugIssues) {
        const own = Array.isArray(meta.touches) ? meta.touches : [];
        // A glob that cannot be checked (#378) counts the path as this bug's: it is checked, never skipped.
        const mine = paths.filter((f) => matchesTouchesGlobs(f, own, { ifUnbounded: true, meter: meters.match }) || !matchesTouchesGlobs(f, others, { ifUnbounded: false, meter: meters.match }));
        for (const h of pathEscalations(mine, sensitiveGlobs, { meter: meters.diff })) escalations.push({ issue: label, source: 'diff', ...h });
      }
    }
    // NA-SDD-4 as tightened by #387: a co-commit justification clears only the paths it names, read from GitHub's
    // rendering of the body (#422). The markdown body alone clears nothing.
    const named = justifyUndeclaredTouches(undeclaredTouches, prBodyHtml);
    // #515 (operator decision, 2026-12-18): a justification never clears a sensitive path, on any route. A tripwire
    // path (tripwire-paths.mjs) or a security_sensitive_globs entry must be in an issue's operator-approved touches.
    // A sensitive path is reported on its own, named or not, since naming it cannot help; the rest keep the usual rule.
    const sensitive = new Map(pathEscalations(undeclaredTouches, sensitiveGlobs, { meter: meters.justify }).map((h) => [normPath(h.path), h]));
    const refused = undeclaredTouches.filter((f) => sensitive.has(normPath(f)));
    const cleared = named.cleared.filter((f) => !sensitive.has(normPath(f)));
    const ordinary = named.unjustified.filter((f) => !sensitive.has(normPath(f)));
    const unjustified = [...ordinary, ...refused];
    const hints = named.hints;
    unjustifiedTouches = unjustified;
    if (refused.length > 0) {
      const which = refused.slice(0, 20).map((f) => { const h = sensitive.get(normPath(f)); return `\`${normPath(f)}\` (${h.unbounded ? `${h.unbounded}; ` : ''}${h.tw ?? `security_sensitive_globs: ${h.glob}`})`; }).join(', ');
      errors.push(`sensitive_path_not_declared: an undeclared sensitive path, which a co-commit justification cannot clear: ${which}${refused.length > 20 ? `, and ${refused.length - 20} more` : ''}. Add it to the issue's touches in a new operator contract comment, or take it out of the diff.`);
    }
    if (ordinary.length > 0) {
      const section = prBodyHtml != null && coCommitSectionsFromHtml(prBodyHtml).length > 0;
      // The paths to copy, in backticks, and what the body came near (#407 review M2); both capped, so the message stays bounded.
      const copy = ordinary.slice(0, 50).map((f) => `\`${normPath(f)}\``).join(', ') + (ordinary.length > 50 ? `, and ${ordinary.length - 50} more` : '');
      const noHtml = prBodyHtml == null && String(prBody ?? '').trim()
        ? ' The markdown body alone clears nothing: pass GitHub\'s rendering of it with --pr-body-html-file (start-gate.mjs and the merge gate do this).'
        : '';
      errors.push(
        `Undeclared file touches outside engsys:issue-meta \`touches\` globs${section ? ' that the ### Co-commit justification section does not name' : ''}: ${ordinary.join(', ')}.${noHtml} If they are intentional, name each one, exactly as the diff lists it (for example \`path/to/file\` in backticks), with the reason, in a ### Co-commit justification section of the PR body, and pass that body to the check with --pr-body-file <file> (start-gate.mjs <n>... --phase pr --pr-body-file <file>; the merge gate passes the PR's own body): a check given the body permits them, one given no body still lists them as undeclared. Write these exact paths in the section: ${copy}.${hints.length ? ` ${hints.slice(0, 20).join(' ')}` : ''} A short name, a relative name or "and its test" names nothing.`,
      );
    }
    if (cleared.length > 0) {
      warnings.push(`Undeclared file touches permitted via ### Co-commit justification: ${cleared.join(', ')}`);
    }
  }

  const resolvedSpecSlices = [];
  const requiredCaseIds = new Set();
  let invalidPath = false;
  // A git spec read re-hashes its objects (#502), so each (ref, path) is read once per check: its text or its error.
  const specReads = new Map();
  const readSpecOnce = (src, sp) => {
    if (src.kind !== 'git') return readSpec(src, sp);
    const key = `${src.root}\0${src.ref}\0${sp}`;
    if (!specReads.has(key)) {
      try { specReads.set(key, { text: readSpec(src, sp) }); } catch (e) { specReads.set(key, { error: e }); }
    }
    const r = specReads.get(key);
    if (r.error) throw r.error;
    return r.text;
  };

  for (const ref of allRefs) {
    try {
      const { specPath, heading } = parseSpecRef(ref);
      // A schema 2 ref is read at the base (its tier and CT-* ids must not come from the PR's own edit). A schema 1
      // ref is resolved from the PR's side, as before P3 (Architecture § 6 "Versioning": a trusted schema 1 issue
      // behaves exactly as before), so a legacy issue citing a spec its own branch adds still passes (review round 2,
      // G2-N1).
      const text = readSpecOnce(start || strictRefs.has(ref) ? source : head, specPath);
      // #496: a bug on the spec route builds only from a spec written for it, so the cited spec's `issues:` (read at the
      // base) must list the bug's number. A caller that passes no number cannot be checked, and says so.
      for (const { num } of bugRefOwners.get(ref) ?? []) {
        const listed = parseSpecFrontmatter(text).frontmatter.issues;
        if (num === null) {
          if (!warnings.includes('spec_issues_unchecked')) warnings.push('spec_issues_unchecked');
        } else if (!(Array.isArray(listed) && listed.some((x) => String(x).trim() === String(num)))) {
          bugSpecNotCited = true;
          fail('bug_spec_not_cited', `#${num} is a bug citing ${specPath}, whose issues: list does not name #${num}; a bug builds only from a spec written for it. Run /spec #${num}.`);
        }
      }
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
      } else if (e?.code === 'objects_unverified') {
        errors.push(`objects_unverified: spec_ref "${ref}": ${e.message}. The spec is read from this clone's object store, which does not hold what those ids name, so its text is not used; the CI guard, on a fresh checkout, still applies.`);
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
        tier = parseSpecFrontmatter(readSpecOnce(source, sp)).frontmatter.tier;
      } catch {
        continue; // absent or unreadable: reported by the ref loop above
      }
      if (tier !== 'S') continue;
      let why = null;
      if (!changed.has(sp)) {
        why = 'the diff does not change it';
      } else {
        try {
          const { frontmatter, body } = parseSpecFrontmatter(readSpecOnce(head, sp));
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
        before = readSpecOnce(source, sp);
      } catch (e) {
        before = null; // new in this PR (spec_not_on_base), or unreadable: an edit either way
      }
      if (!citedPaths.has(sp) || before === null) { specEdits.push(sp); continue; }
      let after;
      try { after = readSpecOnce(head, sp); } catch { specEdits.push(sp); continue; } // deleted or unreadable
      if (specEditView(before) !== specEditView(after)) specEdits.push(sp);
    }
    specEdits.sort();
  }

  if (escalations.length) {
    const named = escalations.slice(0, 5).map((x) => `${x.path} (${x.unbounded ? `${x.unbounded}; ` : ''}${x.tw ?? `security_sensitive_globs: ${x.glob}`}, ${x.source})`);
    // #496: name each issue as #<n> and fill the number into the next step (G5's route); an issue whose number the
    // caller did not pass keeps its input label and the placeholder.
    const numOf = new Map(metas.map((m) => [m.label, m.num ?? null]));
    const who = [...new Set(escalations.map((x) => (numOf.get(x.issue) ? `#${numOf.get(x.issue)}` : x.issue)))];
    const next = [...new Set(escalations.map((x) => `/spec #${numOf.get(x.issue) ?? '<n>'}`))].join(', ');
    fail('bug_spec_escalate', `${who.join(', ')}: a bug spec cannot cover a sensitive path: ${named.join(', ')}${escalations.length > 5 ? `, and ${escalations.length - 5} more` : ''}. Run ${next} to write a Tier M spec on ${who.length > 1 ? 'each issue' : 'this issue'}.`);
  }

  // Bug regression test (Architecture § 6): at --phase pr, each bug spec's CT-* id appears in an added line of the diff,
  // in any file. A removed line or a context line does not count. With no diff to read the rule fails closed, unless the
  // caller turned test-id checks off (mm-preflight, which reads no head commit until P9): then it says so in `warnings`.
  const missingRegressionIds = [];
  const withSpec = bugIssues.filter((m) => m.bugSpec);
  if (!start && withSpec.length) {
    const read = Array.isArray(addedLines) ? { lines: addedLines } : readAddedLines(repoRoot, { baseRef, source, head, changedFiles, verifiedLines: () => branchDiff('lines') });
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
        : bugSpecNotCited
        ? 'bug_spec_not_cited'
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
        'pr-body-html-file': { type: 'string', default: '' },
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
  const issueNumbers = []; // each --issue-json file's issue number, for the messages that name it (#496)
  const recordedBases = new Map(); // sha -> the record
  let unrecorded = 0; // --issue-json files that record no base
  for (const f of values['issue-json'] || []) {
    let parsed;
    try {
      const doc = JSON.parse(fs.readFileSync(path.resolve(f), 'utf8'));
      parsed = readIssueContract(doc);
      if (!parsed.error) issueNumbers.push(doc.number);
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
  // --pr-body-html-file (#422): GitHub's rendering of the PR body, the only input a co-commit justification is read from.
  const prBodyHtml = values['pr-body-html-file']
    ? fs.readFileSync(path.resolve(String(values['pr-body-html-file'])), 'utf8')
    : null;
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
    issueNumbers,
    changedFiles,
    baseRef: base ?? null,
    prBody,
    prBodyHtml,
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
