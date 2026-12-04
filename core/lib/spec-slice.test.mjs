import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { hermeticGit } from './git-env.mjs';
import {
  BRANCH_RE,
  SLUG_RE,
  main,
  parseSpecFrontmatter,
  sliceSpecHeading,
  sliceSpecText,
  validateSpecFrontmatter,
  validateSpecPath,
} from './spec-slice.mjs';

describe('spec-slice.mjs (#147)', () => {
  it('CT-SDD-01 & CT-SDD-08: extracts exact Markdown heading subtrees and prepends non_negotiable_anchors', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-slice-test-'));
    try {
      const specsDir = path.join(tmpDir, 'docs', 'specs');
      fs.mkdirSync(specsDir, { recursive: true });
      fs.writeFileSync(
        path.join(specsDir, 'sample.md'),
        [
          '---',
          'spec_id: SPEC-TEST-01',
          'status: draft',
          'tier: M',
          'non_negotiable_anchors:',
          '  - "NA-1: Never bypass path validation"',
          '  - "NA-2: Always verify touches globs"',
          '---',
          '',
          '# Sample Spec',
          '',
          '## Intro',
          'Intro paragraph.',
          '',
          '## Architecture Specification',
          'Top-level architecture overview.',
          '',
          '### Sub-component A',
          'Details of sub-component A.',
          '',
          '## Security and Privacy Specification',
          'Security details that must not leak into Architecture slice.',
        ].join('\n'),
        'utf8',
      );

      const res = sliceSpecHeading('docs/specs/sample.md#Architecture Specification', null, {
        repoRoot: tmpDir,
      });
      assert.equal(res.headingTitle, 'Architecture Specification');
      assert.equal(res.level, 2);
      assert.ok(res.section.includes('Top-level architecture overview.'));
      assert.ok(res.section.includes('### Sub-component A'));
      assert.ok(!res.section.includes('Security details'));
      assert.equal(res.anchors.length, 2);
      assert.ok(res.formatted.includes('Non-Negotiable Anchors (SPEC-TEST-01)'));
      assert.ok(res.formatted.includes('NA-1: Never bypass path validation'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('CT-SDD-02 & NA-SDD-1: rejects paths outside docs/specs/, traversal (..), and missing headings with exit 2', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-slice-neg-'));
    try {
      const specsDir = path.join(tmpDir, 'docs', 'specs');
      fs.mkdirSync(specsDir, { recursive: true });
      fs.writeFileSync(path.join(specsDir, 'valid.md'), '# Title\n\n## Known Section\nHello\n', 'utf8');

      for (const bad of [
        'docs/specs/../../etc/passwd',
        '../docs/specs/valid.md',
        '/etc/passwd',
        'README.md',
        'docs/specs/not-markdown.txt',
      ]) {
        assert.throws(
          () => validateSpecPath(bad, tmpDir),
          (err) => err.code === 'invalid_spec_path' && err.exitCode === 2,
          `expected invalid_spec_path for ${bad}`,
        );
      }

      assert.throws(
        () => sliceSpecHeading('docs/specs/valid.md#NonExistentHeading', null, { repoRoot: tmpDir }),
        (err) => err.code === 'heading_not_found' && err.exitCode === 2,
      );

      let errBuf = '';
      const code = main(['--repo-root', tmpDir, 'docs/specs/../../etc/passwd#Foo'], {
        out: { write: () => {} },
        err: { write: (s) => (errBuf += s) },
      });
      assert.equal(code, 2);
      assert.match(errBuf, /invalid_spec_path/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------------------------
// SPEC-2026-INTENT-GRADIENT P0 (#316): one frontmatter contract.

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SHA = 'a'.repeat(40);

// One valid frontmatter per kind (CT-IG-01). Rows of CT-IG-02 mutate exactly one field of these.
const VALID = {
  X: {
    spec_id: 'SPEC-2026-SPIKE-A', status: 'concluded', tier: 'X', owners: ['eric'], generated: '2026-12-01',
    branch: 'spike/a', timebox: '90m', started_at: '2026-12-01T10:00:00Z', containment: 'enforced',
    outcome: 'go', concluded_on: '2026-12-02', final_sha: SHA,
  },
  P: {
    spec_id: 'SPEC-2026-PROTO-A', status: 'active', tier: 'P', owners: ['eric'], generated: '2026-12-01',
    branch: 'proto/team/a', timebox: '1d',
  },
  S: {
    spec_id: 'SPEC-2026-SMALL-A', status: 'active', tier: 'S', owners: ['eric'], generated: '2026-12-01',
    issues: [12], promoted_from: 'SPEC-2026-PROTO-A',
  },
};

const frontmatterOf = (lines) => parseSpecFrontmatter(['---', ...lines, '---', '', '# T', ''].join('\n')).frontmatter;

describe('spec frontmatter contract (SPEC-2026-INTENT-GRADIENT, #316)', () => {
  it('CT-IG-01: the validator accepts every kind (X concluded, P active, S, M and L with block-list anchors)', () => {
    for (const [kind, fm] of Object.entries(VALID)) {
      assert.deepEqual(validateSpecFrontmatter(fm), { ok: true, errors: [], warnings: [] }, kind);
    }
    for (const tier of ['M', 'L']) {
      const fm = frontmatterOf([
        `spec_id: SPEC-2026-TIER-${tier}`, 'status: shipped', `tier: ${tier}`, 'owners: [melvin, nyx]',
        'generated: 2026-12-01', 'supercedes: []', 'supersedes: []', 'amends: [SPEC-2026-SDD-UPGRADE]',
        'non_negotiable_anchors:', '  - "NA-1: one"', '  - "NA-2: two"',
      ]);
      assert.deepEqual(fm.non_negotiable_anchors, ['NA-1: one', 'NA-2: two']);
      assert.deepEqual(validateSpecFrontmatter(fm), { ok: true, errors: [], warnings: [] }, tier);
    }
    // Parsed text works the same as hand-built objects: issues come back as strings.
    const parsed = frontmatterOf(['spec_id: SPEC-2026-SMALL-A', 'status: draft', 'tier: S', 'owners: [eric]', 'generated: 2026-12-01', 'issues: [12]']);
    assert.deepEqual(validateSpecFrontmatter(parsed).errors, []);
  });

  it('CT-IG-02: the validator rejects each bad field with exactly one error naming it', () => {
    const { outcome: _o, concluded_on: _c, final_sha: _f, ...xActive } = { ...VALID.X, status: 'active' };
    const { issues: _i, ...sNoIssues } = VALID.S;
    const m = { spec_id: 'SPEC-2026-TIER-M', status: 'active', tier: 'M', owners: ['a'], generated: '2026-12-01', non_negotiable_anchors: ['NA-1: x'] };
    const rows = [
      ['tier', { ...VALID.P, tier: 'Q' }],
      ['status', { ...VALID.P, status: 'done' }],
      ['outcome', { ...VALID.X, outcome: undefined }],
      ['concluded_on', { ...VALID.X, concluded_on: undefined }],
      ['final_sha', { ...VALID.X, final_sha: undefined }],
      ['outcome', { ...xActive, outcome: 'go' }],
      ['final_sha', { ...VALID.X, final_sha: 'a'.repeat(39) }],
      ['branch', { ...VALID.P, branch: 'proto/X' }],
      ['branch', { ...VALID.P, branch: 'proto/-a' }],
      ['branch', { ...VALID.P, branch: 'feature/a' }],
      ['timebox', { ...VALID.P, timebox: '90 minutes' }],
      ['issues', sNoIssues],
      ['issues', { ...VALID.S, issues: [] }],
      ['non_negotiable_anchors', { ...m, non_negotiable_anchors: [] }],
      ['promoted_from', { ...VALID.X, promoted_from: 'SPEC-2026-OTHER' }],
      ['spec_id', { ...VALID.P, spec_id: 'SPEC-26-x' }],
      ['generated', { ...VALID.P, generated: '2026-1-4' }],
      ['containment', { ...VALID.X, containment: 'strict' }],
      ['started_at', { ...VALID.X, started_at: 'yesterday' }],
      ['branch', { ...VALID.S, branch: 'spike/a' }],
    ];
    for (const [field, fm] of rows) {
      const clean = Object.fromEntries(Object.entries(fm).filter(([, v]) => v !== undefined));
      const res = validateSpecFrontmatter(clean);
      assert.equal(res.ok, false, `${field}: ${JSON.stringify(clean)}`);
      assert.equal(res.errors.length, 1, `${field}: ${res.errors.join(' | ')}`);
      assert.ok(res.errors[0].startsWith(`${field}: `), `error names ${field}: ${res.errors[0]}`);
    }
    // M with no anchors at all, read from text (the parser defaults anchors to []).
    const noAnchors = frontmatterOf(['spec_id: SPEC-2026-TIER-M', 'status: active', 'tier: M', 'owners: [a]', 'generated: 2026-12-01']);
    assert.deepEqual(validateSpecFrontmatter(noAnchors).errors.map((e) => e.split(':')[0]), ['non_negotiable_anchors']);
  });

  it('CT-IG-03: unknown keys only warn, and the slicer never throws on enums', () => {
    const res = validateSpecFrontmatter({ ...VALID.P, owner: 'eric', project: '41', epic: 'docs/specs/x.md' });
    assert.equal(res.ok, true);
    assert.deepEqual(res.errors, []);
    for (const k of ['owner', 'project', 'epic']) assert.ok(res.warnings.some((w) => w.startsWith(`${k}: `)), k);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-slice-enum-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'docs', 'specs'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, 'docs', 'specs', 'odd.md'),
        ['---', 'spec_id: SPEC-2026-ODD', 'status: done', 'tier: Q', 'owner: eric', '---', '', '# Odd', '', '## Part', 'Body.', ''].join('\n'),
      );
      const out = sliceSpecHeading('docs/specs/odd.md#Part', null, { repoRoot: tmpDir });
      assert.equal(out.section, '## Part\nBody.');
      assert.ok(Array.isArray(out.frontmatterWarnings));
      assert.ok(out.frontmatterWarnings.some((w) => w.startsWith('status: ')), out.frontmatterWarnings.join(' | '));
      assert.ok(out.frontmatterWarnings.some((w) => w.startsWith('tier: ')), out.frontmatterWarnings.join(' | '));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('CT-IG-04: comments are stripped only from unquoted values, block lists parse, quoted items stay whole', () => {
    const fm = frontmatterOf([
      'promoted_from: SPEC-2026-A #note',
      'spec_id: "a #b"',
      "tier: 'S' # quoted, then a comment",
      'branch: spike/a#not-a-comment',
      'owners:',
      '  - melvin   # first',
      '  - "nyx #2"',
      'issues:',
      '  - 12',
      '  - 13',
      'amends: ["a, b", c] # trailing',
      'supersedes: []',
      '# a whole-line comment',
      'non_negotiable_anchors: ["NA-1: x, y"]',
    ]);
    assert.equal(fm.promoted_from, 'SPEC-2026-A');
    assert.equal(fm.spec_id, 'a #b');
    assert.equal(fm.tier, 'S');
    assert.equal(fm.branch, 'spike/a#not-a-comment');
    assert.deepEqual(fm.owners, ['melvin', 'nyx #2']);
    assert.deepEqual(fm.issues, ['12', '13']);
    assert.deepEqual(fm.amends, ['a, b', 'c']);
    assert.deepEqual(fm.supersedes, []);
    assert.deepEqual(fm.non_negotiable_anchors, ['NA-1: x, y']);

    // A heading-looking comment in the frontmatter is not a heading.
    const text = ['---', 'spec_id: SPEC-2026-A', '# Goal', '---', '', '# Title', '', '## Goal', 'Real goal.', ''].join('\n');
    assert.equal(sliceSpecText(text, 'Goal').section, '## Goal\nReal goal.');
  });

  it('CT-IG-04: sliceSpecText equals sliceSpecHeading for every heading of every tracked docs/specs/*.md', () => {
    const specs = hermeticGit(REPO_ROOT, ['ls-files', '-z', '--', 'docs/specs/*.md']).split('\0').filter(Boolean);
    assert.ok(specs.includes('docs/specs/intent-gradient-universal-specs.md'), specs.join(', '));
    let compared = 0;
    for (const rel of specs) {
      const text = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      // Anchors: the parser still returns exactly the quoted `- "NA-..."` lines of the block list.
      const rawAnchors = [...text.split('\n---')[0].matchAll(/^\s+-\s+"(.*)"\s*$/gm)].map((m) => m[1]);
      const whole = sliceSpecText(text, '', { specPath: rel });
      assert.deepEqual(whole.anchors, rawAnchors.filter((a) => /^NA-/.test(a)), `${rel} anchors`);
      assert.deepEqual(whole, sliceSpecHeading(rel, null, { repoRoot: REPO_ROOT }), `${rel} (whole)`);
      let inFence = false;
      for (const line of text.split('\n')) {
        if (/^```/.test(line.trim())) inFence = !inFence;
        const h = !inFence && line.match(/^(#{1,3})\s+(.+?)\s*$/);
        if (!h) continue;
        assert.deepEqual(
          sliceSpecText(text, h[2], { specPath: rel }),
          sliceSpecHeading(`${rel}#${h[2]}`, null, { repoRoot: REPO_ROOT }),
          `${rel}#${h[2]}`,
        );
        compared++;
      }
    }
    assert.ok(compared > 50, `compared ${compared} sections`);
  });

  it('exports the slug and branch patterns used by the later scripts', () => {
    for (const ok of ['a', 'a-b', 'a1', 'x'.repeat(64)]) assert.match(ok, SLUG_RE);
    for (const bad of ['', '-a', 'a-', 'A', 'a_b', 'x'.repeat(65), 'a/b']) assert.doesNotMatch(bad, SLUG_RE);
    for (const ok of ['spike/a', 'proto/team/a', 'proto/a-b']) assert.match(ok, BRANCH_RE);
    for (const bad of ['proto/X', 'proto/-a', 'feature/a', 'spike/a/b/c', 'spike/']) assert.doesNotMatch(bad, BRANCH_RE);
  });
});
