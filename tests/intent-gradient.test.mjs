// intent-gradient.test.mjs — static checks for SPEC-2026-INTENT-GRADIENT
// (docs/specs/intent-gradient-universal-specs.md). Test titles carry their CT-IG-NN id.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSpecFrontmatter, sliceSpecHeading, validateSpecFrontmatter } from '../core/lib/spec-slice.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SPEC = 'docs/specs/intent-gradient-universal-specs.md';
const TEMPLATES = path.join(ROOT, 'core', 'templates');

// Product § 1: the `##` headings of each kind's template, in order.
const HEADINGS = {
  'spec-spike.md.tmpl': ['Question', 'Answered when', 'If built for real', 'Log', 'Next step', 'Outcome'],
  'spec-proto.md.tmpl': [
    'Hypothesis', 'Demo audience and data', 'The demo path', 'Faked', 'Kill / keep criteria',
    'Containment obligations', 'Shortcut ledger (generated)', 'Smoke evidence', 'Log', 'Next step',
    'Decision log', 'Outcome',
  ],
  'spec-small.md.tmpl': ['Goal', 'Context and decisions', 'Change', 'Verification', 'Outcome'],
};
const TIER = { 'spec-spike.md.tmpl': 'X', 'spec-proto.md.tmpl': 'P', 'spec-small.md.tmpl': 'S', 'spec-mini.md.tmpl': 'M', 'spec-full.md.tmpl': 'L' };
const FIXTURE = { YEAR: '2026', SLUG_UPPER: 'FIXTURE-A', SLUG: 'fixture-a', DATE: '2026-12-04', TITLE: 'Fixture', ISSUE: '12', OWNER: 'eric' };
// Architecture § 5 marker pattern; the template prose may only write the non-matching `PROTO(<slug>):`.
const MARKER_RE = /(^|[^A-Za-z0-9_])PROTO\s*\([a-z0-9][a-z0-9-]*\)\s*:\s+\S/i;

