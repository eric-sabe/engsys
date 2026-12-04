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