function headingsOf(text) {
  const out = [];
  let inFence = false;
  for (const line of text.split('\n')) {
    if (/^```/.test(line.trim())) inFence = !inFence;
    const h = !inFence && line.match(/^## (.+?)\s*$/);
    if (h) out.push(h[1]);
  }
  return out;
}

const fill = (text) => text.replace(/\{\{([A-Z_]+)\}\}/g, (m, k) => (k in FIXTURE ? FIXTURE[k] : m));

describe('SPEC-2026-INTENT-GRADIENT templates (#317)', () => {
  const files = fs.readdirSync(TEMPLATES).filter((f) => /^spec-.*\.md\.tmpl$/.test(f)).sort();

  it('CT-IG-08: the five spec templates exist', () => {
    assert.deepEqual(files, Object.keys(TIER).sort());
  });

  it('CT-IG-08: the expected headings are the ones Product § 1 lists', () => {
    const product = sliceSpecHeading(`${SPEC}#Four commands`, null, { repoRoot: ROOT, includeAnchors: false }).section;
    for (const [file, headings] of Object.entries(HEADINGS)) {
      assert.ok(product.includes(`\`${file}\`: ${headings.join(', ')}`), `${file}: ${headings.join(', ')}`);
    }
  });

  for (const file of Object.keys(TIER)) {
    it(`CT-IG-08: ${file} ends with ## Outcome, has its kind's headings, block-list anchors, and a valid filled frontmatter`, () => {
      const text = fs.readFileSync(path.join(TEMPLATES, file), 'utf8');
      const headings = headingsOf(text);
      if (HEADINGS[file]) assert.deepEqual(headings, HEADINGS[file]);
      assert.equal(headings.at(-1), 'Outcome', `${file} must end with ## Outcome`);
      const outcome = text.slice(text.lastIndexOf('\n## Outcome'));
      assert.equal(outcome.split('\n').slice(2).filter((l) => l.trim()).length, 1, `${file}: Outcome holds one placeholder line and nothing after it`);

      const fmText = text.split('\n---\n')[0];
      if (/non_negotiable_anchors/.test(fmText) || ['M', 'L'].includes(TIER[file])) {
        assert.match(fmText, /^non_negotiable_anchors:\n(  - "[^"\n]+"\n?)+/m, `${file}: anchors in block-list form`);
      }

      const filled = fill(text);
      assert.doesNotMatch(filled, /\{\{[A-Z_]+\}\}/, `${file}: every placeholder is in the fixture`);
      const { frontmatter, warnings } = parseSpecFrontmatter(filled);
      assert.deepEqual(warnings, [], `${file}: frontmatter parses cleanly`);
      assert.equal(frontmatter.tier, TIER[file]);
      assert.deepEqual(validateSpecFrontmatter(frontmatter), { ok: true, errors: [], warnings: [] }, file);

      for (const line of text.split('\n')) assert.doesNotMatch(line, MARKER_RE, `${file}: writes the marker only as PROTO(<slug>):`);
      if (['X', 'P', 'S'].includes(TIER[file])) assert.ok(text.includes('`source: <url or #n>`'), `${file}: says how to quote external text (Security § 5)`);
    });
  }

  it('CT-IG-08: spec-proto has exactly one ledger begin line and one end line, in order, under the ledger heading', () => {
    const lines = fs.readFileSync(path.join(TEMPLATES, 'spec-proto.md.tmpl'), 'utf8').split('\n');
    const begin = lines.flatMap((l, i) => (l.trim() === '<!-- proto-ledger:begin -->' ? [i] : []));
    const end = lines.flatMap((l, i) => (l.trim() === '<!-- proto-ledger:end -->' ? [i] : []));
    assert.equal(begin.length, 1);
    assert.equal(end.length, 1);
    assert.equal(lines.filter((l) => l.includes('proto-ledger:')).length, 2, 'no other line mentions a ledger marker');
    assert.ok(begin[0] < end[0]);
    const heading = lines.findLastIndex((l, i) => i < begin[0] && /^## /.test(l));
    assert.equal(lines[heading], '## Shortcut ledger (generated)');
  });

  it('CT-IG-08: spike and prototype timeboxes default to 90m and 1d, with no started_at', () => {
    for (const [file, timebox, prefix] of [['spec-spike.md.tmpl', '90m', 'spike/'], ['spec-proto.md.tmpl', '1d', 'proto/']]) {
      const { frontmatter } = parseSpecFrontmatter(fill(fs.readFileSync(path.join(TEMPLATES, file), 'utf8')));
      assert.equal(frontmatter.timebox, timebox, file);
      assert.ok(frontmatter.branch.startsWith(prefix), file);
      assert.equal(frontmatter.started_at, undefined, `${file}: started_at is written by explore-start.mjs, never by the template`);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// CT-IG-11: the message catalog (Product § 9) does not drift from the code and prose that print it.

// Catalog ID -> the file that owns its text. Grows each phase (P1: A1; P3: G1, G1b, G4, G6; P5: R1;
// P6: F1, F2, G2, G3, G5 and the G6 clause; P9: M1; P10: C1-C3, K5, K0-K3; P11: K4, P1-P8). At P11 it
// covers every catalog ID.
const OWNERS = {
  T1: 'core/lib/spec-slice.mjs',
  T2: 'core/lib/spec-slice.mjs',
  T3: 'core/lib/spec-slice.mjs',
  T4: 'core/lib/spec-slice.mjs',
  S1: 'core/lib/spec-slice.mjs',
};

// Split a Markdown table row on unescaped pipes; `\|` becomes `|` inside a cell.
function cells(row) {
  return row.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
}

// The code spans of a cell, in order: ``double`` spans (which may hold a backtick) and `single` spans.
function codeSpans(cell) {
  return [...cell.matchAll(/``\s?(.+?)\s?``|`([^`]+)`/g)].map((m) => m[1] ?? m[2]);
}

function parseCatalog() {
  const section = sliceSpecHeading(`${SPEC}#Message catalog`, null, { repoRoot: ROOT, includeAnchors: false }).section;
  const catalog = new Map();
  for (const line of section.split('\n')) {
    if (!/^\|\s*`[A-Z]\d+b?`\s*\|/.test(line)) continue;
    const [idCell, , text] = cells(line);
    const id = codeSpans(idCell)[0];
    assert.ok(!catalog.has(id), `duplicate catalog id ${id}`);
    catalog.set(id, codeSpans(text));
  }
  return catalog;
}

// The literal fragments of a message between its <placeholders>.
const fragments = (message) => message.split(/<[^<>]+>/).map((f) => f.trim()).filter((f) => f.length > 1);

describe('SPEC-2026-INTENT-GRADIENT message catalog (#318)', () => {
  const catalog = parseCatalog();

  it('CT-IG-11: the catalog parses: every ID once, every row has text', () => {
    for (const id of ['A1', 'C1', 'K0', 'K5', 'T1', 'T2', 'T3', 'T4', 'S1', 'P8', 'R1', 'F2', 'G1', 'G1b', 'G6', 'M1']) {
      assert.ok(catalog.get(id)?.length, `catalog row ${id}`);
    }
    assert.equal(catalog.get('S1')[0], 'stale: <branch>, <age> past timebox. /<cmd> <slug> to resume, /promote <slug> kill to close.');
    assert.equal(catalog.get('A1')[0], '`/<alias>` is now `/spec`; this alias goes away in v2.5.0.');
    assert.ok(catalog.get('C1')[0].includes('<advisory|convention>'), 'escaped pipes are unescaped');
  });

  it('CT-IG-11: every report with a Next: line ends with it', () => {
    for (const [id, spans] of catalog) {
      const at = spans.findIndex((s) => s.includes('Next:'));
      if (at === -1) continue;
      assert.equal(at, spans.length - 1, `${id}: the Next: line is the last line`);
      assert.equal(spans[at].split('Next:').length, 2, `${id}: exactly one Next:`);
    }
  });

  it('CT-IG-11: every literal fragment of each owned message appears verbatim in its owner', () => {
    for (const [id, owner] of Object.entries(OWNERS)) {
      assert.ok(catalog.has(id), `${id} is in the catalog`);
      const source = fs.readFileSync(path.join(ROOT, owner), 'utf8');
      const frags = catalog.get(id).flatMap(fragments);
      assert.ok(frags.length > 0, `${id}: has literal text`);
      for (const f of frags) assert.ok(source.includes(f), `${id}: ${owner} is missing ${JSON.stringify(f)}`);
    }
  });

  it('CT-IG-11 control: a changed word in the catalog text is caught', () => {
    const source = fs.readFileSync(path.join(ROOT, OWNERS.T1), 'utf8');
    const drifted = catalog.get('T1')[0].replace('reached', 'hit');
    assert.ok(fragments(drifted).some((f) => !source.includes(f)));
  });
});
